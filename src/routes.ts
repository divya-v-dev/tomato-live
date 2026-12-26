import type { FastifyInstance } from 'fastify';
import { pool } from './db.ts';
import { publish } from './redis.ts';
import { config } from './config.ts';
import { checkPassword, hashPassword, requireRole, sign } from './auth.ts';
import { AppError, conflict, forbidden } from './errors.ts';
import { savePing } from './geo.ts';
import { assertCanView, changeStatus, createOrder, eta, getOrder, toJson, TRANSITIONS } from './orders.ts';
import { acceptOffer } from './dispatch.ts';
import { applyPayment, verifySignature } from './payments.ts';
import { ask, classifyDelay } from './support.ts';
import { track } from './tracking.ts';

const uuid = { type: 'string', format: 'uuid' } as const;
const str = { type: 'string', minLength: 1, maxLength: 200 } as const;
const lat = { type: 'number', minimum: -90, maximum: 90 } as const;
const lng = { type: 'number', minimum: -180, maximum: 180 } as const;
const point = { type: 'object', required: ['lat', 'lng'], properties: { lat, lng } } as const;
const obj = (required: string[], properties: object) => ({ type: 'object', required, properties });
const byId = obj(['id'], { id: uuid });
const limit = { rateLimit: { max: 20, timeWindow: '1 minute' } };

const ownRider = (req: any) => { if (req.params.id !== req.user.id) throw forbidden(); };

