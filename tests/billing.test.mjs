import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { setup } from './helpers.mjs';

const admin = 'platform-test-token';

test('coupon management enforces 5-100% step-5% discounts and admin-only access', async () => {
  const { call } = setup();
  const user = (await call('auth/register', { name: 'Buyer', registration_key: '1'.repeat(64) })).body.token;

  assert.equal((await call('billing/admin/coupons', null, user)).status, 403);
  assert.equal((await call('billing/admin/coupons', { code: 'BAD0', discount_percent: 0 }, admin)).status, 400);
  assert.equal((await call('billing/admin/coupons', { code: 'BAD7', discount_percent: 7 }, admin)).status, 400);
  assert.equal((await call('billing/admin/coupons', { code: 'BAD105', discount_percent: 105 }, admin)).status, 400);

  const created = await call('billing/admin/coupons', {
    code: 'launch20',
    discount_percent: 20,
    currency: 'ALL',
    max_redemptions: 2,
    note: 'Launch promo',
  }, admin);
  assert.equal(created.status, 201);
  assert.equal(created.body.coupon.code, 'LAUNCH20');
  assert.equal(created.body.coupon.discount_percent, 20);

  const quoteUsd = await call('billing/quote', { currency: 'USD', coupon_code: 'launch20' }, user);
  assert.equal(quoteUsd.status, 200);
  assert.equal(quoteUsd.body.base_amount, 999);
  assert.equal(quoteUsd.body.final_amount, 799);
  assert.equal(quoteUsd.body.instant_unlock, false);

  const quoteCny = await call('billing/quote', { currency: 'CNY', coupon_code: 'LAUNCH20' }, user);
  assert.equal(quoteCny.status, 400);
  assert.equal((await call('billing/checkout', {currency:'CNY'}, user)).status, 400);

  // Update discount to 35% (step 5%) works; 33% rejected.
  const id = created.body.coupon.id;
  assert.equal((await call(`billing/admin/coupons/${id}`, { discount_percent: 33 }, admin, 'PUT')).status, 400);
  const updated = await call(`billing/admin/coupons/${id}`, { discount_percent: 35, active: false }, admin, 'PUT');
  assert.equal(updated.status, 200);
  assert.equal(updated.body.coupon.discount_percent, 35);
  assert.equal(updated.body.coupon.active, 0);
  assert.equal((await call('billing/quote', { currency: 'USD', coupon_code: 'LAUNCH20' }, user)).status, 400);
});

test('100% off coupon instantly unlocks Pro for 365 days and enforces single-use per account and redemption cap', async () => {
  const { call } = setup();
  const userA = (await call('auth/register', { name: 'UserA', registration_key: '2'.repeat(64) })).body.token;
  const userB = (await call('auth/register', { name: 'UserB', registration_key: '3'.repeat(64) })).body.token;

  await call('billing/admin/coupons', {
    code: 'FREE100',
    discount_percent: 100,
    max_redemptions: 1,
  }, admin);

  const quote = await call('billing/quote', { currency: 'USD', coupon_code: 'FREE100' }, userA);
  assert.equal(quote.status, 200);
  assert.equal(quote.body.final_amount, 0);
  assert.equal(quote.body.instant_unlock, true);

  assert.equal(quote.body.coupon.lifetime, false);
  const checkout = await call('billing/checkout', { currency: 'USD', coupon_code: 'FREE100', lifetime: true }, userA);
  assert.equal(checkout.body.entitlement.expires_at, checkout.body.order.paid_at + 365 * 86400000);
  assert.equal(checkout.status, 201);
  assert.equal(checkout.body.unlocked, true);
  assert.equal(checkout.body.order.status, 'paid');
  assert.equal(checkout.body.order.final_amount, 0);
  assert.equal(checkout.body.entitlement.active, true);

  // Pro features immediately unlocked.
  assert.equal((await call('pro/status', null, userA)).body.active, true);
  assert.equal((await call('backups', null, userA)).status, 200);

  // Same user or second user cannot exceed max_redemptions=1.
  assert.equal((await call('billing/checkout', { currency: 'USD', coupon_code: 'FREE100' }, userA)).status, 409);
  assert.equal((await call('billing/checkout', { currency: 'USD', coupon_code: 'FREE100' }, userB)).status, 409);
});

