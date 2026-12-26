import { Queue } from 'bullmq';
import { redis } from './redis.ts';

export const QUEUE = 'dispatch';
export const queue = new Queue(QUEUE, {
  connection: redis,
  defaultJobOptions: { removeOnComplete: true, removeOnFail: 100, attempts: 3, backoff: { type: 'fixed', delay: 500 } },
});

export const requestDispatch = (orderId: string) => queue.add('dispatch', { orderId });
export const scheduleExpiry = (offerId: string, delay: number) => queue.add('expire', { offerId }, { delay });
