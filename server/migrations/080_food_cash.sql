-- Food delivery: cash on delivery. The courier collects the total at the door; nothing is held at order.
-- The courier's debit (food + service fee) shares Rides' cash balance (ride_drivers.commission_owed_cents).
ALTER TABLE food_orders ADD COLUMN IF NOT EXISTS pay_method text NOT NULL DEFAULT 'ecocash';
ALTER TABLE food_orders DROP CONSTRAINT IF EXISTS food_orders_pay_method_check;
ALTER TABLE food_orders ADD CONSTRAINT food_orders_pay_method_check CHECK (pay_method IN ('ecocash', 'cash'));
-- After a cash delivery: 'paid' (taken from the courier's wallet) or 'owed' (added to the courier's cash balance).
ALTER TABLE food_orders ADD COLUMN IF NOT EXISTS cash_debit text;
CREATE INDEX IF NOT EXISTS food_orders_cash_customer ON food_orders (customer_id, created_at) WHERE pay_method = 'cash';
