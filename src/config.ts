const env = process.env;

export const config = {
  port: Number(env.PORT ?? 3000),
  databaseUrl: env.DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5432/tomato',
  redisUrl: env.REDIS_URL ?? 'redis://localhost:6379',
  jwtSecret: env.JWT_SECRET ?? 'dev-secret',
  webhookSecret: env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  evalEnabled: env.EVAL_ENABLED === 'true',
  adminEmail: env.ADMIN_EMAIL,
  adminPassword: env.ADMIN_PASSWORD,
  llm: { baseUrl: env.LLM_BASE_URL, apiKey: env.LLM_API_KEY, model: env.LLM_MODEL },
  offerTtlMs: Number(env.OFFER_TTL_MS ?? 30_000),
  riderStaleMs: Number(env.RIDER_STALE_MS ?? 60_000),
  radiusKm: Number(env.DISPATCH_RADIUS_KM ?? 5),
};

if (env.NODE_ENV === 'production' && !env.JWT_SECRET) throw new Error('JWT_SECRET is required');
