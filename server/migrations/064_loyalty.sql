-- Loyalty programme (EcoCash Rewards). Additive only.

-- New ledger kind 'loyalty': points redeemed for cash, paid into the wallet (from outside: ETL funds rewards).
ALTER TABLE transactions DROP CONSTRAINT IF EXISTS transactions_kind_check;
ALTER TABLE transactions ADD CONSTRAINT transactions_kind_check
  CHECK (kind IN ('send', 'mpho', 'request', 'bill', 'merchant', 'tap', 'qr', 'cashin', 'cashout', 'float', 'register',
                  'ecosure', 'claim', 'topup', 'withdraw', 'fee', 'service', 'atm', 'atm_refund', 'loan', 'loan_repay', 'loyalty'));

-- Merchant-funded offers: extra points per M1 paid at a merchant, up to a budget of points.
CREATE TABLE loyalty_offers (
  id            text PRIMARY KEY,
  merchant_id   text NOT NULL REFERENCES users (id),
  title         jsonb NOT NULL,
  extra_rate    numeric(8, 2) NOT NULL CHECK (extra_rate > 0),
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  budget_points integer NOT NULL CHECK (budget_points > 0),
  given_points  integer NOT NULL DEFAULT 0 CHECK (given_points >= 0),
  ended_at      timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
CREATE INDEX loyalty_offers_merchant_idx ON loyalty_offers (merchant_id, ends_at);

-- Every points movement: earned (+), bonuses and offers (+), redemptions and expiry (−).
CREATE TABLE loyalty_entries (
  id              text PRIMARY KEY,
  user_id         text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('earn', 'bonus', 'offer', 'redeem', 'expire', 'adjust')),
  points          integer NOT NULL CHECK (points <> 0),
  label           text NOT NULL,
  transaction_id  text REFERENCES transactions (id),
  offer_id        text REFERENCES loyalty_offers (id),
  -- Milestones are given once per key (e.g. first_ecosure, active_month:2026-12).
  milestone_key   text,
  expires_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, milestone_key)
);
CREATE INDEX loyalty_entries_user_idx ON loyalty_entries (user_id, created_at DESC);

CREATE TABLE loyalty_redemptions (
  id          text PRIMARY KEY,
  user_id     text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  client_id   text NOT NULL,
  reward      jsonb NOT NULL,
  points      integer NOT NULL CHECK (points > 0),
  reference   text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, client_id)
);
