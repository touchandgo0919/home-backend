import { createHmac, timingSafeEqual } from 'node:crypto';
import { problem } from './library.js';

const PRODUCT = 'prod_6OHugJ3n2Pdel2nGZl3DLQ';
const PASS = 'prod_6ysVfysAbK0bvDixxKJjTq';
const ORIGIN = 'https://home.zhaoyouning.com';
const id = value => typeof value === 'string' ? value : value?.id;
export const creemEnabled = env => Boolean(env.CREEM_API_KEY && env.CREEM_WEBHOOK_SECRET);

async function api(env, path, body, method = body ? 'POST' : 'GET') {
  try {
    const response = await (env.CREEM_FETCH || fetch)('https://api.creem.io/v1/' + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: { 'x-api-key': env.CREEM_API_KEY, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    if (method === 'DELETE' && (response.ok || response.status === 404)) return;
    if (!response.ok) {
      console.warn('Creem request failed', path.split('?')[0], response.status);
      throw new Error();
    }
    return await response.json();
  } catch {
    if (method === 'DELETE') throw problem('暂时无法撤回折扣，请刷新订单后重试。', 502);
    throw problem('Creem 暂时无法创建结账，请稍后重试。', 502);
  }
}

// Creem has no checkout cancellation endpoint. Withdraw only the private,
// single-use provider discount generated for this checkout, never the Home coupon.
export async function withdrawDiscount(env, order) {
  if (order.discount_id && order.reserved_until > Date.now()) {
    await api(env, 'discounts/' + encodeURIComponent(order.discount_id) + '/delete', null, 'DELETE');
  }
}

export async function createCreemCheckout(env, order) {
  const pass = order.plan === 'pro_pass';
  const productId = pass ? PASS : PRODUCT;
  const product = await api(env, 'products?product_id=' + productId);
  if (product.id !== productId || product.status !== 'active' || product.currency !== 'USD' ||
      product.price !== order.base_amount || product.billing_type !== (pass ? 'onetime' : 'recurring') ||
      product.billing_period !== (pass ? 'once' : 'every-year') || product.tax_mode !== 'inclusive') {
    throw problem('Creem 商品信息已变化，请联系管理员。', 409);
  }
  const body = {
    product_id: productId, request_id: order.id, metadata: { order_id: order.id },
    success_url: ORIGIN + '/?pro_order=' + encodeURIComponent(order.id),
  };
  let discountId = null;
  if (order.coupon_id) {
    // Bind a single-use fixed amount to this price, avoiding percentage rounding differences.
    const code = crypto.randomUUID().replaceAll('-', '').slice(0, 14).toUpperCase();
    const discount = await api(env, 'discounts', {
      name: 'Home ' + order.id, code, type: 'fixed', currency: 'USD',
      amount: order.base_amount - order.final_amount, duration: 'once',
      applies_to_products: [productId], expiry_date: new Date(order.reserved_until).toISOString(),
      max_redemptions: 1,
    });
    if (!discount.id) throw problem('Creem 优惠码创建失败。', 502);
    discountId = discount.id;
    body.discount_code = code;
  }
  const session = await api(env, 'checkouts', body);
  if (!session.id || !/^https:\/\/(www\.)?creem\.io\//.test(session.checkout_url)) {
    throw problem('Invalid Creem checkout.', 502);
  }
  const saved = await env.DB.prepare(`UPDATE pro_orders SET provider_session_id=?,discount_id=?,checkout_url=?,updated_at=?
    WHERE id=? AND status='pending'`).bind(session.id, discountId, session.checkout_url, Date.now(), order.id).run();
  if (!saved.meta.changes) throw problem('订单状态已变化。', 409);
  return session.checkout_url;
}

function recalculate(db, key, byTransaction = false) {
  const orderId = byTransaction ? '(SELECT order_id FROM creem_payments WHERE id=?)' : '?';
  return db.prepare(`UPDATE pro_orders SET
    entitlement_expires_at=(SELECT MAX(expires_at) FROM creem_payments WHERE order_id=pro_orders.id AND refunded=0),
    status=CASE WHEN EXISTS(SELECT 1 FROM creem_payments WHERE order_id=pro_orders.id AND refunded=0)
      THEN 'paid' ELSE 'refunded' END,updated_at=?
    WHERE provider='creem' AND id=${orderId}`).bind(Date.now(), key);
}

async function recordPayment(db, order, subscription, transaction, expiry, fullPrice = false) {
  if (!transaction || (!subscription && order.plan !== 'pro_pass') || !Number.isSafeInteger(expiry) || expiry <= 0) {
    throw problem('Missing payment details.', 400);
  }
  const now = Date.now();
  await db.batch([
    ...(fullPrice ? [db.prepare(`UPDATE pro_orders SET final_amount=base_amount,discount_percent=0,
      coupon_id=NULL,coupon_code=NULL,discount_id=NULL WHERE id=? AND status IN ('expired','canceled')`).bind(order.id)] : []),
    db.prepare(`INSERT INTO creem_payments(id,order_id,expires_at) VALUES(?,?,?)
      ON CONFLICT(id) DO UPDATE SET order_id=excluded.order_id,expires_at=excluded.expires_at
      WHERE creem_payments.order_id IS NULL`).bind(transaction, order.id, expiry),
    db.prepare(`UPDATE pro_orders SET subscription_id=?,paid_at=COALESCE(paid_at,?),checkout_url=NULL
      WHERE id=? AND (subscription_id IS NULL OR subscription_id=?)`).bind(subscription, now, order.id, subscription),
    recalculate(db, order.id),
  ]);
}

async function complete(db, checkout) {
  const order = await db.prepare("SELECT * FROM pro_orders WHERE provider='creem' AND provider_session_id=?")
    .bind(checkout.id || '').first();
  if (!order) {
    if (checkout.metadata?.order_id?.startsWith('PRO-')) throw problem('Checkout pending.', 503);
    return; // Unrelated payment link in the same store.
  }
  const receipt = checkout.order, sub = checkout.subscription;
  const pass = order.plan === 'pro_pass';
  const productId = pass ? PASS : PRODUCT;
  // A previously opened checkout may still settle after cancellation. Accept
  // only a verified receipt at the quoted price or the original full price.
  const late = ['expired', 'canceled'].includes(order.status);
  const fullPrice = late && order.discount_id && !receipt?.discount && !checkout.discount &&
    !receipt?.discount_amount && receipt?.amount_paid === order.base_amount;
  const amount = fullPrice ? order.base_amount : order.final_amount;
  if ((checkout.request_id || checkout.metadata?.order_id) !== order.id ||
      (checkout.metadata?.order_id && checkout.metadata.order_id !== order.id) ||
      id(checkout.product) !== productId || id(receipt?.product) !== productId ||
      receipt.status !== 'paid' || receipt.currency !== order.currency ||
      receipt.amount !== order.base_amount || (receipt.discount_amount ?? 0) !== order.base_amount - amount ||
      (id(receipt.discount) ?? id(checkout.discount) ?? null) !== (fullPrice ? null : order.discount_id) ||
      receipt.amount_paid !== amount || receipt.amount_due !== receipt.amount_paid ||
      (pass ? Boolean(sub) : !sub?.id || id(sub.product) !== PRODUCT || (order.subscription_id && sub.id !== order.subscription_id))) {
    throw problem('Creem checkout mismatch.', 400);
  }
  if (pass && order.paid_at && !(await db.prepare('SELECT 1 FROM creem_payments WHERE id=? AND order_id=?')
    .bind(id(receipt.transaction) || '', order.id).first())) throw problem('Unexpected second transaction.', 409);
  const expiry = pass ? Date.now() + order.duration_days * 86400000 : Date.parse(sub.current_period_end_date);
  await recordPayment(db, order, sub?.id ?? null, id(receipt.transaction), expiry, fullPrice);
}

async function renew(db, sub) {
  const order = await db.prepare("SELECT * FROM pro_orders WHERE provider='creem' AND subscription_id=?")
    .bind(sub.id || '').first();
  if (!order) {
    // The initial subscription.paid can precede checkout.completed. Only the latter binds an account.
    if (sub.metadata?.order_id?.startsWith('PRO-')) throw problem('Awaiting checkout.', 503);
    return;
  }
  const tx = sub.last_transaction;
  if (id(sub.product) !== PRODUCT || tx?.status !== 'paid' || id(tx.subscription) !== sub.id ||
      !tx.id || !(tx.amount_paid > 0)) throw problem('Invalid renewal.', 400);
  if (await db.prepare('SELECT 1 FROM creem_payments WHERE id=? AND order_id=?').bind(tx.id, order.id).first()) return;
  if (tx.currency !== order.currency || tx.amount_paid !== order.base_amount) throw problem('Renewal price mismatch.', 400);
  await recordPayment(db, order, sub.id, tx.id, Date.parse(sub.current_period_end_date));
}

async function refund(db, refund) {
  const tx = refund.transaction;
  if (refund.status !== 'succeeded' || !tx?.id || !(tx.amount_paid > 0) ||
      Math.max(tx.refunded_amount || 0, refund.refund_amount || 0) < tx.amount_paid) return;
  // Keep a tombstone even if the refund arrived before the paid notification.
  await db.batch([
    db.prepare(`INSERT INTO creem_payments(id,refunded) VALUES(?,1)
      ON CONFLICT(id) DO UPDATE SET refunded=1`).bind(tx.id),
    recalculate(db, tx.id, true),
  ]);
}

export async function creemWebhook(request, env) {
  if (request.method !== 'POST') throw problem('Method not allowed.', 405);
  if (!env.CREEM_WEBHOOK_SECRET) throw problem('Creem unavailable.', 503);
  const raw = Buffer.from(await request.arrayBuffer());
  const sig = request.headers.get('creem-signature') || '';
  const expected = createHmac('sha256', env.CREEM_WEBHOOK_SECRET).update(raw).digest();
  if (!/^[a-f0-9]{64}$/i.test(sig) || !timingSafeEqual(expected, Buffer.from(sig, 'hex'))) {
    throw problem('Invalid webhook signature.', 400);
  }
  let event;
  try { event = JSON.parse(raw.toString('utf8')); } catch { throw problem('Invalid JSON.', 400); }
  if (!event?.object || !event.eventType) throw problem('Missing event.', 400);
  const handler = new Map([['checkout.completed', complete], ['subscription.paid', renew], ['refund.created', refund]]);
  await handler.get(event.eventType)?.(env.DB, event.object);
  return { status: 200, body: { received: true } };
}
