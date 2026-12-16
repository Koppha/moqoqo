-- EcoCash Open API (the live EcoCash wallet). Additive only.

-- Every call to EcoCash, without secrets (PINs, API key and checksum are masked before they get here). Kept 90 days.
CREATE TABLE ecocash_calls (
  id           bigserial PRIMARY KEY,
  at           timestamptz NOT NULL DEFAULT now(),
  op           text NOT NULL,
  request_id   text,
  request      jsonb NOT NULL,
  http_status  integer,
  response     jsonb,
  ms           integer
);
CREATE INDEX ecocash_calls_at_idx ON ecocash_calls (at);
CREATE INDEX ecocash_calls_request_idx ON ecocash_calls (request_id);

-- Payments sent to EcoCash: what was asked, and what EcoCash answered. A payment still being processed is finished
-- later (callback or status check), and only then recorded in transactions.
CREATE TABLE ecocash_payments (
  request_id      text PRIMARY KEY,
  op              text NOT NULL,
  kind            text NOT NULL,
  from_user_id    text REFERENCES users (id),
  to_user_id      text REFERENCES users (id),
  amount_cents    bigint NOT NULL CHECK (amount_cents >= 0),
  label           text,
  note            text,
  message_id      text,
  batch_id        text,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'success', 'failed')),
  txn_id          text,
  message         text,
  transaction_id  text REFERENCES transactions (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ecocash_payments_pending_idx ON ecocash_payments (created_at) WHERE status = 'pending';
