-- Float Optimizer: forecasts each agent's e-float from their own history, warns before it runs out (or sits idle),
-- sends a morning target, and suggests moving float between an owner's linked agents. Additive only.

-- The latest forecast per agent (refreshed by the sweep; the portal lists and filters these).
CREATE TABLE float_forecasts (
  user_id          text PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  computed_at      timestamptz NOT NULL DEFAULT now(),
  balance_cents    bigint NOT NULL,
  target_cents     bigint NOT NULL,
  idle_cents       bigint NOT NULL DEFAULT 0,
  topup_cents      bigint NOT NULL DEFAULT 0,
  hours_to_min     integer,
  hours_to_empty   integer,
  risk             text NOT NULL CHECK (risk IN ('critical', 'at_risk', 'idle', 'healthy', 'no_history')),
  forecast         jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX float_forecasts_risk ON float_forecasts (risk);

-- Alerts: at most one per agent, kind and Lesotho day.
CREATE TABLE float_alerts (
  id               text PRIMARY KEY,
  user_id          text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind             text NOT NULL CHECK (kind IN ('shortfall', 'idle', 'target')),
  severity         text NOT NULL CHECK (severity IN ('high', 'medium', 'low', 'info')),
  day              date NOT NULL,
  title            text NOT NULL,
  body             text NOT NULL,
  amount_cents     bigint NOT NULL DEFAULT 0,
  shadow           boolean NOT NULL DEFAULT false,
  -- What it went out on: [] when shadow or the agent's alerts are off.
  channels         jsonb NOT NULL DEFAULT '[]'::jsonb,
  decision_id      text,
  acknowledged_at  timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, kind, day)
);
CREATE INDEX float_alerts_user ON float_alerts (user_id, created_at DESC);
CREATE INDEX float_alerts_day ON float_alerts (day, kind);

-- Per-agent overrides set in the portal.
CREATE TABLE float_agent_settings (
  user_id          text PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  min_float_cents  bigint CHECK (min_float_cents IS NULL OR min_float_cents >= 0),
  alerts_enabled   boolean NOT NULL DEFAULT true,
  updated_by       text,
  updated_at       timestamptz NOT NULL DEFAULT now()
);
