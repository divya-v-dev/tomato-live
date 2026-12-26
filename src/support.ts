import { pool } from './db.ts';
import { config } from './config.ts';
import { eta } from './orders.ts';
import { isOnline } from './geo.ts';
import { notFound } from './errors.ts';
import type { User } from './auth.ts';

const PHRASES = {
  NONE: 'there is no delay so far',
  CANCELLED: 'the order was cancelled',
  PAYMENT_PENDING: 'we have not received the payment yet',
  RESTAURANT_NOT_ACCEPTED: 'the restaurant has not accepted it yet',
  KITCHEN_SLOW: 'the kitchen is taking longer than usual',
  NO_RIDER_AVAILABLE: 'the food is ready but no rider has accepted it yet',
  RIDER_OFFLINE: 'we have lost contact with the rider',
  RIDER_NOT_PICKED_UP: 'the rider has not picked up the food yet',
  SLOW_IN_TRANSIT: 'the trip to you is taking longer than usual',
} as const;
export type Reason = keyof typeof PHRASES;

/** Deterministic rules over real timestamps, so ops can trust and audit the label. */
export async function classifyDelay(order: any): Promise<Reason> {
  if (order.status === 'CANCELLED') return 'CANCELLED';
  if (order.status === 'DELIVERED') return 'NONE';
  const { rows } = await pool.query(
    'SELECT created_at FROM order_events WHERE order_id = $1 ORDER BY id DESC LIMIT 1', [order.id]);
  const minutes = (Date.now() - new Date(rows[0].created_at).getTime()) / 60_000;
  if (order.rider_id && !(await isOnline(order.rider_id))) return 'RIDER_OFFLINE';
  if (order.status === 'PLACED') return minutes < 5 ? 'NONE' : order.paid ? 'RESTAURANT_NOT_ACCEPTED' : 'PAYMENT_PENDING';
  if (order.status === 'ACCEPTED') return minutes > 20 ? 'KITCHEN_SLOW' : 'NONE';
  if (order.status === 'READY') {
    if (!order.rider_id) return minutes > 2 ? 'NO_RIDER_AVAILABLE' : 'NONE';
    return minutes > 10 ? 'RIDER_NOT_PICKED_UP' : 'NONE';
  }
  return minutes > 30 ? 'SLOW_IN_TRANSIT' : 'NONE';
}

/** The only window the model has into our data. Ownership is enforced here, not by the prompt. */
async function orderFacts(user: User, orderId?: string) {
  const { rows } = await pool.query(
    `SELECT * FROM orders WHERE ($1::uuid IS NULL OR id = $1) AND ($2 OR customer_id = $3)
     ORDER BY created_at DESC LIMIT 1`, [orderId ?? null, user.role === 'admin', user.id]);
  if (!rows[0]) throw notFound('Order');
  const o = rows[0];
  const reason = await classifyDelay(o);
  return { order_id: o.id, status: o.status, paid: o.paid, rider_assigned: !!o.rider_id,
    eta_minutes: await eta(o), delay_reason: reason, delay_explanation: PHRASES[reason] };
}
type Facts = Awaited<ReturnType<typeof orderFacts>>;

const template = (f: Facts) =>
  `Your order is ${f.status}: ${f.delay_explanation}.` + (f.eta_minutes ? ` Estimated arrival in about ${f.eta_minutes} minutes.` : '');

/** Reject replies that claim a state the database does not show. */
export function isGrounded(answer: string, f: { status: string }) {
  if (!answer.includes(f.status)) return false;
  if (/delivered/i.test(answer) && f.status !== 'DELIVERED') return false;
  if (/picked.?up/i.test(answer) && !['PICKED_UP', 'DELIVERED'].includes(f.status)) return false;
  if (/cancel/i.test(answer) && f.status !== 'CANCELLED') return false;
  return true;
}

async function chat(messages: any[], toolChoice: 'auto' | 'none') {
  const res = await fetch(`${config.llm.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.llm.apiKey}` },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({
      model: config.llm.model, temperature: 0, messages, tool_choice: toolChoice,
      tools: [{ type: 'function', function: {
        name: 'get_order',
        description: 'Live status, ETA and delay reason of the customer\'s order',
        parameters: { type: 'object', properties: {} },
      } }],
    }),
  });
  if (!res.ok) throw new Error(`LLM ${res.status}`);
  return ((await res.json()) as any).choices[0].message;
}

export async function ask(user: User, question: string, orderId?: string) {
  const facts = await orderFacts(user, orderId); // also the permission check
  const reply = (answer: string, source: 'llm' | 'rules') => ({ answer, source, ...facts });
  if (!config.llm.apiKey) return reply(template(facts), 'rules');
  try {
    const messages: any[] = [
      { role: 'system', content: 'You are Tomato order support. Always call get_order first. Use only its result. ' +
        'Write the status code exactly as given (for example PICKED_UP). Never guess. Answer in two sentences.' },
      { role: 'user', content: question },
    ];
    const first = await chat(messages, 'auto');
    if (!first.tool_calls?.length) return reply(template(facts), 'rules');
    messages.push(first);
    for (const call of first.tool_calls)
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(facts) });
    const answer: string = (await chat(messages, 'none')).content ?? '';
    return isGrounded(answer, facts) ? reply(answer, 'llm') : reply(template(facts), 'rules');
  } catch (e) {
    console.error('support llm', (e as Error).message);
    return reply(template(facts), 'rules');
  }
}
