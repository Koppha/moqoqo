-- USSD → EcoCash App migration: customer personas, an explainable app-propensity score, nudges (offer, reminder,
-- alternative) on the best channel, rewards for completing the transaction in the app, and campaign budgets.
-- Additive only.

-- Where a payment was made. Everything this server records happens in the apps (or the portal / partner API);
-- USSD transactions happen in EcoCash's own USSD platform and arrive as ussd_events below.
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT 'app' CHECK (channel IN ('app', 'ussd', 'portal', 'api'));

-- USSD sessions and transactions reported by EcoCash's USSD platform (POST /v1/hooks/ussd-events) or added by staff.
CREATE TABLE ussd_events (
  id            text PRIMARY KEY,
  user_id       text REFERENCES users (id) ON DELETE CASCADE,
  msisdn        text NOT NULL,
  category      text NOT NULL CHECK (category IN ('send', 'bill', 'merchant', 'airtime', 'cashout', 'cashin', 'balance', 'other')),
  biller        text,
  amount_cents  bigint NOT NULL DEFAULT 0,
  at            timestamptz NOT NULL,
  source        text NOT NULL DEFAULT 'gateway' CHECK (source IN ('gateway', 'portal')),
  external_id   text UNIQUE,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ussd_events_user_idx ON ussd_events (user_id, at DESC);
CREATE INDEX ussd_events_at_idx ON ussd_events (at DESC);

-- The latest persona and propensity per customer (refreshed when a trigger fires and by the sweep).
CREATE TABLE app_personas (
  user_id       text PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  computed_at   timestamptz NOT NULL DEFAULT now(),
  score         integer NOT NULL,
  band          text NOT NULL CHECK (band IN ('high', 'medium', 'low')),
  -- Control group for measuring uplift: never nudged.
  holdout       boolean NOT NULL DEFAULT false,
  ussd_count    integer NOT NULL DEFAULT 0,
  app_count     integer NOT NULL DEFAULT 0,
  features      jsonb NOT NULL DEFAULT '{}'::jsonb,
  reasons       jsonb NOT NULL DEFAULT '[]'::jsonb
);
CREATE INDEX app_personas_band_idx ON app_personas (band);

-- Offers staff run (placeholders until ETL confirms): cashback, fee waiver or a free bundle, with a budget.
CREATE TABLE app_campaigns (
  id                  text PRIMARY KEY,
  name                text NOT NULL,
  enabled             boolean NOT NULL DEFAULT true,
  category            text NOT NULL CHECK (category IN ('any', 'send', 'bill', 'merchant', 'airtime', 'cashout', 'topup')),
  offer               text NOT NULL CHECK (offer IN ('cashback', 'fee_waiver', 'bundle', 'none')),
  cashback_cents      bigint NOT NULL DEFAULT 0,
  cashback_pct        numeric(5, 2) NOT NULL DEFAULT 0,
  cashback_max_cents  bigint NOT NULL DEFAULT 0,
  bundle_code         text,
  bundle_label        text,
  bundle_value_cents  bigint NOT NULL DEFAULT 0,
  min_amount_cents    bigint NOT NULL DEFAULT 0,
  budget_cents        bigint NOT NULL DEFAULT 0,
  spent_cents         bigint NOT NULL DEFAULT 0,
  per_customer        integer NOT NULL DEFAULT 1,
  starts_at           timestamptz NOT NULL DEFAULT now(),
  ends_at             timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

-- Every nudge: what triggered it, the action and offer, the channel, and what the customer did.
CREATE TABLE app_nudges (
  id                 text PRIMARY KEY,
  user_id            text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  campaign_id        text REFERENCES app_campaigns (id) ON DELETE SET NULL,
  trigger            text NOT NULL CHECK (trigger IN ('ussd', 'money_in', 'low_balance', 'reminder', 'manual')),
  stage              text NOT NULL CHECK (stage IN ('offer', 'reminder', 'alternative')),
  category           text NOT NULL,
  channel            text NOT NULL CHECK (channel IN ('inapp', 'push', 'sms')),
  title              text NOT NULL,
  body               text NOT NULL,
  target             text,
  code               text NOT NULL UNIQUE,
  shadow             boolean NOT NULL DEFAULT false,
  status             text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'converted', 'expired', 'replaced')),
  score              integer,
  band               text,
  decision_id        text,
  opened_at          timestamptz,
  expires_at         timestamptz NOT NULL,
  converted_at       timestamptz,
  conversion_tx_id   text,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX app_nudges_user_idx ON app_nudges (user_id, created_at DESC);
CREATE INDEX app_nudges_status_idx ON app_nudges (status, created_at DESC);

-- A reward is given once per nudge.
CREATE TABLE app_rewards (
  id             text PRIMARY KEY,
  nudge_id       text NOT NULL UNIQUE REFERENCES app_nudges (id) ON DELETE CASCADE,
  user_id        text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  campaign_id    text NOT NULL REFERENCES app_campaigns (id) ON DELETE CASCADE,
  tx_id          text NOT NULL,
  offer          text NOT NULL,
  amount_cents   bigint NOT NULL DEFAULT 0,
  status         text NOT NULL CHECK (status IN ('paid', 'pending', 'delivered', 'failed', 'no_budget', 'limit')),
  reference      text,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX app_rewards_user_idx ON app_rewards (user_id, created_at DESC);
CREATE INDEX app_rewards_tx_idx ON app_rewards (tx_id);

-- Starting campaigns: PLACEHOLDERS until ETL sets the offers and budgets.
INSERT INTO app_campaigns (id, name, category, offer, cashback_cents, cashback_pct, cashback_max_cents, bundle_code, bundle_label, bundle_value_cents, min_amount_cents, budget_cents, per_customer, starts_at) VALUES
  ('amc-bills',   'Pay bills in the app',        'bill',    'cashback', 0,   5, 1000, NULL, NULL, 0,    5000, 500000, 2, '2026-01-01T00:00:00Z'),
  ('amc-send',    'Send money in the app',       'send',    'cashback', 200, 0, 0,    NULL, NULL, 0,    5000, 200000, 3, '2026-01-01T00:00:00Z'),
  ('amc-airtime', 'Airtime and data in the app', 'airtime', 'bundle',   0,   0, 0,    'TBC-DATA-DAY-1GB', '1 GB day data', 2000, 2000, 400000, 1, '2026-01-01T00:00:00Z'),
  ('amc-any',     'Any payment in the app',      'any',     'cashback', 300, 0, 0,    NULL, NULL, 0,    3000, 200000, 1, '2026-01-01T00:00:00Z');
