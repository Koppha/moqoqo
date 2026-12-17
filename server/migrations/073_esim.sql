-- Travel eSIM: destinations and plans (managed in the portal), and the eSIMs people bought.
-- Plans come from an eSIM supplier through an adapter; until the supplier and its API are confirmed the plans below
-- are PLACEHOLDERS (supplier codes TBC-…). South Africa, USA, UK, UAE and China start at M79.20 like travel.etl.co.ls.

CREATE TABLE esim_destinations (
  id            text PRIMARY KEY,
  name          text NOT NULL,
  country_code  text,
  type          text NOT NULL CHECK (type IN ('local', 'regional', 'global')),
  region        text,
  image         text,
  popular       boolean NOT NULL DEFAULT false,
  enabled       boolean NOT NULL DEFAULT true,
  sort          integer NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE esim_plans (
  id             text PRIMARY KEY,
  destination_id text NOT NULL REFERENCES esim_destinations(id) ON DELETE CASCADE,
  name           text NOT NULL,
  data_mb        integer CHECK (data_mb IS NULL OR data_mb > 0),
  validity_days  integer NOT NULL CHECK (validity_days > 0),
  cost_cents     bigint NOT NULL CHECK (cost_cents > 0),
  supplier_code  text NOT NULL,
  enabled        boolean NOT NULL DEFAULT true,
  sort           integer NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX esim_plans_destination ON esim_plans (destination_id);

CREATE TABLE esim_orders (
  id                     text PRIMARY KEY,
  reference              text NOT NULL UNIQUE,
  user_id                text NOT NULL REFERENCES users(id),
  client_id              text NOT NULL,
  destination_id         text NOT NULL,
  plan_id                text NOT NULL,
  destination_name       text NOT NULL,
  country_code           text,
  plan_name              text NOT NULL,
  data_mb                integer,
  validity_days          integer NOT NULL,
  amount_cents           bigint NOT NULL,
  iccid                  text NOT NULL,
  lpa                    text NOT NULL,
  smdp_address           text NOT NULL,
  activation_code        text NOT NULL,
  top_up_of              text REFERENCES esim_orders(id),
  status                 text NOT NULL DEFAULT 'paid' CHECK (status IN ('paid', 'refunded')),
  transaction_id         text,
  refund_transaction_id  text,
  refunded_by            text,
  refund_reason          text,
  refunded_at            timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, client_id)
);
CREATE INDEX esim_orders_user ON esim_orders (user_id, created_at DESC);

INSERT INTO esim_destinations (id, name, country_code, type, region, popular, sort) VALUES
  ('esd-za', 'South Africa', 'ZA', 'local', 'Africa', true, 1),
  ('esd-us', 'United States', 'US', 'local', 'Americas', true, 2),
  ('esd-gb', 'United Kingdom', 'GB', 'local', 'Europe', true, 3),
  ('esd-ae', 'United Arab Emirates', 'AE', 'local', 'Middle East', true, 4),
  ('esd-cn', 'China', 'CN', 'local', 'Asia', true, 5),
  ('esd-bw', 'Botswana', 'BW', 'local', 'Africa', false, 10),
  ('esd-na', 'Namibia', 'NA', 'local', 'Africa', false, 11),
  ('esd-zw', 'Zimbabwe', 'ZW', 'local', 'Africa', false, 12),
  ('esd-mz', 'Mozambique', 'MZ', 'local', 'Africa', false, 13),
  ('esd-sz', 'Eswatini', 'SZ', 'local', 'Africa', false, 14),
  ('esd-ke', 'Kenya', 'KE', 'local', 'Africa', false, 15),
  ('esd-tz', 'Tanzania', 'TZ', 'local', 'Africa', false, 16),
  ('esd-africa', 'Africa', NULL, 'regional', 'Africa', false, 50),
  ('esd-europe', 'Europe', NULL, 'regional', 'Europe', false, 51),
  ('esd-global', 'Global', NULL, 'global', NULL, false, 90);

-- Four tiers per destination; the base is the 1 GB price (placeholder prices until the supplier's price list).
INSERT INTO esim_plans (id, destination_id, name, data_mb, validity_days, cost_cents, supplier_code, sort)
SELECT 'esp-' || substr(d.id, 5) || '-' || t.slug, d.id, t.name, t.mb, t.days, round(d.base * t.mult)::bigint,
       'TBC-' || upper(substr(d.id, 5)) || '-' || upper(t.slug), t.sort
FROM (VALUES
  ('esd-za', 7920), ('esd-us', 7920), ('esd-gb', 7920), ('esd-ae', 7920), ('esd-cn', 7920),
  ('esd-bw', 9500), ('esd-na', 9500), ('esd-zw', 11000), ('esd-mz', 11000), ('esd-sz', 8500),
  ('esd-ke', 9900), ('esd-tz', 9900), ('esd-africa', 14900), ('esd-europe', 11900), ('esd-global', 19900)
) AS d (id, base)
CROSS JOIN (VALUES
  ('1gb', '1 GB · 7 days', 1024, 7, 1.0, 1),
  ('3gb', '3 GB · 15 days', 3072, 15, 2.4, 2),
  ('5gb', '5 GB · 30 days', 5120, 30, 3.6, 3),
  ('10gb', '10 GB · 30 days', 10240, 30, 6.2, 4)
) AS t (slug, name, mb, days, mult, sort);
