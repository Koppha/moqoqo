-- Rides v2 (works like the big ride-hailing apps): ride types (Express, Comfort, XL, Women drivers), a fixed upfront price
-- with automatic matching (or the passenger's own offer), and payment AT THE END of the trip: EcoCash wallet taken
-- automatically (PIN once at booking as consent), EcoCash wallet with the PIN at the end, or cash to the driver.
-- Safety: share-trip link, SOS, route-deviation and long-stop alerts. Additive; rides from v1 keep working (their fare
-- was held at booking: prepaid = true).

-- ---------- drivers ----------
ALTER TABLE ride_drivers ADD COLUMN IF NOT EXISTS gender text CHECK (gender IN ('female', 'male'));
ALTER TABLE ride_drivers ADD COLUMN IF NOT EXISTS seats integer NOT NULL DEFAULT 4;
-- Ride types the driver asked for, and the ones EcoCash approved them for (only approved types get trips).
ALTER TABLE ride_drivers ADD COLUMN IF NOT EXISTS wanted_types text[] NOT NULL DEFAULT '{express}';
ALTER TABLE ride_drivers ADD COLUMN IF NOT EXISTS types text[] NOT NULL DEFAULT '{express}';
-- Commission on cash trips the driver couldn't pay from the wallet yet. Over the portal limit: can't go online.
ALTER TABLE ride_drivers ADD COLUMN IF NOT EXISTS commission_owed_cents bigint NOT NULL DEFAULT 0;
-- Destination mode: only trips heading this way, until dest_until.
ALTER TABLE ride_drivers ADD COLUMN IF NOT EXISTS dest_name text;
ALTER TABLE ride_drivers ADD COLUMN IF NOT EXISTS dest_lat double precision;
ALTER TABLE ride_drivers ADD COLUMN IF NOT EXISTS dest_lng double precision;
ALTER TABLE ride_drivers ADD COLUMN IF NOT EXISTS dest_until timestamptz;

-- ---------- rides ----------
ALTER TABLE rides DROP CONSTRAINT IF EXISTS rides_status_check;
ALTER TABLE rides ADD CONSTRAINT rides_status_check
  CHECK (status IN ('scheduled', 'requested', 'accepted', 'arrived', 'in_trip', 'completed', 'cancelled', 'expired'));

ALTER TABLE rides ADD COLUMN IF NOT EXISTS ride_type text NOT NULL DEFAULT 'express';
-- fixed: EcoCash's upfront price, matched to one driver at a time. offer: the passenger's own fare, sent to all nearby.
ALTER TABLE rides ADD COLUMN IF NOT EXISTS pricing text NOT NULL DEFAULT 'offer' CHECK (pricing IN ('fixed', 'offer'));
ALTER TABLE rides ADD COLUMN IF NOT EXISTS pay_method text NOT NULL DEFAULT 'wallet_auto' CHECK (pay_method IN ('wallet_auto', 'wallet_pin', 'cash'));
-- v1 rides: the fare was taken (held) at booking.
ALTER TABLE rides ADD COLUMN IF NOT EXISTS prepaid boolean NOT NULL DEFAULT false;
UPDATE rides SET prepaid = true WHERE held_tx IS NOT NULL;
ALTER TABLE rides ADD COLUMN IF NOT EXISTS consent_at timestamptz;
ALTER TABLE rides ADD COLUMN IF NOT EXISTS surge numeric(4, 2) NOT NULL DEFAULT 1;
ALTER TABLE rides ADD COLUMN IF NOT EXISTS duration_min integer;
ALTER TABLE rides ADD COLUMN IF NOT EXISTS stops jsonb NOT NULL DEFAULT '[]';
ALTER TABLE rides ADD COLUMN IF NOT EXISTS rider_name text;
ALTER TABLE rides ADD COLUMN IF NOT EXISTS scheduled_for timestamptz;
-- What the trip finally cost (fare + waiting + stops), the tip, and a late-cancellation fee.
ALTER TABLE rides ADD COLUMN IF NOT EXISTS waiting_cents bigint NOT NULL DEFAULT 0;
ALTER TABLE rides ADD COLUMN IF NOT EXISTS stops_cents bigint NOT NULL DEFAULT 0;
ALTER TABLE rides ADD COLUMN IF NOT EXISTS final_cents bigint;
ALTER TABLE rides ADD COLUMN IF NOT EXISTS tip_cents bigint NOT NULL DEFAULT 0;
ALTER TABLE rides ADD COLUMN IF NOT EXISTS cancel_fee_cents bigint NOT NULL DEFAULT 0;
-- none → pending (trip running) → paid | awaiting_pin (PIN at the end) | cash | debt (driver paid, passenger owes) | refunded
ALTER TABLE rides ADD COLUMN IF NOT EXISTS payment_status text NOT NULL DEFAULT 'none'
  CHECK (payment_status IN ('none', 'pending', 'paid', 'awaiting_pin', 'cash', 'debt', 'refunded'));
UPDATE rides SET payment_status = 'paid' WHERE status = 'completed' AND prepaid;
ALTER TABLE rides ADD COLUMN IF NOT EXISTS pay_due_at timestamptz;
ALTER TABLE rides ADD COLUMN IF NOT EXISTS refunded_cents bigint NOT NULL DEFAULT 0;
-- Fixed-price matching: the driver being asked now (15 s), how many rounds so far.
ALTER TABLE rides ADD COLUMN IF NOT EXISTS offered_driver_id text REFERENCES users (id);
ALTER TABLE rides ADD COLUMN IF NOT EXISTS offered_at timestamptz;
ALTER TABLE rides ADD COLUMN IF NOT EXISTS offer_round integer NOT NULL DEFAULT 0;
-- Share-trip link (read-only, no numbers).
ALTER TABLE rides ADD COLUMN IF NOT EXISTS share_token text;
CREATE UNIQUE INDEX IF NOT EXISTS rides_share_token ON rides (share_token) WHERE share_token IS NOT NULL;
-- Trip watch: where the car last moved, and when an alert was raised.
ALTER TABLE rides ADD COLUMN IF NOT EXISTS track_lat double precision;
ALTER TABLE rides ADD COLUMN IF NOT EXISTS track_lng double precision;
ALTER TABLE rides ADD COLUMN IF NOT EXISTS track_moved_at timestamptz;
ALTER TABLE rides ADD COLUMN IF NOT EXISTS deviation_alerted_at timestamptz;
ALTER TABLE rides ADD COLUMN IF NOT EXISTS stop_alerted_at timestamptz;
CREATE INDEX IF NOT EXISTS rides_scheduled ON rides (scheduled_for) WHERE status = 'scheduled';
CREATE INDEX IF NOT EXISTS rides_pay_due ON rides (pay_due_at) WHERE payment_status = 'awaiting_pin';

-- Passengers who owe for a trip (short of money at the end, or didn't confirm in time). The driver was paid anyway.
CREATE TABLE IF NOT EXISTS ride_debts (
  id          text PRIMARY KEY,
  ride_id     text NOT NULL REFERENCES rides (id),
  user_id     text NOT NULL REFERENCES users (id),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  reason      text NOT NULL,
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'waived')),
  reminded_at timestamptz,
  paid_tx     text REFERENCES transactions (id),
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  closed_at   timestamptz
);
CREATE INDEX IF NOT EXISTS ride_debts_open ON ride_debts (user_id) WHERE status = 'open';

