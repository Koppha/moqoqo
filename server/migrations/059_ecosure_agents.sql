-- Two EcoSure agents (AI governance models claim_check and lapse_prevention). Additive only.

-- The automatic check of a funeral claim: what Claude read from the documents, and the findings for staff.
-- One row per claim (a re-run replaces it). shadow: run in shadow mode, not shown to staff.
CREATE TABLE ecosure_claim_checks (
  claim_id     text PRIMARY KEY REFERENCES ecosure_claims (id) ON DELETE CASCADE,
  status       text NOT NULL CHECK (status IN ('running', 'done', 'failed')),
  shadow       boolean NOT NULL DEFAULT false,
  outcome      text CHECK (outcome IN ('clear', 'review', 'concern')),
  findings     jsonb NOT NULL DEFAULT '[]',
  documents    jsonb NOT NULL DEFAULT '[]',
  -- Certificate numbers read from the documents, to spot the same certificate on another claim.
  certificate_numbers text[] NOT NULL DEFAULT '{}',
  error        text,
  checked_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ecosure_claim_checks_cert_idx ON ecosure_claim_checks USING gin (certificate_numbers);

-- Reminders sent so cover doesn't lapse: one per policy, stage and due date (paid_until), so each is sent once.
CREATE TABLE ecosure_lapse_nudges (
  policy_id    text NOT NULL REFERENCES ecosure_policies (id) ON DELETE CASCADE,
  stage        text NOT NULL CHECK (stage IN ('due_soon', 'grace', 'last_call', 'lapsed')),
  paid_until   date NOT NULL,
  sent_to      text REFERENCES users (id),
  shadow       boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (policy_id, stage, paid_until)
);
