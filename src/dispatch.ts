import { Worker } from 'bullmq';
import { pool, tx } from './db.ts';
import { redis, publish } from './redis.ts';
import { config } from './config.ts';
import { conflict, notFound } from './errors.ts';
import { dropStaleRiders, nearbyRiders, distanceKm } from './geo.ts';
import { QUEUE, queue, requestDispatch, scheduleExpiry } from './queue.ts';

/*
 * Lock order everywhere is: order row -> offer row -> rider row.
 * Keeping one order prevents deadlocks between dispatch, accept and cancel.
 */

/** Batching: riders already collecting from the same restaurant, for a nearby drop, go first. */
async function batchFirst(order: any, riderIds: string[]) {
  const { rows } = await pool.query(
    `SELECT rider_id, drop_lat, drop_lng FROM orders
     WHERE restaurant_id = $1 AND status = 'READY' AND rider_id = ANY($2::uuid[])`,
    [order.restaurant_id, riderIds]);
  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  const batch = new Set(rows.filter((r) => distanceKm(drop, { lat: r.drop_lat, lng: r.drop_lng }) < 2).map((r) => r.rider_id));
  return [...riderIds.filter((id) => batch.has(id)), ...riderIds.filter((id) => !batch.has(id))];
}

/** Offer one READY order to the best free rider. Safe to run many times in parallel. */
export async function dispatch(orderId: string) {
  const { rows } = await pool.query(
    `SELECT o.*, u.lat, u.lng FROM orders o JOIN users u ON u.id = o.restaurant_id
     WHERE o.id = $1 AND o.status = 'READY' AND o.rider_id IS NULL`, [orderId]);
  const order = rows[0];
  if (!order) return null;

  let candidates = await nearbyRiders({ lat: order.lat, lng: order.lng });
  if (!candidates.length) return null; // the sweeper retries
  candidates = await batchFirst(order, candidates);

  const offer = await tx(async (c) => {
    const locked = await c.query(
      `SELECT 1 FROM orders WHERE id = $1 AND status = 'READY' AND rider_id IS NULL FOR UPDATE`, [orderId]);
    const pending = await c.query(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'pending'`, [orderId]);
    if (!locked.rowCount || pending.rowCount) return null;

    // Skip riders who recently ignored this order.
    const tried = await c.query(
      `SELECT rider_id FROM offers WHERE order_id = $1 AND created_at > now() - interval '5 minutes'`, [orderId]);
    const skip = new Set(tried.rows.map((r) => r.rider_id));

    for (const riderId of candidates) {
      if (skip.has(riderId)) continue;
      // SKIP LOCKED: if another worker is considering this rider, move on instead of waiting.
      const rider = await c.query(
        `SELECT load, capacity FROM users WHERE id = $1 AND role = 'rider' FOR UPDATE SKIP LOCKED`, [riderId]);
      if (!rider.rows[0]) continue;
      const open = await c.query(
        `SELECT count(*)::int AS n FROM offers WHERE rider_id = $1 AND status = 'pending'`, [riderId]);
      // Accepted orders + unanswered offers must stay below capacity.
      if (rider.rows[0].load + open.rows[0].n >= rider.rows[0].capacity) continue;
      const ins = await c.query(
        `INSERT INTO offers (order_id, rider_id, expires_at)
         VALUES ($1, $2, now() + $3 * interval '1 millisecond') RETURNING *`,
        [orderId, riderId, config.offerTtlMs]);
      return ins.rows[0];
    }
    return null;
  });

  if (offer) await scheduleExpiry(offer.id, config.offerTtlMs);
  return offer;
}

export async function expireOffer(offerId: string) {
  const { rows } = await pool.query(
    `UPDATE offers SET status = 'expired'
     WHERE id = $1 AND status = 'pending' AND expires_at <= now() RETURNING order_id`, [offerId]);
  if (rows[0]) await requestDispatch(rows[0].order_id);
}

/** All-or-nothing: if any check fails, nothing changes. */
export async function acceptOffer(offerId: string, riderId: string) {
  const orderId = await tx(async (c) => {
    const found = await c.query('SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2', [offerId, riderId]);
    if (!found.rows[0]) throw notFound('Offer');
    const id: string = found.rows[0].order_id;

    const order = await c.query('SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE', [id]);
    const offer = await c.query(
      `UPDATE offers SET status = 'accepted'
       WHERE id = $1 AND status = 'pending' AND expires_at > clock_timestamp()`, [offerId]);
    // A late accept fails here even if the expiry job has not run yet.
    if (!offer.rowCount) throw conflict('OFFER_EXPIRED', 'This offer is no longer open');
    if (order.rows[0].status !== 'READY' || order.rows[0].rider_id)
      throw conflict('ORDER_UNAVAILABLE', 'This order is no longer available');

    const rider = await c.query('UPDATE users SET load = load + 1 WHERE id = $1 AND load < capacity', [riderId]);
    if (!rider.rowCount) throw conflict('RIDER_AT_CAPACITY', 'You cannot carry more orders');
    await c.query('UPDATE orders SET rider_id = $2 WHERE id = $1', [id, riderId]);
    return id;
  });
  await publish(`order:${orderId}`, { type: 'status' });
  return orderId;
}

/** Safety net: recovers lost jobs and retries orders that found no rider. */
export async function sweep() {
  await dropStaleRiders();
  await pool.query(`UPDATE offers SET status = 'expired' WHERE status = 'pending' AND expires_at <= now()`);
  const { rows } = await pool.query(
    `SELECT id FROM orders o WHERE status = 'READY' AND rider_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'pending')
     ORDER BY created_at LIMIT 200`);
  for (const row of rows) await dispatch(row.id);
}

export async function startWorker() {
  const worker = new Worker(QUEUE, async (job) => {
    if (job.name === 'dispatch') await dispatch(job.data.orderId);
    if (job.name === 'expire') await expireOffer(job.data.offerId);
    if (job.name === 'sweep') await sweep();
  }, { connection: redis.duplicate(), concurrency: 10 });
  worker.on('error', (e) => console.error('worker', e.message));
  await queue.upsertJobScheduler('sweep', { every: 2000 });
  return worker;
}
