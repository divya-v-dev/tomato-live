import jwt from 'jsonwebtoken';
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyRequest } from 'fastify';
import { config } from './config.ts';
import { AppError, forbidden } from './errors.ts';

const scrypt = promisify(scryptCb) as (p: string, s: string, n: number) => Promise<Buffer>;

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export type User = { id: string; role: Role };

declare module 'fastify' {
  interface FastifyRequest { user: User; rawBody?: string }
}

export const sign = (user: User) =>
  jwt.sign({ sub: user.id, role: user.role }, config.jwtSecret, { expiresIn: '7d' });

/** preHandler: require a valid token with one of the given roles. */
export const requireRole = (...roles: Role[]) => async (req: FastifyRequest) => {
  // EventSource cannot send headers, so the SSE route may pass ?token=
  const header = req.headers.authorization?.replace(/^Bearer /i, '');
  const token = header ?? (req.url.includes('/track') ? (req.query as any)?.token : undefined);
  if (!token) throw new AppError(401, 'UNAUTHENTICATED', 'Missing bearer token');
  try {
    const p = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    req.user = { id: p.sub!, role: p.role };
  } catch {
    throw new AppError(401, 'UNAUTHENTICATED', 'Invalid or expired token');
  }
  if (!roles.includes(req.user.role)) throw forbidden();
};

export async function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${(await scrypt(password, salt, 32)).toString('hex')}`;
}

export async function checkPassword(password: string, stored: string) {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(await scrypt(password, salt, 32), Buffer.from(hash, 'hex'));
}
