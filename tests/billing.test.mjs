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
  assert.equal(quoteUsd.body.base_amount, 990);
  assert.equal(quoteUsd.body.final_amount, 792);
  assert.equal(quoteUsd.body.instant_unlock, false);

  const quoteCny = await call('billing/quote', { currency: 'CNY', coupon_code: 'LAUNCH20' }, user);
  assert.equal(quoteCny.status, 200);
  assert.equal(quoteCny.body.base_amount, 6990);
  assert.equal(quoteCny.body.final_amount, 5592);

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

  const quote = await call('billing/quote', { currency: 'CNY', coupon_code: 'FREE100' }, userA);
  assert.equal(quote.status, 200);
  assert.equal(quote.body.final_amount, 0);
  assert.equal(quote.body.instant_unlock, true);

  const checkout = await call('billing/checkout', { currency: 'CNY', coupon_code: 'FREE100' }, userA);
  assert.equal(checkout.status, 201);
  assert.equal(checkout.body.unlocked, true);
  assert.equal(checkout.body.order.status, 'paid');
  assert.equal(checkout.body.order.final_amount, 0);
  assert.equal(checkout.body.entitlement.active, true);

  // Pro features immediately unlocked.
  assert.equal((await call('pro/status', null, userA)).body.active, true);
  assert.equal((await call('backups', null, userA)).status, 200);

  // Same user or second user cannot exceed max_redemptions=1.
  assert.equal((await call('billing/checkout', { currency: 'CNY', coupon_code: 'FREE100' }, userA)).status, 409);
  assert.equal((await call('billing/checkout', { currency: 'CNY', coupon_code: 'FREE100' }, userB)).status, 409);
});

test('manual paid order -> admin confirm unlocks Pro idempotently and refund revokes entitlement', async () => {
  const { call } = setup();
  const user = (await call('auth/register', { name: 'ManualBuyer', registration_key: '4'.repeat(64) })).body.token;
  await call('billing/admin/coupons', { code: 'SAVE15', discount_percent: 15, currency: 'CNY' }, admin);

  // Currency restriction check.
  assert.equal((await call('billing/quote', { currency: 'USD', coupon_code: 'SAVE15' }, user)).status, 400);

  const checkout = await call('billing/checkout', { currency: 'CNY', coupon_code: 'SAVE15' }, user);
  assert.equal(checkout.status, 201);
  assert.equal(checkout.body.unlocked, false);
  assert.equal(checkout.body.order.status, 'pending');
  assert.equal(checkout.body.order.final_amount, 5942);
  assert.equal((await call('pro/status', null, user)).body.active, false);

  const orderId = checkout.body.order.id;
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
        amount_total: 990,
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
