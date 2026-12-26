import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';

process.env.EVAL_ENABLED = 'true';
const { buildApp } = await import('../src/app.ts');
const { migrate, pool } = await import('../src/db.ts');
const { redis, closeRedis } = await import('../src/redis.ts');
const { dispatch, acceptOffer } = await import('../src/dispatch.ts');
const { queue } = await import('../src/queue.ts');

let app: Awaited<ReturnType<typeof buildApp>>;
before(async () => { await migrate(); app = await buildApp(); });
after(async () => { await app.close(); await queue.close(); await pool.end(); await closeRedis(); });

const near = { lat: 13.0827, lng: 80.2707 };
const post = (url: string, token: string | null, payload: object, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url, payload, headers: { ...(token && { authorization: `Bearer ${token}` }), ...headers } });

async function setup(riders: number, capacity = 2) {
  await redis.flushdb(); // use a throwaway Redis for tests
  return (await post('/api/eval/actors', null, { riders, restaurants: 1, customers: 1, near, rider_capacity: capacity })).json();
}
const newOrder = async (a: any, key: string = randomUUID()) =>
  (await post('/api/orders', a.customers[0].token, { restaurant_id: a.restaurants[0].id, total: 250 }, { 'idempotency-key': key })).json();
const ping = (r: any) => post(`/api/riders/${r.id}/location`, r.token, near);

function pay(orderId: string, amount = 250, secret = 'whsec_aiopen_r2_test', id: string = randomUUID(), t = Math.floor(Date.now() / 1000)) {
  const body = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  const v1 = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return app.inject({ method: 'POST', url: '/api/payments/webhook', payload: body,
    headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${v1}` } });
}
const status = (id: string, token: string, s: string) => post(`/api/orders/${id}/status`, token, { status: s });
async function readyOrder(a: any) {
  const o = await newOrder(a);
  await pay(o.id);
  await status(o.id, a.restaurants[0].token, 'ACCEPTED');
  assert.equal((await status(o.id, a.restaurants[0].token, 'READY')).statusCode, 200);
  return o;
}

test('parallel retries with one key create one order', async () => {
  const a = await setup(0);
  const key = randomUUID();
  const orders = await Promise.all(Array.from({ length: 10 }, () => newOrder(a, key)));
  assert.equal(new Set(orders.map((o) => o.id)).size, 1);
});

test('state machine and payment gate', async () => {
  const a = await setup(0);
  const o = await newOrder(a);
  const shop = a.restaurants[0].token;
  assert.equal((await status(o.id, shop, 'READY')).statusCode, 409);
  assert.equal((await status(o.id, shop, 'ACCEPTED')).json().error.code, 'PAYMENT_REQUIRED');
  await pay(o.id);
  assert.equal((await status(o.id, shop, 'ACCEPTED')).statusCode, 200);
});

test('forged, stale and replayed webhooks', async () => {
  const a = await setup(0);
  const o = await newOrder(a);
  assert.equal((await pay(o.id, 250, 'wrong')).statusCode, 401);
  assert.equal((await pay(o.id, 250, undefined, 'old', 1000)).statusCode, 401);
  assert.equal((await pay(o.id, 1)).statusCode, 422);
  const id = randomUUID();
  assert.equal((await pay(o.id, 250, undefined, id)).json().duplicate, false);
  assert.equal((await pay(o.id, 250, undefined, id)).json().duplicate, true);
});

test('parallel dispatch gives one offer; parallel accepts give one winner', async () => {
  const a = await setup(5);
  await Promise.all(a.riders.map(ping));
  const o = await readyOrder(a);
  await Promise.all(Array.from({ length: 10 }, () => dispatch(o.id)));
  const { rows } = await pool.query(`SELECT * FROM offers WHERE order_id = $1`, [o.id]);
  assert.equal(rows.length, 1);
  const results = await Promise.allSettled(Array.from({ length: 5 }, () => acceptOffer(rows[0].id, rows[0].rider_id)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
});

test('a rider is never offered more than capacity', async () => {
  const a = await setup(1, 2);
  await ping(a.riders[0]);
  const orders = [];
  for (let i = 0; i < 6; i++) orders.push(await readyOrder(a));
  await Promise.all(orders.map((o) => dispatch(o.id)));
  // SKIP LOCKED may skip a busy rider; a second pass picks the order up, as the sweeper would.
  for (const o of orders) await dispatch(o.id);
  const { rows } = await pool.query('SELECT id FROM offers WHERE rider_id = $1', [a.riders[0].id]);
  assert.equal(rows.length, 2);
  await Promise.all(rows.map((r) => acceptOffer(r.id, a.riders[0].id)));
  const load = await pool.query('SELECT load FROM users WHERE id = $1', [a.riders[0].id]);
  assert.equal(load.rows[0].load, 2);
});

test('late accept is rejected and the order moves to the next rider', async () => {
  const a = await setup(2);
  await Promise.all(a.riders.map(ping));
  const o = await readyOrder(a);
  await dispatch(o.id);
  const first = (await pool.query('SELECT * FROM offers WHERE order_id = $1', [o.id])).rows[0];
  await pool.query(`UPDATE offers SET expires_at = now() - interval '1 second' WHERE id = $1`, [first.id]);
  await assert.rejects(acceptOffer(first.id, first.rider_id), { code: 'OFFER_EXPIRED' });
  await pool.query(`UPDATE offers SET status = 'expired' WHERE id = $1`, [first.id]);
  await dispatch(o.id);
  const next = (await pool.query(`SELECT * FROM offers WHERE order_id = $1 AND status = 'pending'`, [o.id])).rows[0];
  assert.notEqual(next.rider_id, first.rider_id);
});

test('support reports the real status and hides other people\'s orders', async () => {
  const a = await setup(0);
  const b = await setup(0);
  const o = await newOrder(a);
  const ok = (await post('/api/support/ask', a.customers[0].token, { question: 'where is my order?', order_id: o.id })).json();
  assert.equal(ok.status, 'PLACED');
  assert.equal((await post('/api/support/ask', b.customers[0].token, { question: 'where?', order_id: o.id })).statusCode, 404);
});
