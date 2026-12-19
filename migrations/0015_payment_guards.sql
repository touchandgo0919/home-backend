-- subscription_id is already UNIQUE. Prevent concurrent checkouts from
-- rebinding a previously linked order to a different subscription.
CREATE TRIGGER IF NOT EXISTS guard_creem_subscription BEFORE UPDATE OF subscription_id ON pro_orders
WHEN OLD.provider='creem' AND OLD.subscription_id IS NOT NULL AND OLD.subscription_id IS NOT NEW.subscription_id
BEGIN
  SELECT RAISE(ABORT,'payment binding conflict');
END;

CREATE TRIGGER IF NOT EXISTS guard_creem_transaction BEFORE INSERT ON creem_payments
WHEN NEW.order_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT,'payment binding conflict') WHERE EXISTS (
    SELECT 1 FROM creem_payments WHERE id=NEW.id AND order_id<>NEW.order_id
  ) OR EXISTS (
    SELECT 1 FROM creem_payments p JOIN pro_orders o ON o.id=p.order_id
    WHERE o.id=NEW.order_id AND o.plan='pro_pass' AND p.id<>NEW.id
  );
END;

-- Each refund ID counts once even if Creem retries or delivers events out of order.
CREATE TABLE IF NOT EXISTS creem_refunds (
  id TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK(amount>0)
);
CREATE INDEX IF NOT EXISTS creem_refunds_by_transaction ON creem_refunds(transaction_id);

-- Protect the read/insert gap between two browser tabs or concurrent requests.
CREATE TRIGGER IF NOT EXISTS guard_pro_checkout BEFORE INSERT ON pro_orders
WHEN NEW.provider IN ('creem','coupon','stripe') AND NEW.status='pending'
BEGIN
  SELECT RAISE(ABORT,'pro already active') WHERE EXISTS (
    SELECT 1 FROM tenant_entitlements WHERE tenant_id=NEW.tenant_id AND plan='pro'
      AND (expires_at IS NULL OR expires_at>NEW.created_at)
  ) OR EXISTS (
    SELECT 1 FROM pro_orders WHERE tenant_id=NEW.tenant_id AND status='paid'
      AND provider IN ('creem','manual','stripe') AND entitlement_expires_at>NEW.created_at
  );
  SELECT RAISE(ABORT,'pending order exists') WHERE EXISTS (
    SELECT 1 FROM pro_orders WHERE tenant_id=NEW.tenant_id AND status='pending'
  );
END;
