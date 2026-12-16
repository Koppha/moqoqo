-- Micro loans from a lending partner (bank or MFI). Additive only.

-- New ledger kinds: 'loan' (the partner pays the loan into the wallet: from outside) and 'loan_repay' (the borrower
-- repays: money leaves to the partner).
ALTER TABLE transactions DROP CONSTRAINT IF EXISTS transactions_kind_check;
ALTER TABLE transactions ADD CONSTRAINT transactions_kind_check
  CHECK (kind IN ('send', 'mpho', 'request', 'bill', 'merchant', 'tap', 'qr', 'cashin', 'cashout', 'float', 'register',
                  'ecosure', 'claim', 'topup', 'withdraw', 'fee', 'service', 'atm', 'atm_refund', 'loan', 'loan_repay'));

CREATE SEQUENCE micro_loan_seq;

CREATE TABLE micro_loans (
  id               text PRIMARY KEY,
  reference        text NOT NULL UNIQUE DEFAULT ('LN-' || lpad(nextval('micro_loan_seq')::text, 6, '0')),
  user_id          text NOT NULL REFERENCES users (id),
  client_id        text NOT NULL,
  partner_name     text NOT NULL,
  partner_ref      text,
  product_code     text NOT NULL,
  product_name     jsonb NOT NULL,
  amount_cents     bigint NOT NULL CHECK (amount_cents > 0),
  fee_cents        bigint NOT NULL CHECK (fee_cents >= 0),
  repaid_cents     bigint NOT NULL DEFAULT 0 CHECK (repaid_cents >= 0),
  status           text NOT NULL CHECK (status IN ('declined', 'active', 'repaid')),
  due_date         date NOT NULL,
  decline_reason   text,
  consent_at       timestamptz NOT NULL,
  disbursed_tx     text REFERENCES transactions (id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  repaid_at        timestamptz,
  UNIQUE (user_id, client_id)
);
CREATE INDEX micro_loans_user_idx ON micro_loans (user_id, created_at DESC);
CREATE INDEX micro_loans_open_idx ON micro_loans (due_date) WHERE status = 'active';

CREATE TABLE micro_loan_repayments (
  id              text PRIMARY KEY,
  loan_id         text NOT NULL REFERENCES micro_loans (id) ON DELETE CASCADE,
  amount_cents    bigint NOT NULL CHECK (amount_cents > 0),
  auto            boolean NOT NULL DEFAULT false,
  transaction_id  text REFERENCES transactions (id),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX micro_loan_repayments_loan_idx ON micro_loan_repayments (loan_id, created_at);

-- Reminders sent, once per loan, kind and day.
CREATE TABLE micro_loan_reminders (
  loan_id   text NOT NULL REFERENCES micro_loans (id) ON DELETE CASCADE,
  kind      text NOT NULL CHECK (kind IN ('due_soon', 'due_today', 'overdue')),
  day       date NOT NULL,
  PRIMARY KEY (loan_id, kind, day)
);
