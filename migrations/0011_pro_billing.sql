CREATE TABLE IF NOT EXISTS promo_coupons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  discount_percent INTEGER NOT NULL CHECK(discount_percent BETWEEN 5 AND 100 AND discount_percent % 5 = 0),
  currency TEXT NOT NULL DEFAULT 'ALL' CHECK(currency IN ('ALL','USD','CNY')),
  max_redemptions INTEGER CHECK(max_redemptions IS NULL OR max_redemptions >= 1),
  redeemed_count INTEGER NOT NULL DEFAULT 0 CHECK(redeemed_count >= 0 AND (max_redemptions IS NULL OR redeemed_count <= max_redemptions)),
  expires_at INTEGER,
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pro_orders (
  id TEXT PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  plan TEXT NOT NULL DEFAULT 'pro_annual',
  duration_days INTEGER NOT NULL DEFAULT 365 CHECK(duration_days >= 1),
  currency TEXT NOT NULL CHECK(currency IN ('USD','CNY')),
  base_amount INTEGER NOT NULL CHECK(base_amount >= 0),
  discount_percent INTEGER NOT NULL DEFAULT 0 CHECK(discount_percent = 0 OR (discount_percent BETWEEN 5 AND 100 AND discount_percent % 5 = 0)),
  final_amount INTEGER NOT NULL CHECK(final_amount >= 0),
  coupon_id INTEGER REFERENCES promo_coupons(id) ON DELETE SET NULL,
  coupon_code TEXT,
  provider TEXT NOT NULL CHECK(provider IN ('coupon','stripe','manual')),
  provider_session_id TEXT UNIQUE,
  status TEXT NOT NULL CHECK(status IN ('pending','paid','refunded','canceled','expired')),
  paid_at INTEGER,
  entitlement_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS coupon_redemptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  coupon_id INTEGER NOT NULL REFERENCES promo_coupons(id) ON DELETE CASCADE,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL UNIQUE REFERENCES pro_orders(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  UNIQUE(coupon_id, tenant_id)
);

CREATE INDEX IF NOT EXISTS pro_orders_by_tenant ON pro_orders(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS pro_orders_by_status ON pro_orders(status, created_at DESC);
CREATE INDEX IF NOT EXISTS coupon_redemptions_by_coupon ON coupon_redemptions(coupon_id);