export async function routes(app: FastifyInstance) {
  app.get('/', async () => ({ service: 'tomato-live', docs: '/docs' }));
  app.get('/health', async () => { await pool.query('SELECT 1'); return { ok: true }; });

  app.post('/api/auth/register', {
    config: limit,
    schema: { security: [], body: obj(['role', 'name', 'email', 'password'], {
      role: { enum: ['customer', 'restaurant', 'rider'] }, name: str, email: { type: 'string', format: 'email' },
      password: { type: 'string', minLength: 8, maxLength: 100 }, location: point,
    }) },
  }, async (req, reply) => {
    const b = req.body as any;
    if (b.role === 'restaurant' && !b.location)
      throw new AppError(400, 'VALIDATION_ERROR', 'A restaurant needs a location');
    const { rows } = await pool.query(
      `INSERT INTO users (role, name, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (email) DO NOTHING RETURNING id, role`,
      [b.role, b.name, b.email.toLowerCase(), await hashPassword(b.password), b.location?.lat, b.location?.lng]);
    if (!rows[0]) throw conflict('EMAIL_TAKEN', 'Email is already registered');
    return reply.status(201).send({ id: rows[0].id, token: sign(rows[0]) });
  });

  app.post('/api/auth/login', {
    config: limit,
    schema: { security: [], body: obj(['email', 'password'], { email: str, password: str }) },
  }, async (req) => {
    const b = req.body as any;
    const { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [b.email.toLowerCase()]);
    if (!rows[0]?.password_hash || !(await checkPassword(b.password, rows[0].password_hash)))
      throw new AppError(401, 'BAD_CREDENTIALS', 'Wrong email or password');
    return { id: rows[0].id, role: rows[0].role, token: sign(rows[0]) };
  });

  app.post('/api/orders', {
    preHandler: requireRole('customer'),
    schema: {
      headers: obj(['idempotency-key'], { 'idempotency-key': str }),
      body: obj(['restaurant_id'], {
        restaurant_id: uuid, drop: point, total: { type: 'number', exclusiveMinimum: 0, maximum: 1000000 },
        items: { type: 'array', minItems: 1, maxItems: 50, items: obj(['name', 'qty', 'price'], {
          name: str, qty: { type: 'integer', minimum: 1, maximum: 100 }, price: { type: 'integer', minimum: 1, maximum: 100000 },
        }) },
      }),
    },
  }, async (req, reply) => {
    const key = req.headers['idempotency-key'] as string;
    const { order, replayed } = await createOrder(req.user.id, key, req.body as any);
    if (replayed) reply.header('Idempotent-Replayed', 'true');
    return reply.status(201).send(toJson(order));
  });

  app.get('/api/orders/:id', {
    preHandler: requireRole('customer', 'restaurant', 'rider', 'admin'), schema: { params: byId },
  }, async (req) => {
    const order = await getOrder((req.params as any).id);
    assertCanView(order, req.user);
    return { ...toJson(order), eta_minutes: await eta(order) };
  });

  app.post('/api/orders/:id/status', {
    preHandler: requireRole('customer', 'restaurant', 'rider', 'admin'),
    schema: { params: byId, body: obj(['status'], { status: { enum: Object.keys(TRANSITIONS) } }) },
  }, async (req) => toJson(await changeStatus((req.params as any).id, (req.body as any).status, req.user)));

  app.get('/api/orders/:id/track', {
    preHandler: requireRole('customer', 'admin'),
    schema: { params: byId, description: 'SSE stream. Events: status, location' },
  }, async (req, reply) => {
    const { id } = req.params as any;
    assertCanView(await getOrder(id), req.user);
    await track(id, reply);
  });

  app.post('/api/riders/:id/location', {
    preHandler: requireRole('rider'), schema: { params: byId, body: point },
  }, async (req) => {
    ownRider(req);
    const p = req.body as any;
    await savePing(req.user.id, p); // Redis only: no database write per ping
    await publish(`rider:${req.user.id}`, p);
    return { ok: true };
  });

  app.get('/api/riders/:id/offers', {
    preHandler: requireRole('rider'), schema: { params: byId },
  }, async (req) => {
    ownRider(req);
    const { rows } = await pool.query(
      `SELECT id AS offer_id, order_id, expires_at FROM offers
       WHERE rider_id = $1 AND status = 'pending' AND expires_at > now() ORDER BY created_at`, [req.user.id]);
    return { offers: rows };
  });

  app.post('/api/riders/:id/offers/:offerId/accept', {
    preHandler: requireRole('rider'), schema: { params: obj(['id', 'offerId'], { id: uuid, offerId: uuid }) },
  }, async (req) => {
    ownRider(req);
    const orderId = await acceptOffer((req.params as any).offerId, req.user.id);
    return toJson(await getOrder(orderId));
  });

  app.post('/api/payments/webhook', {
    schema: {
      security: [],
      headers: { type: 'object', properties: { 'x-signature': { type: 'string' } } },
      body: obj(['id', 'type', 'data'], {
        id: str, type: str, data: obj(['order_id', 'amount'], { order_id: uuid, amount: { type: 'number' } }),
      }),
    },
    // Check the signature before validating, so unsigned callers learn nothing.
    preValidation: async (req) => verifySignature(req.headers['x-signature'] as string, req.rawBody ?? ''),
  }, async (req) => {
    const b = req.body as any;
    if (b.type !== 'payment.succeeded') return { received: true, ignored: true };
    return applyPayment(b.id, b.data.order_id, b.data.amount);
  });

  app.post('/api/support/ask', {
    config: limit,
    preHandler: requireRole('customer', 'admin'),
    schema: { body: obj(['question'], { question: { type: 'string', minLength: 1, maxLength: 500 }, order_id: uuid }) },
  }, async (req) => ask(req.user, (req.body as any).question, (req.body as any).order_id));

  app.get('/api/admin/delays', { preHandler: requireRole('admin') }, async () => {
    const { rows } = await pool.query(
      `SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at DESC LIMIT 200`);
    const delays = await Promise.all(rows.map(async (o) =>
      ({ order_id: o.id, status: o.status, reason: await classifyDelay(o) })));
    return { delays: delays.filter((d) => d.reason !== 'NONE') };
  });

  if (!config.evalEnabled) return;

  const count = { type: 'integer', minimum: 0, maximum: 500, default: 0 } as const;
  app.post('/api/eval/actors', {
    schema: { security: [], body: obj(['near'], {
      riders: count, restaurants: count, customers: count, near: point,
      rider_capacity: { type: 'integer', minimum: 1, maximum: 10, default: 2 },
    }) },
  }, async (req) => {
    const b = req.body as any;
    const make = async (role: 'rider' | 'restaurant' | 'customer', n: number) => {
      if (!n) return [];
      const { rows } = await pool.query(
        `INSERT INTO users (role, name, lat, lng, capacity)
         SELECT $1, 'eval-' || g, $2 + (random() - 0.5) * 0.01, $3 + (random() - 0.5) * 0.01, $4
         FROM generate_series(1, $5::int) g RETURNING id, role, capacity`,
        [role, b.near.lat, b.near.lng, b.rider_capacity, n]);
      return rows.map((u) => ({ id: u.id, token: sign(u), ...(role === 'rider' && { capacity: u.capacity }) }));
    };
    return { riders: await make('rider', b.riders), restaurants: await make('restaurant', b.restaurants),
      customers: await make('customer', b.customers) };
  });
}
