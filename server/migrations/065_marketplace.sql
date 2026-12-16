-- Marketplace: registered merchants sell goods, vouchers and services; escrow or direct payment. Additive only.

-- New ledger kinds: 'market' (the buyer pays: to the seller, or held outside the wallets in escrow), 'market_payout'
-- (held money released to the seller), 'market_refund' (back to the buyer), 'market_fee' (ETL's commission on a
-- direct payment, from the seller).
ALTER TABLE transactions DROP CONSTRAINT IF EXISTS transactions_kind_check;
ALTER TABLE transactions ADD CONSTRAINT transactions_kind_check
  CHECK (kind IN ('send', 'mpho', 'request', 'bill', 'merchant', 'tap', 'qr', 'cashin', 'cashout', 'float', 'register',
                  'ecosure', 'claim', 'topup', 'withdraw', 'fee', 'service', 'atm', 'atm_refund', 'loan', 'loan_repay', 'loyalty',
                  'market', 'market_payout', 'market_refund', 'market_fee'));

ALTER TABLE assets DROP CONSTRAINT IF EXISTS assets_kind_check;
ALTER TABLE assets ADD CONSTRAINT assets_kind_check CHECK (kind IN ('logo', 'app_icon', 'service_icon', 'banner', 'profile_photo', 'product_photo'));

CREATE TABLE market_products (
  id              text PRIMARY KEY,
  seller_id       text NOT NULL REFERENCES users (id),
  category_id     text NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('physical', 'digital', 'service')),
  title           text NOT NULL,
  description     text NOT NULL DEFAULT '',
  price_cents     bigint NOT NULL CHECK (price_cents > 0),
  stock           integer CHECK (stock IS NULL OR stock >= 0),
  pickup          boolean NOT NULL DEFAULT true,
  delivery        boolean NOT NULL DEFAULT false,
  delivery_fee_cents bigint NOT NULL DEFAULT 0 CHECK (delivery_fee_cents >= 0),
  pickup_address  text,
  photo_id        text,
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'hidden', 'removed')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX market_products_browse ON market_products (status, category_id, created_at DESC);
CREATE INDEX market_products_seller ON market_products (seller_id);

-- Voucher codes (sealed); order_id is set when sold.
CREATE TABLE market_voucher_codes (
  id          text PRIMARY KEY,
  product_id  text NOT NULL REFERENCES market_products (id),
  code        text NOT NULL,
  order_id    text,
  -- Codes are sold in the order they were loaded.
  seq         bigserial,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX market_voucher_codes_free ON market_voucher_codes (product_id) WHERE order_id IS NULL;

CREATE SEQUENCE market_order_seq;

CREATE TABLE market_orders (
  id                 text PRIMARY KEY,
  reference          text NOT NULL UNIQUE,
  client_id          text NOT NULL,
  buyer_id           text NOT NULL REFERENCES users (id),
  seller_id          text NOT NULL REFERENCES users (id),
  product_id         text NOT NULL REFERENCES market_products (id),
  product_title      text NOT NULL,
  product_kind       text NOT NULL,
  quantity           integer NOT NULL CHECK (quantity > 0),
  unit_price_cents   bigint NOT NULL,
  delivery_fee_cents bigint NOT NULL DEFAULT 0,
  total_cents        bigint NOT NULL CHECK (total_cents > 0),
  commission_cents   bigint NOT NULL DEFAULT 0,
  fulfilment         text NOT NULL CHECK (fulfilment IN ('pickup', 'delivery', 'instant')),
  address            text,
  note               text,
  escrow             boolean NOT NULL,
  status             text NOT NULL CHECK (status IN ('paid', 'ready', 'sent', 'completed', 'cancelled', 'disputed')),
  pickup_code        text,
  code_attempts      integer NOT NULL DEFAULT 0,
  release_at         timestamptz,
  dispute_reason     text,
  resolution         text,
  paid_tx            text REFERENCES transactions (id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  completed_at       timestamptz,
  UNIQUE (buyer_id, client_id)
);
CREATE INDEX market_orders_buyer ON market_orders (buyer_id, created_at DESC);
CREATE INDEX market_orders_seller ON market_orders (seller_id, created_at DESC);
CREATE INDEX market_orders_release ON market_orders (release_at) WHERE status = 'sent' AND escrow;
