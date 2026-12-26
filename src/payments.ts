import { createHmac, timingSafeEqual } from 'node:crypto';
import { tx } from './db.ts';
import { publish } from './redis.ts';
import { config } from './config.ts';
import { AppError, notFound } from './errors.ts';

const TOLERANCE_SECONDS = 300;

/** Header: t=<unix seconds>,v1=<hex HMAC of "<t>.<raw body>"> */
export function verifySignature(header: string | undefined, rawBody: string) {
  const bad = new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature is missing, wrong or too old');
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? '');
  if (!m) throw bad;
  const [, t, signature] = m;
  // An old, genuinely signed request cannot be replayed later.
  if (Math.abs(Date.now() / 1000 - Number(t)) > TOLERANCE_SECONDS) throw bad;
  const expected = createHmac('sha256', config.webhookSecret).update(`${t}.${rawBody}`).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) throw bad;
}

export async function applyPayment(eventId: string, orderId: string, amount: number) {
  const result = await tx(async (c) => {
    const { rows } = await c.query('SELECT total FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (!rows[0]) throw notFound('Order');
    // Same transaction as the update: an event is recorded only if it is applied.
    const ins = await c.query(
      'INSERT INTO payment_events (id, order_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [eventId, orderId]);
    if (!ins.rowCount) return { received: true, duplicate: true };
    if (Number(rows[0].total) !== amount) throw new AppError(422, 'AMOUNT_MISMATCH', 'Amount does not match order total');
    await c.query('UPDATE orders SET paid = true WHERE id = $1', [orderId]);
    return { received: true, duplicate: false };
  });
  if (!result.duplicate) await publish(`order:${orderId}`, { type: 'status' });
  return result;
}
