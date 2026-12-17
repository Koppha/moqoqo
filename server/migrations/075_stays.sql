-- Hotels & stays (mini app): hotels, guest houses, lodges and B&Bs in Lesotho, each run by an EcoCash merchant.
-- Guests pay the whole stay with the PIN; the money is held until check-in (or the auto-release day) and then paid to
-- the property less ETL's commission. Additive only.
-- Money uses the marketplace ledger kinds ('market' guest → held, 'market_payout' held → property, 'market_refund'
-- held → guest), so this migration doesn't touch the shared transactions_kind_check.

CREATE TABLE stay_properties (
  id               text PRIMARY KEY,
  owner_id         text NOT NULL REFERENCES users (id),
  name             text NOT NULL,
  type             text NOT NULL CHECK (type IN ('hotel', 'guesthouse', 'lodge', 'bnb')),
  district         text NOT NULL,
  town             text NOT NULL,
  address          text NOT NULL DEFAULT '',
  lat              double precision,
  lng              double precision,
  phone            text,
  description      text NOT NULL DEFAULT '',
  photos           jsonb NOT NULL DEFAULT '[]',
  amenities        jsonb NOT NULL DEFAULT '[]',
  check_in_time    text NOT NULL DEFAULT '14:00',
  check_out_time   text NOT NULL DEFAULT '10:00',
  -- Free cancellation until this many days before check-in; NULL = the portal default.
  free_cancel_days integer CHECK (free_cancel_days IS NULL OR free_cancel_days BETWEEN 0 AND 60),
  published        boolean NOT NULL DEFAULT false,
  demo             boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stay_properties_browse ON stay_properties (published, district);
CREATE INDEX stay_properties_owner ON stay_properties (owner_id);

CREATE TABLE stay_rooms (
  id                  text PRIMARY KEY,
  property_id         text NOT NULL REFERENCES stay_properties (id),
  name                text NOT NULL,
  adults              integer NOT NULL CHECK (adults BETWEEN 1 AND 20),
  children            integer NOT NULL DEFAULT 0 CHECK (children BETWEEN 0 AND 20),
  beds                text NOT NULL DEFAULT '',
  price_cents         bigint NOT NULL CHECK (price_cents > 0),
  weekend_price_cents bigint CHECK (weekend_price_cents IS NULL OR weekend_price_cents > 0),
  quantity            integer NOT NULL CHECK (quantity BETWEEN 0 AND 1000),
  photos              jsonb NOT NULL DEFAULT '[]',
  enabled             boolean NOT NULL DEFAULT true,
  sort                integer NOT NULL DEFAULT 0,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stay_rooms_property ON stay_rooms (property_id);

-- Dates a property (or one room type) can't be booked: maintenance, closed. to_date is exclusive (like check-out).
CREATE TABLE stay_blocks (
  id          text PRIMARY KEY,
  property_id text NOT NULL REFERENCES stay_properties (id),
  room_id     text REFERENCES stay_rooms (id),
  from_date   date NOT NULL,
  to_date     date NOT NULL CHECK (to_date > from_date),
  reason      text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stay_blocks_property ON stay_blocks (property_id, from_date);

CREATE SEQUENCE stay_booking_seq;

CREATE TABLE stay_bookings (
  id               text PRIMARY KEY,
  reference        text NOT NULL UNIQUE,
  client_id        text NOT NULL,
  guest_id         text NOT NULL REFERENCES users (id),
  owner_id         text NOT NULL REFERENCES users (id),
  property_id      text NOT NULL REFERENCES stay_properties (id),
  room_id          text NOT NULL REFERENCES stay_rooms (id),
  property_name    text NOT NULL,
  room_name        text NOT NULL,
  rooms            integer NOT NULL CHECK (rooms > 0),
  check_in         date NOT NULL,
  check_out        date NOT NULL CHECK (check_out > check_in),
  nights           integer NOT NULL CHECK (nights > 0),
  adults           integer NOT NULL CHECK (adults > 0),
  children         integer NOT NULL DEFAULT 0,
  guest_name       text NOT NULL,
  guest_phone      text,
  requests         text,
  room_total_cents bigint NOT NULL CHECK (room_total_cents > 0),
  fee_cents        bigint NOT NULL DEFAULT 0,
  total_cents      bigint NOT NULL CHECK (total_cents > 0),
  commission_cents bigint NOT NULL DEFAULT 0,
  -- Policy at the time of booking.
  free_cancel_days integer NOT NULL,
  late_kept_percent integer NOT NULL,
  status           text NOT NULL CHECK (status IN ('confirmed', 'checked_in', 'completed', 'cancelled', 'no_show', 'disputed')),
  code             text NOT NULL,
  code_attempts    integer NOT NULL DEFAULT 0,
  released         boolean NOT NULL DEFAULT false,
  refunded_cents   bigint NOT NULL DEFAULT 0,
  dispute_reason   text,
  resolution       text,
  paid_tx          text REFERENCES transactions (id),
  review_rating    integer CHECK (review_rating IS NULL OR review_rating BETWEEN 1 AND 5),
  review_comment   text,
  review_hidden    boolean NOT NULL DEFAULT false,
  reviewed_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (guest_id, client_id)
);
CREATE INDEX stay_bookings_guest ON stay_bookings (guest_id, check_in DESC);
CREATE INDEX stay_bookings_owner ON stay_bookings (owner_id, check_in);
CREATE INDEX stay_bookings_room_dates ON stay_bookings (room_id, check_in, check_out) WHERE status <> 'cancelled';
CREATE INDEX stay_bookings_release ON stay_bookings (check_in) WHERE status = 'confirmed' AND NOT released;
