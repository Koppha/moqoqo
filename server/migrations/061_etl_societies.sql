-- Mekhatlo connected to ETL's societies system (ETL_SOCIETIES_URL). ETL holds the societies, their members, balances,
-- money in and payouts; each ETL society has a local row here, linked by its society number, so what ETL's system
-- doesn't have (chats, loans, applications, the kind and monthly amount) still attaches to it. Additive only.

-- ETL's society numbers are longer than our 4-digit codes (e.g. 21734).
ALTER TABLE societies DROP CONSTRAINT IF EXISTS societies_code_check;
ALTER TABLE societies ADD CONSTRAINT societies_code_check CHECK (code ~ '^[0-9]{3,8}$');

ALTER TABLE societies
  ADD COLUMN etl_number text UNIQUE,
  ADD COLUMN etl_society_id text,
  ADD COLUMN etl_merchant_code text,
  ADD COLUMN etl_balance_cents bigint,
  ADD COLUMN etl_member_count integer,
  ADD COLUMN etl_synced_at timestamptz;

-- Payments into ETL societies made from the super app, to show the result once ETL reports it.
CREATE TABLE etl_society_payments (
  reference    text PRIMARY KEY,
  society_id   text NOT NULL REFERENCES societies (id) ON DELETE CASCADE,
  user_id      text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  status       text NOT NULL DEFAULT 'sent' CHECK (status IN ('sent', 'paid', 'failed')),
  message      text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX etl_society_payments_user_idx ON etl_society_payments (user_id, created_at DESC);
