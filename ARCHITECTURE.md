# Architecture

    client -> Fastify API -> Postgres (orders, offers: source of truth)
                  |       -> Redis GEO (rider positions)
                  |       -> BullMQ -> dispatch worker (same deployable)
    client <- SSE <------- Redis pub/sub

## No double assignment
- Accept is one transaction: lock order, flip offer pending->accepted if unexpired, then `load + 1 WHERE load < capacity`.
  Any failure rolls back all of it.
- Partial unique index: one pending offer per order.
- Dispatch locks the rider row (`SKIP LOCKED`) and counts load plus pending offers against capacity.
- `CHECK (load <= capacity)` backs this up in the database.
- Lock order is always order -> offer -> rider, to avoid deadlocks.

## Late accept
The update requires `expires_at > clock_timestamp()`, so it returns 409 `OFFER_EXPIRED` even if the delayed job is late.
The rider is then skipped for that order for 5 minutes.

## Reliability
A sweep job every 2 s expires offers, removes riders silent for 60 s and retries READY orders with no offer.
This recovers from a crash between commit and enqueue.

## Location scaling
A ping is one Redis `GEOADD` + `ZADD` and a publish; no database write. To grow: shard geo keys by city or zone,
then use Redis Cluster; run more API instances (SSE fans out through pub/sub).

## Payments
HMAC over the raw body, constant-time compare, 5 minute timestamp window, event id stored in the same transaction as the update.

## AI support
The model reads data only through the `get_order` tool, which enforces ownership. Replies that omit or contradict the
real status are replaced by a rule-based answer, which is also used with no API key or on timeout.
Delay reasons are deterministic rules so ops can audit them.

## Known limits
- ETA is straight-line distance at 20 km/h plus prep time; no road or traffic data.
- No refunds for cancelled paid orders.
- Batching does not optimise the route; surge-aware pricing or assignment is not built.
