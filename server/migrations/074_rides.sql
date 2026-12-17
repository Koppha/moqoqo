-- Rides (ride hailing, ETL BRS v1.1): passengers offer a fare, nearby approved drivers accept. EcoCash only, no cash.
-- Additive only.

-- New ledger kinds: 'ride' (the passenger's fare, held outside the wallets when the ride is requested), 'ride_payout'
-- (the fare less ETL's commission, released to the driver when the trip is complete), 'ride_refund' (the held fare back
-- to the passenger: cancelled before pickup, or no driver took it). ETL's commission stays with EcoCash (not paid out).
ALTER TABLE transactions DROP CONSTRAINT IF EXISTS transactions_kind_check;
ALTER TABLE transactions ADD CONSTRAINT transactions_kind_check
  CHECK (kind IN ('send', 'mpho', 'request', 'bill', 'merchant', 'tap', 'qr', 'cashin', 'cashout', 'float', 'register',
                  'ecosure', 'claim', 'topup', 'withdraw', 'fee', 'service', 'atm', 'atm_refund', 'loan', 'loan_repay', 'loyalty',
                  'market', 'market_payout', 'market_refund', 'market_fee',
                  'ride', 'ride_payout', 'ride_refund'));

-- One row per person who applied to drive. ETL approves them in the portal (documents, age 21+).
CREATE TABLE ride_drivers (
  user_id         text PRIMARY KEY REFERENCES users (id),
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'suspended')),
  date_of_birth   date NOT NULL,
  licence_number  text NOT NULL,
  vehicle_make    text NOT NULL,
  vehicle_model   text NOT NULL,
  vehicle_colour  text NOT NULL,
  vehicle_plate   text NOT NULL,
  vehicle_year    integer NOT NULL,
  -- ecosure_uploads ids (the shared document upload store): driver's licence and vehicle disc photos.
  licence_upload  text,
  disc_upload     text,
  -- Why ETL rejected or suspended them (shown to the driver).
  note            text,
  online          boolean NOT NULL DEFAULT false,
  lat             double precision,
  lng             double precision,
  located_at      timestamptz,
  decided_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ride_drivers_online ON ride_drivers (online, status);

CREATE SEQUENCE ride_seq;

CREATE TABLE rides (
  id                 text PRIMARY KEY,
  reference          text NOT NULL UNIQUE,
  client_id          text NOT NULL,
  passenger_id       text NOT NULL REFERENCES users (id),
  driver_id          text REFERENCES users (id),
  status             text NOT NULL CHECK (status IN ('requested', 'accepted', 'arrived', 'in_trip', 'completed', 'cancelled', 'expired')),
  pickup_name        text NOT NULL,
  pickup_lat         double precision NOT NULL,
  pickup_lng         double precision NOT NULL,
  drop_name          text NOT NULL,
  drop_lat           double precision NOT NULL,
  drop_lng           double precision NOT NULL,
  distance_km        numeric(8, 2) NOT NULL,
  fare_cents         bigint NOT NULL CHECK (fare_cents > 0),
  night              boolean NOT NULL DEFAULT false,
  commission_percent numeric(5, 2) NOT NULL,
  commission_cents   bigint NOT NULL DEFAULT 0,
  -- The passenger's 4-digit ride code: the driver enters it to start the trip.
  code               text NOT NULL,
  code_attempts      integer NOT NULL DEFAULT 0,
  held_tx            text REFERENCES transactions (id),
  expires_at         timestamptz NOT NULL,
  accepted_at        timestamptz,
  arrived_at         timestamptz,
  started_at         timestamptz,
  completed_at       timestamptz,
  cancelled_at       timestamptz,
  cancelled_by       text CHECK (cancelled_by IN ('passenger', 'driver', 'admin')),
  cancel_reason      text,
  -- Stars the passenger gave the driver, and the driver gave the passenger.
  driver_stars       integer CHECK (driver_stars BETWEEN 1 AND 5),
  driver_comment     text,
  passenger_stars    integer CHECK (passenger_stars BETWEEN 1 AND 5),
  passenger_comment  text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (passenger_id, client_id)
);
CREATE INDEX rides_open ON rides (status, expires_at) WHERE status = 'requested';
CREATE INDEX rides_passenger ON rides (passenger_id, created_at DESC);
CREATE INDEX rides_driver ON rides (driver_id, created_at DESC);

-- Drivers who turned a request down don't see it again.
CREATE TABLE ride_declines (
  ride_id    text NOT NULL REFERENCES rides (id) ON DELETE CASCADE,
  driver_id  text NOT NULL REFERENCES users (id),
  PRIMARY KEY (ride_id, driver_id)
);

-- Incidents reported by a passenger or driver (ETL doesn't monitor the trip itself).
CREATE TABLE ride_reports (
  id           text PRIMARY KEY,
  ride_id      text NOT NULL REFERENCES rides (id),
  reporter_id  text NOT NULL REFERENCES users (id),
  reporter_role text NOT NULL CHECK (reporter_role IN ('passenger', 'driver')),
  reason       text NOT NULL,
  detail       text,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  resolution   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  closed_at    timestamptz
);
CREATE INDEX ride_reports_open ON ride_reports (status, created_at DESC);
