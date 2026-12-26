import { Redis } from 'ioredis';
import { EventEmitter } from 'node:events';
import { config } from './config.ts';

export const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
const subscriber = redis.duplicate();

// One Redis subscription per channel, shared by every SSE client on this instance.
const bus = new EventEmitter().setMaxListeners(0);
subscriber.on('message', (channel: string, message: string) => bus.emit(channel, JSON.parse(message)));

export const publish = (channel: string, data: object) => redis.publish(channel, JSON.stringify(data));

export async function subscribe(channel: string, handler: (data: any) => void) {
  bus.on(channel, handler);
  await subscriber.subscribe(channel);
  return async () => {
    bus.off(channel, handler);
    if (bus.listenerCount(channel) === 0) await subscriber.unsubscribe(channel);
  };
}

export async function closeRedis() {
  subscriber.disconnect();
  redis.disconnect();
}
