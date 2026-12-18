-- Rides for someone else, and "Ask someone to pay".
-- 1) Booking for someone else takes the rider's phone number: the rider gets the driver, car, plate, ETA and the ride
--    code by SMS (and in the app if they use EcoCash). The driver only ever sees the rider's name.
-- 2) A new pay method, 'payer': another EcoCash user approves with their PIN (consent and a balance check, no money
--    moves) before matching starts, and is charged when the trip ends, up to a cap. Anything above the cap comes from
--    the passenger's wallet or becomes the passenger's debt. A payer who is short at the end: the driver is paid anyway
--    and the PASSENGER owes it (never the payer). Also usable after a "PIN at the end" trip.

ALTER TABLE rides DROP CONSTRAINT IF EXISTS rides_status_check;
ALTER TABLE rides ADD CONSTRAINT rides_status_check
  CHECK (status IN ('awaiting_payer', 'scheduled', 'requested', 'accepted', 'arrived', 'in_trip', 'completed', 'cancelled', 'expired'));

ALTER TABLE rides DROP CONSTRAINT IF EXISTS rides_pay_method_check;
ALTER TABLE rides ADD CONSTRAINT rides_pay_method_check CHECK (pay_method IN ('wallet_auto', 'wallet_pin', 'cash', 'payer'));

-- The rider (booked for someone else): their number, and their EcoCash account if they have one. Never shown to drivers.
ALTER TABLE rides ADD COLUMN IF NOT EXISTS rider_msisdn text;
ALTER TABLE rides ADD COLUMN IF NOT EXISTS rider_user_id text REFERENCES users (id);
-- Who paid (an approved payer) and how much of the total they paid.
ALTER TABLE rides ADD COLUMN IF NOT EXISTS payer_id text REFERENCES users (id);
ALTER TABLE rides ADD COLUMN IF NOT EXISTS payer_paid_cents bigint NOT NULL DEFAULT 0;

-- A request for someone else to pay for a ride: at booking (kind 'booking': approve now, charged at the end up to the
-- cap) or after a "PIN at the end" trip (kind 'after': pay the exact amount now).
CREATE TABLE IF NOT EXISTS ride_pay_requests (
  id           text PRIMARY KEY,
  ride_id      text NOT NULL REFERENCES rides (id),
  token        text NOT NULL UNIQUE,
  kind         text NOT NULL CHECK (kind IN ('booking', 'after')),
  payer_id     text NOT NULL REFERENCES users (id),
  asked_by     text NOT NULL REFERENCES users (id),
  -- booking: the most the payer can be charged. after: the amount due.
  cap_cents    bigint NOT NULL CHECK (cap_cents > 0),
  status       text NOT NULL DEFAULT 'asked' CHECK (status IN ('asked', 'approved', 'declined', 'expired', 'paid', 'short', 'cancelled')),
  expires_at   timestamptz NOT NULL,
  decided_at   timestamptz,
  paid_cents   bigint NOT NULL DEFAULT 0,
  paid_tx      text REFERENCES transactions (id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ride_pay_requests_ride ON ride_pay_requests (ride_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ride_pay_requests_payer ON ride_pay_requests (payer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ride_pay_requests_asked ON ride_pay_requests (expires_at) WHERE status = 'asked';
