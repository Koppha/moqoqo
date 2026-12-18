-- Marketplace delivery: where the buyer wants it, and delivery priced by distance. Additive only.

-- Products: 'fixed' keeps today's flat delivery fee (default, so existing listings don't change); 'distance' charges
-- base + per km from the shop's pin to the buyer's drop-off, up to max km.
ALTER TABLE market_products ADD COLUMN IF NOT EXISTS delivery_pricing text NOT NULL DEFAULT 'fixed' CHECK (delivery_pricing IN ('fixed', 'distance'));
ALTER TABLE market_products ADD COLUMN IF NOT EXISTS delivery_base_cents bigint NOT NULL DEFAULT 0 CHECK (delivery_base_cents >= 0);
ALTER TABLE market_products ADD COLUMN IF NOT EXISTS delivery_per_km_cents bigint NOT NULL DEFAULT 0 CHECK (delivery_per_km_cents >= 0);
ALTER TABLE market_products ADD COLUMN IF NOT EXISTS delivery_max_km numeric(6, 1);
ALTER TABLE market_products ADD COLUMN IF NOT EXISTS shop_lat double precision;
ALTER TABLE market_products ADD COLUMN IF NOT EXISTS shop_lng double precision;

-- Orders: the drop-off pin (and its name) so the seller knows where to go; the straight-line distance the fee used.
ALTER TABLE market_orders ADD COLUMN IF NOT EXISTS drop_lat double precision;
ALTER TABLE market_orders ADD COLUMN IF NOT EXISTS drop_lng double precision;
ALTER TABLE market_orders ADD COLUMN IF NOT EXISTS drop_name text;
ALTER TABLE market_orders ADD COLUMN IF NOT EXISTS distance_km numeric(6, 1);
