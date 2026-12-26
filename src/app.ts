import Fastify from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import rateLimit from '@fastify/rate-limit';
import { AppError } from './errors.ts';
import { routes } from './routes.ts';

export async function buildApp() {
  const app = Fastify({ logger: process.env.NODE_ENV === 'production', trustProxy: true });

  // Keep the exact bytes: the webhook signature is computed over the raw body.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    req.rawBody = body as string;
    try { done(null, body ? JSON.parse(body as string) : {}); }
    catch { done(new AppError(400, 'INVALID_JSON', 'Body is not valid JSON'), undefined); }
  });

  app.setErrorHandler((err: any, req, reply) => {
    let status = err.statusCode ?? 500;
    let code = 'BAD_REQUEST', message = err.message, details = undefined;
    if (err instanceof AppError) ({ status, code, details } = err);
    else if (err.validation) { status = 400; code = 'VALIDATION_ERROR'; details = err.validation; }
    else if (status === 429) code = 'RATE_LIMITED';
    else if (status >= 500) { console.error(err); code = 'INTERNAL'; message = 'Something went wrong'; }
    reply.status(status).send({ error: { code, message, details } });
  });
  app.setNotFoundHandler((req, reply) =>
    reply.status(404).send({ error: { code: 'NOT_FOUND', message: `No route ${req.method} ${req.url}` } }));

  await app.register(swagger, { openapi: {
    info: { title: 'Tomato Live', version: '1.0.0' },
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
    security: [{ bearer: [] }],
  } });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  await app.register(rateLimit, { global: false });
  await app.register(routes);
  return app;
}
