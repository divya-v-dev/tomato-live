import type { FastifyReply } from 'fastify';
import { subscribe } from './redis.ts';
import { eta, getOrder } from './orders.ts';
import { position } from './geo.ts';

/** Server-Sent Events: a snapshot first, then every status change and rider ping. */
export async function track(orderId: string, reply: FastifyReply) {
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
    Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
  });

  let order: any;
  let riderId: string | null = null;
  let leaveRider: (() => Promise<void>) | undefined;
  let closed = false;
  const send = (event: string, data: object) => {
    if (!closed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const refresh = async () => {
    order = await getOrder(orderId);
    send('status', { order_id: orderId, status: order.status, paid: order.paid,
      rider_id: order.rider_id, eta_minutes: await eta(order) });
    if (order.rider_id && order.rider_id !== riderId) {
      riderId = order.rider_id;
      await leaveRider?.();
      leaveRider = await subscribe(`rider:${riderId}`, async (p) => {
        if (['DELIVERED', 'CANCELLED'].includes(order.status)) return; // stop sharing the rider's position
        send('location', { order_id: orderId, lat: p.lat, lng: p.lng, eta_minutes: await eta(order) });
      });
      const p = await position(riderId!);
      if (p) send('location', { order_id: orderId, ...p, eta_minutes: await eta(order) });
    }
  };

  // Run refreshes one at a time so events stay in order.
  let chain = Promise.resolve();
  const queueRefresh = () => (chain = chain.then(refresh).catch((e) => console.error('sse', e.message)));

  let leaveOrder: (() => Promise<void>) | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  const cleanup = async () => {
    closed = true;
    clearInterval(heartbeat);
    await chain;
    await leaveOrder?.();
    await leaveRider?.();
  };
  // Register before any await, so a client that leaves early is still cleaned up.
  res.on('close', cleanup);
  leaveOrder = await subscribe(`order:${orderId}`, queueRefresh);
  if (res.destroyed) return cleanup();
  heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
  await queueRefresh();
}
