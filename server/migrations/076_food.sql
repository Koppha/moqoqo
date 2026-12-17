-- Food delivery (restaurants, Meituan-style): customers order from a restaurant's menu, the restaurant accepts and
-- cooks, a Rides driver who opted in to deliveries picks it up and brings it. EcoCash only. Additive only.
--
-- Money reuses the marketplace ledger kinds (as Tickets and Stays do): 'market' holds the order total outside the
-- wallets, 'market_payout' pays the restaurant (subtotal less commission) and the courier (delivery fee),
-- 'market_refund' gives it back. ETL's commission and the service fee stay with EcoCash. No kind constraint change.

-- Drivers choose whether they also take deliveries (Rides › Driver › Deliveries).
ALTER TABLE ride_drivers ADD COLUMN IF NOT EXISTS delivers boolean NOT NULL DEFAULT false;

-- A restaurant belongs to a merchant business account (the wallet that gets paid). ETL approves it in the portal.
CREATE TABLE food_restaurants (
  id             text PRIMARY KEY,
  owner_id       text NOT NULL REFERENCES users (id),
  name           text NOT NULL,
  cuisine        text NOT NULL,
  description    text NOT NULL DEFAULT '',
  photo          text,
  address        text NOT NULL DEFAULT '',
  lat            double precision NOT NULL,
  lng            double precision NOT NULL,
  -- Opening hours, Lesotho time, 'HH:MM'. close < open means it closes after midnight.
  open_time      text NOT NULL DEFAULT '08:00',
  close_time     text NOT NULL DEFAULT '21:00',
  prep_minutes   integer NOT NULL DEFAULT 20 CHECK (prep_minutes BETWEEN 1 AND 180),
  radius_km      numeric(6, 2) NOT NULL DEFAULT 6 CHECK (radius_km > 0),
  min_order_cents bigint NOT NULL DEFAULT 0 CHECK (min_order_cents >= 0),
  -- The owner's "open now" switch (busy, out of gas…), on top of the hours.
  is_open        boolean NOT NULL DEFAULT true,
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'suspended')),
  note           text,
  demo           boolean NOT NULL DEFAULT false,
  decided_at     timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX food_restaurants_owner ON food_restaurants (owner_id);
CREATE INDEX food_restaurants_status ON food_restaurants (status);

CREATE TABLE food_categories (
  id             text PRIMARY KEY,
  restaurant_id  text NOT NULL REFERENCES food_restaurants (id) ON DELETE CASCADE,
  name           text NOT NULL,
  sort           integer NOT NULL DEFAULT 0
);
CREATE INDEX food_categories_restaurant ON food_categories (restaurant_id, sort);

CREATE TABLE food_items (
  id             text PRIMARY KEY,
  restaurant_id  text NOT NULL REFERENCES food_restaurants (id) ON DELETE CASCADE,
  category_id    text REFERENCES food_categories (id) ON DELETE SET NULL,
  name           text NOT NULL,
  description    text NOT NULL DEFAULT '',
  price_cents    bigint NOT NULL CHECK (price_cents > 0),
  photo          text,
  available      boolean NOT NULL DEFAULT true,
  -- Extras the customer can add: [{ "id", "name", "price" }] (price in Maloti).
  extras         jsonb NOT NULL DEFAULT '[]',
  sort           integer NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX food_items_restaurant ON food_items (restaurant_id, sort);

CREATE SEQUENCE food_order_seq;

CREATE TABLE food_orders (
  id                 text PRIMARY KEY,
  reference          text NOT NULL UNIQUE,
  client_id          text NOT NULL,
  customer_id        text NOT NULL REFERENCES users (id),
  restaurant_id      text NOT NULL REFERENCES food_restaurants (id),
  owner_id           text NOT NULL REFERENCES users (id),
  courier_id         text REFERENCES users (id),
  status             text NOT NULL CHECK (status IN ('placed', 'accepted', 'preparing', 'ready', 'picked_up', 'delivered', 'rejected', 'cancelled', 'expired')),
  -- What was ordered, as it was priced then: [{ itemId, name, qty, unitPrice, extras: [{ name, price }], lineTotal }].
  items              jsonb NOT NULL,
  subtotal_cents     bigint NOT NULL CHECK (subtotal_cents > 0),
  delivery_fee_cents bigint NOT NULL CHECK (delivery_fee_cents >= 0),
  service_fee_cents  bigint NOT NULL CHECK (service_fee_cents >= 0),
  total_cents        bigint NOT NULL CHECK (total_cents > 0),
  commission_percent numeric(5, 2) NOT NULL,
  commission_cents   bigint NOT NULL DEFAULT 0,
  distance_km        numeric(8, 2) NOT NULL,
  drop_name          text NOT NULL,
  drop_lat           double precision NOT NULL,
  drop_lng           double precision NOT NULL,
  note               text,
  -- The customer's 4-digit delivery code: the courier enters it to finish the delivery.
  code               text NOT NULL,
  code_attempts      integer NOT NULL DEFAULT 0,
  held_tx            text REFERENCES transactions (id),
  -- The restaurant must accept by then, or the order expires and the money goes back.
  accept_by          timestamptz NOT NULL,
  -- When the order was last offered to couriers (the sweeper offers it again, wider, after a while).
  offered_at         timestamptz,
  offer_round        integer NOT NULL DEFAULT 0,
  accepted_at        timestamptz,
  ready_at           timestamptz,
  courier_at         timestamptz,
  picked_up_at       timestamptz,
  delivered_at       timestamptz,
  cancelled_at       timestamptz,
  cancelled_by       text CHECK (cancelled_by IN ('customer', 'restaurant', 'admin', 'system')),
  cancel_reason      text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (customer_id, client_id)
);
CREATE INDEX food_orders_customer ON food_orders (customer_id, created_at DESC);
CREATE INDEX food_orders_restaurant ON food_orders (restaurant_id, created_at DESC);
CREATE INDEX food_orders_courier ON food_orders (courier_id, created_at DESC);
CREATE INDEX food_orders_open ON food_orders (status) WHERE status IN ('placed', 'accepted', 'preparing', 'ready', 'picked_up');

-- Couriers who turned an order down don't see it again.
CREATE TABLE food_declines (
  order_id    text NOT NULL REFERENCES food_orders (id) ON DELETE CASCADE,
  courier_id  text NOT NULL REFERENCES users (id),
  PRIMARY KEY (order_id, courier_id)
);
