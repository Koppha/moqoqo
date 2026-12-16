-- Stop orders for more than bills and people: airtime and bundles for a number, and paying a merchant; and daily.
-- Additive only. Which kinds, frequencies and limits are offered: app_settings 'stop_orders' (portal).

ALTER TABLE stop_orders DROP CONSTRAINT IF EXISTS stop_orders_kind_check;
ALTER TABLE stop_orders ADD CONSTRAINT stop_orders_kind_check CHECK (kind IN ('bill', 'send', 'airtime', 'bundle', 'merchant'));
ALTER TABLE stop_orders DROP CONSTRAINT IF EXISTS stop_orders_frequency_check;
ALTER TABLE stop_orders ADD CONSTRAINT stop_orders_frequency_check CHECK (frequency IN ('daily', 'weekly', 'monthly'));

-- airtime / bundle: the Econet number to top up (8 digits).
ALTER TABLE stop_orders ADD COLUMN IF NOT EXISTS phone text;
-- bundle: the bundle's pricePlanCode in the bundle catalogue (bundle_nodes).
ALTER TABLE stop_orders ADD COLUMN IF NOT EXISTS price_plan_code text;
-- merchant: who is paid.
ALTER TABLE stop_orders ADD COLUMN IF NOT EXISTS merchant_id text REFERENCES users (id);

-- Low funds: the payment date the person was last warned about (once per date), when the wallet won't cover it.
ALTER TABLE stop_orders ADD COLUMN IF NOT EXISTS low_funds_warned_for date;
