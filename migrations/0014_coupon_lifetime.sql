-- Redemption deadline and duration of the granted access are independent.
ALTER TABLE promo_coupons ADD COLUMN lifetime INTEGER NOT NULL DEFAULT 0
  CHECK (lifetime IN (0, 1) AND (lifetime = 0 OR discount_percent = 100));
