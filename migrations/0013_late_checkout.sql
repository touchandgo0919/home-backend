-- A paid receipt outranks a local cancellation. A replacement checkout may
-- already own the last slot. Never deny paid access or spend that slot twice.
BEGIN IMMEDIATE;
DROP TRIGGER redeem_coupon;
CREATE TRIGGER redeem_coupon AFTER UPDATE OF status ON pro_orders
WHEN OLD.status IN ('pending','expired','canceled') AND NEW.status='paid' AND NEW.coupon_id IS NOT NULL
BEGIN
  INSERT INTO coupon_redemptions(coupon_id,tenant_id,order_id,created_at)
  SELECT NEW.coupon_id,NEW.tenant_id,NEW.id,NEW.updated_at
  WHERE OLD.status='pending' OR (
    NOT EXISTS (SELECT 1 FROM coupon_redemptions WHERE coupon_id=NEW.coupon_id AND tenant_id=NEW.tenant_id)
    AND NOT EXISTS (SELECT 1 FROM pro_orders WHERE coupon_id=NEW.coupon_id AND tenant_id=NEW.tenant_id AND status='pending')
    AND EXISTS (SELECT 1 FROM promo_coupons c WHERE c.id=NEW.coupon_id AND (
      c.max_redemptions IS NULL OR c.redeemed_count + (SELECT COUNT(*) FROM pro_orders
        WHERE coupon_id=c.id AND status='pending') < c.max_redemptions))
  );
  UPDATE promo_coupons SET redeemed_count=redeemed_count+1,updated_at=NEW.updated_at
    WHERE id=NEW.coupon_id AND changes()=1;
END;
COMMIT;
