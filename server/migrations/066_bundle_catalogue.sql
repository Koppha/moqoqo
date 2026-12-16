-- Bundle catalogue (portal): menus and sub-menus like the USSD menu, with bundles at the ends. Each bundle is
-- identified by its pricePlanCode, which is sent to EcoCash/Econet when it is bought through the Bundles service.
-- Additive only. The seeded price plan codes are PLACEHOLDERS (TBC-…) until ETL gives the real ones; staff replace
-- them in the portal (Bundles).

CREATE TABLE bundle_nodes (
  id               text PRIMARY KEY,
  parent_id        text REFERENCES bundle_nodes (id),
  kind             text NOT NULL CHECK (kind IN ('menu', 'bundle')),
  name             jsonb NOT NULL,              -- { en, st }
  description      jsonb,                       -- bundles: e.g. validity
  sort             integer NOT NULL DEFAULT 0,
  enabled          boolean NOT NULL DEFAULT true,
  price_plan_code  text,
  price_cents      bigint,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'bundle') = (price_plan_code IS NOT NULL AND price_cents IS NOT NULL AND price_cents > 0))
);
CREATE INDEX bundle_nodes_parent ON bundle_nodes (parent_id, sort);
CREATE UNIQUE INDEX bundle_nodes_price_plan ON bundle_nodes (price_plan_code) WHERE price_plan_code IS NOT NULL;

INSERT INTO bundle_nodes (id, parent_id, kind, name, sort) VALUES
  ('bm-remoja',    NULL, 'menu', '{"en":"Re Moja Summer","st":"Re Moja Summer"}', 10),
  ('bm-data',      NULL, 'menu', '{"en":"Data","st":"Data"}', 20),
  ('bm-calling',   NULL, 'menu', '{"en":"Calling","st":"Mehala"}', 30),
  ('bm-sms',       NULL, 'menu', '{"en":"SMS","st":"SMS"}', 40),
  ('bm-unlimited', NULL, 'menu', '{"en":"Unlimited Data","st":"Data e sa feleng"}', 50),
  ('bm-social',    NULL, 'menu', '{"en":"Social Media","st":"Litsi tsa sechaba"}', 60),
  ('bm-data-daily',   'bm-data', 'menu', '{"en":"Daily","st":"Letsatsi"}', 10),
  ('bm-data-weekly',  'bm-data', 'menu', '{"en":"Weekly","st":"Beke"}', 20),
  ('bm-data-monthly', 'bm-data', 'menu', '{"en":"Monthly","st":"Khoeli"}', 30),
  ('bm-data-daily-day',   'bm-data-daily', 'menu', '{"en":"Day Bundles","st":"Li-bundle tsa motšehare"}', 10),
  ('bm-data-daily-night', 'bm-data-daily', 'menu', '{"en":"Night Bundles","st":"Li-bundle tsa bosiu"}', 20),
  ('bm-data-daily-3day',  'bm-data-daily', 'menu', '{"en":"3-Day Bundles","st":"Li-bundle tsa matsatsi a 3"}', 30);

INSERT INTO bundle_nodes (id, parent_id, kind, name, description, sort, price_plan_code, price_cents) VALUES
  ('bb-remoja-260mb',  'bm-remoja', 'bundle', '{"en":"260MB Day Promo","st":"260MB Promo ea letsatsi"}', '{"en":"Valid 1 day","st":"E sebetsa letsatsi le le leng"}', 10, 'TBC-REMOJA-260MB-1D', 1000),
  ('bb-remoja-2600mb', 'bm-remoja', 'bundle', '{"en":"2.6GB 10 Days Promo","st":"2.6GB Promo ea matsatsi a 10"}', '{"en":"Valid 10 days","st":"E sebetsa matsatsi a 10"}', 20, 'TBC-REMOJA-2600MB-10D', 6000),
  ('bb-remoja-60c-1d', 'bm-remoja', 'bundle', '{"en":"60 Calls Day Promo","st":"Mehala e 60 Promo ea letsatsi"}', '{"en":"Valid 1 day","st":"E sebetsa letsatsi le le leng"}', 30, 'TBC-REMOJA-60CALLS-1D', 1000),
  ('bb-remoja-60c-10d','bm-remoja', 'bundle', '{"en":"60 Calls 10 Days Promo","st":"Mehala e 60 Promo ea matsatsi a 10"}', '{"en":"Valid 10 days","st":"E sebetsa matsatsi a 10"}', 40, 'TBC-REMOJA-60CALLS-10D', 6000),
  ('bb-day-20mb',  'bm-data-daily-day', 'bundle', '{"en":"20MB","st":"20MB"}', '{"en":"Day bundle","st":"Bundle ea motšehare"}', 10, 'TBC-DATA-DAY-20MB', 200),
  ('bb-day-80mb',  'bm-data-daily-day', 'bundle', '{"en":"80MB","st":"80MB"}', '{"en":"Day bundle","st":"Bundle ea motšehare"}', 20, 'TBC-DATA-DAY-80MB', 500),
  ('bb-day-200mb', 'bm-data-daily-day', 'bundle', '{"en":"200MB","st":"200MB"}', '{"en":"Day bundle","st":"Bundle ea motšehare"}', 30, 'TBC-DATA-DAY-200MB', 800),
  ('bb-day-1gb',   'bm-data-daily-day', 'bundle', '{"en":"1GB","st":"1GB"}', '{"en":"Day bundle","st":"Bundle ea motšehare"}', 40, 'TBC-DATA-DAY-1GB', 2000),
  ('bb-day-3gb',   'bm-data-daily-day', 'bundle', '{"en":"3GB","st":"3GB"}', '{"en":"Day bundle","st":"Bundle ea motšehare"}', 50, 'TBC-DATA-DAY-3GB', 6000);
