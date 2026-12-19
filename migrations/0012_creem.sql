-- Preserve existing orders and their redemption IDs while widening the provider CHECK.
BEGIN IMMEDIATE;
ALTER TABLE coupon_redemptions RENAME TO old_redemptions;
ALTER TABLE pro_orders RENAME TO old_orders;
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
  provider TEXT NOT NULL CHECK(provider IN ('coupon','stripe','manual','creem')),
  provider_session_id TEXT UNIQUE,
  subscription_id TEXT UNIQUE,
  discount_id TEXT UNIQUE,
  checkout_url TEXT,
  reserved_until INTEGER,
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


INSERT INTO pro_orders (id,tenant_id,plan,duration_days,currency,base_amount,discount_percent,final_amount,coupon_id,coupon_code,provider,provider_session_id,status,paid_at,entitlement_expires_at,created_at,updated_at)
SELECT id,tenant_id,plan,duration_days,currency,base_amount,discount_percent,final_amount,coupon_id,coupon_code,provider,provider_session_id,status,paid_at,entitlement_expires_at,created_at,updated_at FROM old_orders;
INSERT INTO coupon_redemptions SELECT * FROM old_redemptions;
DROP TABLE old_redemptions;
DROP TABLE old_orders;
CREATE INDEX IF NOT EXISTS pro_orders_by_tenant ON pro_orders(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS pro_orders_by_status ON pro_orders(status, created_at DESC);
CREATE INDEX IF NOT EXISTS coupon_redemptions_by_coupon ON coupon_redemptions(coupon_id);

CREATE UNIQUE INDEX pending_creem ON pro_orders(tenant_id) WHERE provider='creem' AND status='pending';

-- Store one paid period per transaction. A refund can arrive before its payment.
CREATE TABLE creem_payments (
  id TEXT PRIMARY KEY,
  order_id TEXT REFERENCES pro_orders(id) ON DELETE CASCADE,
  expires_at INTEGER,
  refunded INTEGER NOT NULL DEFAULT 0 CHECK(refunded IN (0,1))
);
CREATE INDEX creem_by_order ON creem_payments(order_id);

CREATE TRIGGER reserve_coupon BEFORE INSERT ON pro_orders WHEN NEW.coupon_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT,'coupon unavailable') WHERE NOT EXISTS (
    SELECT 1 FROM promo_coupons c WHERE c.id=NEW.coupon_id AND c.active=1
    AND (c.expires_at IS NULL OR c.expires_at>NEW.created_at)
    AND c.discount_percent=NEW.discount_percent AND c.currency IN ('ALL',NEW.currency)
    AND (c.max_redemptions IS NULL OR c.redeemed_count + (
      SELECT COUNT(*) FROM pro_orders WHERE coupon_id=c.id AND status='pending'
    ) < c.max_redemptions)
  ) OR EXISTS (
    SELECT 1 FROM pro_orders WHERE coupon_id=NEW.coupon_id AND tenant_id=NEW.tenant_id AND status='pending'
  ) OR EXISTS (
    SELECT 1 FROM coupon_redemptions WHERE coupon_id=NEW.coupon_id AND tenant_id=NEW.tenant_id
  );
END;

CREATE TRIGGER redeem_coupon AFTER UPDATE OF status ON pro_orders
WHEN OLD.status IN ('pending','expired') AND NEW.status='paid' AND NEW.coupon_id IS NOT NULL
BEGIN
  INSERT INTO coupon_redemptions(coupon_id,tenant_id,order_id,created_at)
  VALUES(NEW.coupon_id,NEW.tenant_id,NEW.id,NEW.updated_at);
  UPDATE promo_coupons SET redeemed_count=redeemed_count+1,updated_at=NEW.updated_at WHERE id=NEW.coupon_id;
END;
COMMIT;
