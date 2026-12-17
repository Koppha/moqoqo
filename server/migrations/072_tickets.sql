-- Events & tickets (mini app, modelled on ecoticket.co.ls). Additive only.
-- Money uses the marketplace ledger kinds ('market' buyer → organiser, 'market_fee' ETL's commission from the organiser,
-- 'market_refund' money back), so this migration doesn't touch the shared transactions_kind_check.

CREATE TABLE ticket_events (
  id            text PRIMARY KEY,
  title         text NOT NULL,
  category_id   text NOT NULL,
  mode          text NOT NULL DEFAULT 'venue' CHECK (mode IN ('venue', 'online')),
  venue         text,
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  description   text NOT NULL DEFAULT '',
  image_url     text,
  organiser_id  text NOT NULL REFERENCES users (id),
  published     boolean NOT NULL DEFAULT false,
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled')),
  -- Where the event came from: 'local' (made in the portal) or e.g. 'ecoticket:19' once synced from EcoTicket.
  source        text NOT NULL DEFAULT 'local',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at >= starts_at)
);
CREATE INDEX ticket_events_browse ON ticket_events (published, status, starts_at);

CREATE TABLE ticket_tiers (
  id            text PRIMARY KEY,
  event_id      text NOT NULL REFERENCES ticket_events (id) ON DELETE CASCADE,
  name          text NOT NULL,
  price_cents   bigint NOT NULL CHECK (price_cents > 0),
  quantity      integer NOT NULL CHECK (quantity >= 0),
  sold          integer NOT NULL DEFAULT 0 CHECK (sold >= 0),
  sale_starts   timestamptz NOT NULL,
  sale_ends     timestamptz NOT NULL,
  sort          integer NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (sold <= quantity),
  CHECK (sale_ends > sale_starts)
);
CREATE INDEX ticket_tiers_event ON ticket_tiers (event_id, sort);

CREATE SEQUENCE ticket_order_seq;

CREATE TABLE ticket_orders (
  id                text PRIMARY KEY,
  reference         text NOT NULL UNIQUE,
  client_id         text NOT NULL,
  buyer_id          text NOT NULL REFERENCES users (id),
  event_id          text NOT NULL REFERENCES ticket_events (id),
  organiser_id      text NOT NULL REFERENCES users (id),
  subtotal_cents    bigint NOT NULL CHECK (subtotal_cents > 0),
  fee_cents         bigint NOT NULL DEFAULT 0,
  commission_cents  bigint NOT NULL DEFAULT 0,
  status            text NOT NULL DEFAULT 'paid' CHECK (status IN ('paid', 'refunded')),
  paid_tx           text REFERENCES transactions (id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (buyer_id, client_id)
);
CREATE INDEX ticket_orders_event ON ticket_orders (event_id);

CREATE TABLE tickets (
  id            text PRIMARY KEY,
  code          text NOT NULL UNIQUE,
  order_id      text NOT NULL REFERENCES ticket_orders (id),
  event_id      text NOT NULL REFERENCES ticket_events (id),
  tier_id       text NOT NULL REFERENCES ticket_tiers (id),
  holder_id     text NOT NULL REFERENCES users (id),
  price_cents   bigint NOT NULL,
  status        text NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'used', 'refunded')),
  used_at       timestamptz,
  -- Gate staff user id, or 'admin:<id>' when checked in from the portal.
  used_by       text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tickets_holder ON tickets (holder_id, created_at DESC);
CREATE INDEX tickets_event ON tickets (event_id, status);

CREATE TABLE ticket_gate_staff (
  event_id    text NOT NULL REFERENCES ticket_events (id) ON DELETE CASCADE,
  user_id     text NOT NULL REFERENCES users (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, user_id)
);

CREATE TABLE ticket_reports (
  id          text PRIMARY KEY,
  event_id    text NOT NULL REFERENCES ticket_events (id) ON DELETE CASCADE,
  user_id     text NOT NULL REFERENCES users (id),
  reason      text NOT NULL CHECK (reason IN ('cancelled', 'fraudulent', 'spam', 'other')),
  note        text,
  resolved    boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ticket_ratings (
  event_id    text NOT NULL REFERENCES ticket_events (id) ON DELETE CASCADE,
  user_id     text NOT NULL REFERENCES users (id),
  stars       integer NOT NULL CHECK (stars BETWEEN 1 AND 5),
  comment     text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, user_id)
);
