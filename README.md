# Tomato Live

Order dispatch and live tracking backend. Fastify, TypeScript, Postgres, Redis, BullMQ.

- API docs: `/docs`
- Live URL: https://tomato-live-8n7e.onrender.com

## Run
    cp .env.example .env      # set JWT_SECRET and ADMIN_PASSWORD
    docker compose up --build

Without Docker: start Postgres and Redis, export the variables from `.env.example`, then `npm ci && npm start`.

## Test
    npm test                                   # race, webhook and state tests; FLUSHES the Redis it uses
    BASE_URL=http://localhost:3000 npm run simulate   # 100 moving riders, 200 orders

## Flow
1. `POST /api/orders` (customer, `Idempotency-Key`): `{"restaurant_id", "items":[{"name","qty","price"}]` or `"total", "drop":{"lat","lng"}}`
2. Payment webhook marks the order paid.
3. Restaurant: `POST /api/orders/:id/status` with `ACCEPTED`, then `READY`.
4. Dispatch offers it to a rider, who accepts within 30 s.
5. Rider: `PICKED_UP`, then `DELIVERED`.

## Live tracking (SSE)
`GET /api/orders/:id/track` with `Authorization: Bearer <token>` or `?token=` (for browser `EventSource`).
Events: `status` `{order_id,status,paid,rider_id,eta_minutes}` and `location` `{order_id,lat,lng,eta_minutes}`.

## Other endpoints
`/api/auth/register`, `/api/auth/login`, `/api/support/ask`, `/api/admin/delays` (admin).
`/api/eval/actors` exists only when `EVAL_ENABLED=true`. It is unauthenticated by design of the test hooks.

## Bonus
- Rate limiting on login, register and support.
- Batching: a rider already collecting from the same restaurant for a drop within 2 km is preferred.

