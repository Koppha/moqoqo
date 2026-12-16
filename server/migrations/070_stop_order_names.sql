-- Stop orders: a name the person gives it ("Rent"), and low funds warnings at more than one point before the date
-- (by default a week before and a day before). Additive only.

ALTER TABLE stop_orders ADD COLUMN IF NOT EXISTS name text;
-- When the person wants low funds warnings, in days before the date (e.g. [7, 1]); NULL = the portal's default.
ALTER TABLE stop_orders ADD COLUMN IF NOT EXISTS warn_days jsonb;
-- Warnings already sent, as "<payment date>:<days before>", so each goes once.
ALTER TABLE stop_orders ADD COLUMN IF NOT EXISTS low_funds_warned jsonb NOT NULL DEFAULT '[]'::jsonb;