test('manual paid order -> admin confirm unlocks Pro idempotently and refund revokes entitlement', async () => {
  const {call,sql} = setup();
  const user = (await call('auth/register', { name: 'ManualBuyer', registration_key: '4'.repeat(64) })).body.token;
  // Previously issued manual orders remain administrable. No new ones may be created.
  assert.equal((await call('billing/checkout',{currency:'CNY'},user)).status,400);
  const orderId = 'PRO-LEGACY';
  sql.prepare(`INSERT INTO pro_orders(id,tenant_id,currency,base_amount,final_amount,provider,status,created_at,updated_at)
    VALUES(?,2,'CNY',6990,6990,'manual','pending',1,1)`).run(orderId);
  const confirmed = await call(`billing/admin/orders/${orderId}/confirm`, {}, admin, 'POST');
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.already_paid, false);
  const firstExpiry = confirmed.body.order.entitlement_expires_at;
  assert.ok(firstExpiry > Date.now() + 360 * 86400000);
  assert.equal((await call('pro/status', null, user)).body.active, true);

  // Idempotent duplicate confirmation does not double-extend.
  const confirmedAgain = await call(`billing/admin/orders/${orderId}/confirm`, {}, admin, 'POST');
  assert.equal(confirmedAgain.status, 200);
  assert.equal(confirmedAgain.body.already_paid, true);
  assert.equal((await call('pro/status', null, user)).body.expires_at, firstExpiry);

  // Refund revokes Pro.
  const refunded = await call(`billing/admin/orders/${orderId}/refund`, {}, admin, 'POST');
  assert.equal(refunded.status, 200);
  assert.equal((await call('pro/status', null, user)).body.active, false);
});

test('Stripe checkout & HMAC-verified webhook unlock Pro and verify amount/signature', async () => {
  const { call, env } = setup();
  env.STRIPE_SECRET_KEY = 'sk_test_mock';
  env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret';
  env.SITE_ORIGIN = 'https://home.zhaoyouning.com';
  env.STRIPE_FETCH = async () => new Response(JSON.stringify({ id: 'cs_test_123', url: 'https://checkout.stripe.com/pay/cs_test_123' }), { status: 200 });

  const user = (await call('auth/register', { name: 'StripeBuyer', registration_key: '5'.repeat(64) })).body.token;
  const checkout = await call('billing/checkout', { currency: 'USD' }, user);
  assert.equal(checkout.status, 201);
  assert.equal(checkout.body.checkout_url, 'https://checkout.stripe.com/pay/cs_test_123');
  const orderId = checkout.body.order.id;

  const eventPayload = JSON.stringify({
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_test_123',
        payment_status: 'paid',
        amount_total: 999,
        currency: 'usd',
        client_reference_id: orderId,
        metadata: { order_id: orderId },
      },
    },
  });
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', env.STRIPE_WEBHOOK_SECRET).update(`${ts}.${eventPayload}`).digest('hex');

  // Invalid signature rejected.
  assert.equal((await call('billing/webhooks/stripe', JSON.parse(eventPayload), null, 'POST', { 'stripe-signature': `t=${ts},v1=deadbeef` })).status, 400);

  // Valid signature unlocks Pro.
  const hook = await call('billing/webhooks/stripe', JSON.parse(eventPayload), null, 'POST', { 'stripe-signature': `t=${ts},v1=${sig}` });
  assert.equal(hook.status, 200);
  assert.equal(hook.body.unlocked, true);
  assert.equal((await call('pro/status', null, user)).body.active, true);
});