-- Home and Work.
CREATE TABLE IF NOT EXISTS ride_saved_places (
  user_id    text NOT NULL REFERENCES users (id),
  kind       text NOT NULL CHECK (kind IN ('home', 'work')),
  name       text NOT NULL,
  lat        double precision NOT NULL,
  lng        double precision NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, kind)
);

-- Who to tell when the passenger presses SOS.
CREATE TABLE IF NOT EXISTS ride_trusted_contacts (
  user_id    text PRIMARY KEY REFERENCES users (id),
  name       text NOT NULL,
  msisdn     text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- SOS presses and automatic trip alerts, for portal staff.
CREATE TABLE IF NOT EXISTS ride_alerts (
  id          text PRIMARY KEY,
  ride_id     text NOT NULL REFERENCES rides (id),
  kind        text NOT NULL CHECK (kind IN ('sos', 'deviation', 'long_stop')),
  raised_by   text REFERENCES users (id),
  role        text CHECK (role IN ('passenger', 'driver')),
  lat         double precision,
  lng         double precision,
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  resolution  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  closed_at   timestamptz
);
CREATE INDEX IF NOT EXISTS ride_alerts_open ON ride_alerts (status, created_at DESC);

-- In-ride messages between passenger and driver (neither sees the other's number).
CREATE TABLE IF NOT EXISTS ride_messages (
  id         text PRIMARY KEY,
  ride_id    text NOT NULL REFERENCES rides (id),
  sender_id  text NOT NULL REFERENCES users (id),
  text       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ride_messages_ride ON ride_messages (ride_id, created_at);
