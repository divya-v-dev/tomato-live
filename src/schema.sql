CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  lat           double precision,
  lng           double precision,
  capacity      int NOT NULL DEFAULT 2 CHECK (capacity > 0),
  load          int NOT NULL DEFAULT 0 CHECK (load >= 0),
  CHECK (load <= capacity)           -- last line of defence against over-assignment
);

CREATE TABLE IF NOT EXISTS orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     uuid NOT NULL REFERENCES users(id),
  restaurant_id   uuid NOT NULL REFERENCES users(id),
  rider_id        uuid REFERENCES users(id),
  status          text NOT NULL DEFAULT 'PLACED'
                  CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  items           jsonb NOT NULL,
  total           numeric(10,2) NOT NULL,
  paid            boolean NOT NULL DEFAULT false,
  drop_lat        double precision NOT NULL,
  drop_lng        double precision NOT NULL,
  idempotency_key text NOT NULL,
  request_hash    text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (customer_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS orders_waiting ON orders (created_at) WHERE status = 'READY' AND rider_id IS NULL;

CREATE TABLE IF NOT EXISTS offers (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   uuid NOT NULL REFERENCES orders(id),
  rider_id   uuid NOT NULL REFERENCES users(id),
  status     text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','expired','cancelled')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- At most one live offer per order, whatever the workers do.
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_offer ON offers (order_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS offers_by_rider ON offers (rider_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS order_events (
  id         bigserial PRIMARY KEY,
  order_id   uuid NOT NULL REFERENCES orders(id),
  status     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS events_by_order ON order_events (order_id);

CREATE TABLE IF NOT EXISTS payment_events (
  id          text PRIMARY KEY,
  order_id    uuid NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