test('only explicitly lifetime full discounts grant permanent access, independent of redemption deadline', async () => {
  const { call, sql } = setup();
  const user = (await call('auth/register', { name: 'Buyer', registration_key: '7'.repeat(64) })).body.token;
  const path = 'billing/admin/coupons';
  const coupon = { code: 'LIFE100', discount_percent: 100, lifetime: true, expires_at: Date.now() + 60000 };
  assert.equal((await call(path, coupon, user)).status, 403);
  assert.equal((await call(path, { ...coupon, discount_percent: 95 }, admin)).status, 400);
  const created = await call(path, coupon, admin);
  assert.equal(created.status, 201);
  const edit = path + '/' + created.body.coupon.id;
  assert.equal((await call(edit, { discount_percent: 50 }, admin, 'PUT')).status, 400);
  const request = { coupon_code: coupon.code };
  const quote = (await call('billing/quote', request, user)).body;
  assert.equal(quote.coupon.lifetime, true);
  assert.equal(quote.duration_days, null);
  assert.equal((await call('billing/checkout', { ...request, expected_lifetime: false }, user)).status, 409);
  const checkout = await call('billing/checkout', { ...request, expected_lifetime: true }, user);
  assert.equal(checkout.status, 201);
  assert.equal(checkout.body.order.duration_days, null);
  assert.equal(checkout.body.order.entitlement_expires_at, null);
  assert.equal(checkout.body.entitlement.expires_at, null);
  assert.equal((await call(edit, { expires_at: 1 }, admin, 'PUT')).status, 200);
  assert.equal((await call('billing/quote', request, user)).status, 400);
  const status = await call('pro/status', null, user);
  assert.equal(status.body.active, true);
  assert.equal(status.body.expires_at, null);
  assert.equal(sql.prepare('SELECT redeemed_count FROM promo_coupons').get().redeemed_count, 1);
});

test('a failed voucher grant leaves no order, redemption or reservation and can be retried', async () => {
  const { call, sql } = setup();
  const buyer = (await call('auth/register', { name:'Buyer', registration_key:'c'.repeat(64) })).body.token;
  await call('billing/admin/coupons', { code:'ATOMIC', discount_percent:100, max_redemptions:1 }, admin);
  sql.exec("CREATE TRIGGER fail_grant BEFORE INSERT ON tenant_entitlements BEGIN SELECT RAISE(ABORT,'grant failed'); END");
  const buy = () => call('billing/checkout', { coupon_code:'ATOMIC' }, buyer);
  assert.equal((await buy()).status, 500);
  for (const table of ['coupon_redemptions','pro_orders','tenant_entitlements']) {
    assert.equal(sql.prepare('SELECT count(*) n FROM '+table).get().n, 0);
  }
  assert.equal(sql.prepare('SELECT redeemed_count FROM promo_coupons').get().redeemed_count, 0);
  sql.exec('DROP TRIGGER fail_grant');
  assert.equal((await buy()).status, 201);
});

test('two simultaneous free codes cannot consume two slots on a single account', async () => {
  const { call, sql } = setup();
  const buyer = (await call('auth/register',{name:'Buyer', registration_key:'c'.repeat(64)})).body.token;
  const codes = ['ONE100','TWO100'];
  for (const code of codes) await call('billing/admin/coupons',{code,discount_percent:100},admin);
  const results = await Promise.all(codes.map(coupon_code=>call('billing/checkout',{coupon_code},buyer)));
  assert.deepEqual(results.map(x=>x.status).sort(),[201,409]);
  assert.equal(sql.prepare('SELECT sum(redeemed_count) n FROM promo_coupons').get().n,1);
  assert.equal(sql.prepare('SELECT count(*) n FROM pro_orders').get().n,1);
});

test('refunding a legacy order leaves a later permanent grant and protected APIs intact', async () => {
  const { call, sql } = setup();
  const buyer = (await call('auth/register',{name:'Buyer',registration_key:'c'.repeat(64)})).body.token;
  sql.exec("INSERT INTO pro_orders(id,tenant_id,currency,base_amount,final_amount,provider,status,created_at,updated_at) VALUES('PRO-A',2,'USD',999,999,'manual','pending',1,1)");
  assert.equal((await call('billing/admin/orders/PRO-A/confirm',{},admin)).status,200);
  await call('pro/admin/entitlements/2',{expires_at:null},admin,'PUT');
  assert.equal((await call('billing/admin/orders/PRO-A/refund',{},admin)).status,200);
  const access = (await call('pro/status',null,buyer)).body;
  assert.equal(access.active,true);
  assert.equal(access.expires_at,null);
  assert.equal((await call('backups',null,buyer)).status,200);
});
