import { redis } from './redis.ts';
import { config } from './config.ts';

const GEO = 'riders:geo';   // positions
const SEEN = 'riders:seen'; // sorted set: rider id -> last ping (ms)

export type Point = { lat: number; lng: number };

export async function savePing(riderId: string, p: Point) {
  await redis.multi().geoadd(GEO, p.lng, p.lat, riderId).zadd(SEEN, Date.now(), riderId).exec();
}

export async function position(riderId: string): Promise<Point | null> {
  const [pos] = await redis.geopos(GEO, riderId);
  return pos ? { lng: Number(pos[0]), lat: Number(pos[1]) } : null;
}

export async function isOnline(riderId: string) {
  const seen = await redis.zscore(SEEN, riderId);
  return seen !== null && Date.now() - Number(seen) < config.riderStaleMs;
}

/** Online riders within the radius, nearest first. */
export async function nearbyRiders(p: Point): Promise<string[]> {
  const ids = (await redis.geosearch(GEO, 'FROMLONLAT', p.lng, p.lat,
    'BYRADIUS', config.radiusKm, 'km', 'ASC', 'COUNT', 500)) as string[];
  if (!ids.length) return [];
  const seen = await redis.zmscore(SEEN, ...ids);
  const cutoff = Date.now() - config.riderStaleMs;
  return ids.filter((_, i) => Number(seen[i] ?? 0) > cutoff);
}

export async function dropStaleRiders() {
  const stale = await redis.zrangebyscore(SEEN, 0, Date.now() - config.riderStaleMs);
  if (stale.length) await redis.multi().zrem(GEO, ...stale).zrem(SEEN, ...stale).exec();
}

export function distanceKm(a: Point, b: Point) {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
