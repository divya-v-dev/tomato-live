import { createHash } from 'node:crypto';
import type pg from 'pg';
import { pool, tx } from './db.ts';
import { publish } from './redis.ts';
import { AppError, conflict, forbidden, notFound } from './errors.ts';
import { requestDispatch } from './queue.ts';
import { distanceKm, position, type Point } from './geo.ts';
import type { Role, User } from './auth.ts';

export type Status = 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';

/** The whole state machine: from -> to -> roles allowed to do it. */
export const TRANSITIONS: Record<Status, Partial<Record<Status, Role[]>>> = {
  PLACED:    { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED:  { READY: ['restaurant', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  READY:     { PICKED_UP: ['rider', 'admin'], CANCELLED: ['admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};

export function toJson(o: any) {
  return {
    id: o.id, status: o.status, total: Number(o.total), paid: o.paid,
    customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id,
    items: o.items, drop: { lat: o.drop_lat, lng: o.drop_lng }, created_at: o.created_at,
  };
}

export function assertCanView(order: any, user: User) {
  const owner = { customer: order.customer_id, restaurant: order.restaurant_id, rider: order.rider_id, admin: user.id };
  if (owner[user.role] !== user.id) throw forbidden();
}

export async function getOrder(id: string) {
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [id]);
  if (!rows[0]) throw notFound('Order');
  return rows[0];
}

export type NewOrder = { restaurant_id: string; items?: { name: string; qty: number; price: number }[]; total?: number; drop?: Point };

export async function createOrder(customerId: string, key: string, body: NewOrder) {
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const items = body.items ?? [];
  const total = items.length ? items.reduce((sum, i) => sum + i.qty * i.price, 0) : body.total;
  if (total === undefined) throw new AppError(400, 'VALIDATION_ERROR', 'Provide items or total');

  return tx(async (c) => {
    const r = await c.query(`SELECT lat, lng FROM users WHERE id = $1 AND role = 'restaurant'`, [body.restaurant_id]);
    if (!r.rows[0]) throw notFound('Restaurant');
    const drop = body.drop ?? { lat: r.rows[0].lat + 0.01, lng: r.rows[0].lng + 0.01 };

    // The unique (customer_id, idempotency_key) index makes parallel retries safe:
    // the second insert waits for the first, then does nothing.
    const ins = await c.query(
      `INSERT INTO orders (customer_id, restaurant_id, items, total, drop_lat, drop_lng, idempotency_key, request_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
      [customerId, body.restaurant_id, JSON.stringify(items), total, drop.lat, drop.lng, key, hash]);
    if (ins.rows[0]) {
      await addEvent(c, ins.rows[0].id, 'PLACED');
      return { order: ins.rows[0], replayed: false };
    }
    const old = await c.query('SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [customerId, key]);
    if (old.rows[0].request_hash !== hash)
      throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This key was used with a different request body');
    return { order: old.rows[0], replayed: true };
  });
}

const addEvent = (c: pg.PoolClient, orderId: string, status: string) =>
  c.query('INSERT INTO order_events (order_id, status) VALUES ($1, $2)', [orderId, status]);

export async function changeStatus(orderId: string, to: Status, user: User) {
  const order = await tx(async (c) => {
    // Row lock: two status changes on one order happen one after the other.
    const { rows } = await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    const o = rows[0];
    if (!o) throw notFound('Order');
    assertCanView(o, user);
    const allowed = TRANSITIONS[o.status as Status][to];
    if (!allowed) throw conflict('ILLEGAL_TRANSITION', `Cannot go from ${o.status} to ${to}`);
    if (!allowed.includes(user.role)) throw forbidden();
    if (to === 'ACCEPTED' && !o.paid) throw conflict('PAYMENT_REQUIRED', 'Order is not paid yet');
    if (to === 'PICKED_UP' && !o.rider_id) throw conflict('NO_RIDER', 'No rider is assigned yet');

    if (to === 'CANCELLED')
      await c.query(`UPDATE offers SET status = 'cancelled' WHERE order_id = $1 AND status = 'pending'`, [orderId]);
    if ((to === 'DELIVERED' || to === 'CANCELLED') && o.rider_id)
      await c.query('UPDATE users SET load = load - 1 WHERE id = $1', [o.rider_id]);

    const upd = await c.query('UPDATE orders SET status = $2 WHERE id = $1 RETURNING *', [orderId, to]);
    await addEvent(c, orderId, to);
    return upd.rows[0];
  });

  // Side effects only after commit, so nobody sees a state that was rolled back.
  await publish(`order:${orderId}`, { type: 'status' });
  if (to === 'READY') await requestDispatch(orderId);
  return order;
}

const SPEED_KMPH = 20;
const PREP_MINUTES = 15;

/** Straight-line ETA in minutes: a deliberate simplification (no road data). */
export async function eta(order: any): Promise<number | null> {
  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') return null;
  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  const { rows } = await pool.query('SELECT lat, lng FROM users WHERE id = $1', [order.restaurant_id]);
  const shop: Point = rows[0];
  const rider = order.rider_id ? await position(order.rider_id) : null;
  const travel = (km: number) => (km / SPEED_KMPH) * 60;

  if (order.status === 'PICKED_UP') return Math.ceil(travel(distanceKm(rider ?? shop, drop)));
  const elapsed = (Date.now() - new Date(order.created_at).getTime()) / 60_000;
  const prep = order.status === 'READY' ? 0 : Math.max(PREP_MINUTES - elapsed, 2);
  const toShop = rider ? travel(distanceKm(rider, shop)) : 5;
  return Math.ceil(Math.max(prep, toShop) + travel(distanceKm(shop, drop)));
}
