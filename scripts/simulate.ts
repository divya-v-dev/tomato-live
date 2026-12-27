// Usage: BASE_URL=http://localhost:3000 npm run simulate   (needs EVAL_ENABLED=true)
import { createHmac, randomUUID } from 'node:crypto';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const ORDERS = Number(process.env.ORDERS ?? 200);
const RIDERS = Number(process.env.RIDERS ?? 100);
const near = { lat: 13.0827, lng: 80.2707 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call(path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(BASE + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { ...(body !== undefined && { 'Content-Type': 'application/json' }), ...(token && { Authorization: `Bearer ${token}` }), ...headers },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as any };
    } catch (e) {
      if (attempt === 5) throw e;
      await sleep(attempt * 1000);
    }
  }
}
const actors = (await call('/api/eval/actors', undefined,
  { riders: RIDERS, restaurants: 10, customers: 50, near, rider_capacity: 2 })).body;

const mine = new Set<string>(); // orders created by this run; the database may hold older ones
const winners = new Map<string, Set<string>>(); // order -> riders whose accept succeeded
let delivered = 0, maxCarried = 0, done = false;

const riderLoops = actors.riders.map(async (r: any) => {
  const carrying: string[] = [];
  let lat = near.lat + (Math.random() - 0.5) * 0.02, lng = near.lng + (Math.random() - 0.5) * 0.02, lastPing = 0;
  while (!done) {
    if (Date.now() - lastPing > 5000) {
      lastPing = Date.now();
      lat += (Math.random() - 0.5) * 0.001; lng += (Math.random() - 0.5) * 0.001;
      await call(`/api/riders/${r.id}/location`, r.token, { lat, lng });
    }
    for (const offer of (await call(`/api/riders/${r.id}/offers`, r.token)).body.offers) {
      const res = await call(`/api/riders/${r.id}/offers/${offer.offer_id}/accept`, r.token, '{}');
      if (res.status !== 200) continue;
      carrying.push(offer.order_id);
      maxCarried = Math.max(maxCarried, carrying.length);
      if (!mine.has(offer.order_id)) continue;
      winners.set(offer.order_id, (winners.get(offer.order_id) ?? new Set()).add(r.id));
    }
    const next = carrying[0];
    if (next) {
      await call(`/api/orders/${next}/status`, r.token, { status: 'PICKED_UP' });
      await sleep(1000);
      if ((await call(`/api/orders/${next}/status`, r.token, { status: 'DELIVERED' })).status === 200 && mine.has(next)) delivered++;
      carrying.shift();
    }
    await sleep(500);
  }
});

const started = Date.now();
for (let i = 0; i < ORDERS; i++) {
  const customer = actors.customers[i % actors.customers.length];
  const shop = actors.restaurants[i % actors.restaurants.length];
  const order = (await call('/api/orders', customer.token, { restaurant_id: shop.id, total: 250 }, { 'Idempotency-Key': randomUUID() })).body;
  mine.add(order.id);
  const event = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', SECRET).update(`${t}.${event}`).digest('hex');
  await call('/api/payments/webhook', undefined, event, { 'X-Signature': `t=${t},v1=${v1}` });
  await call(`/api/orders/${order.id}/status`, shop.token, { status: 'ACCEPTED' });
  await call(`/api/orders/${order.id}/status`, shop.token, { status: 'READY' });
}

while (delivered < ORDERS && Date.now() - started < 300_000) await sleep(1000);
done = true;
await Promise.all(riderLoops);

const doubles = [...winners.values()].filter((s) => s.size > 1).length;
console.log({ orders: ORDERS, assigned: winners.size, delivered, doubleAssigned: doubles, maxCarried,
  seconds: Math.round((Date.now() - started) / 1000) });
process.exit(doubles === 0 && maxCarried <= 2 && delivered === ORDERS ? 0 : 1);
