import { problem, readBody } from './library.js';
import { createCreemCheckout, creemEnabled, creemWebhook, withdrawDiscount } from './creem.js';
import { entitlement, isAdmin, PRO_PLANS } from './pro.js';

export { PRO_PLANS };

const DAY_MS = 86400000;
const ANNUAL_DAYS = 365;
const CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{2,31}$/;

function normalizeCurrency(value) {
  if (String(value).trim().toUpperCase() !== 'USD') throw problem('年卡与订阅仅支持美元结账。');
  return 'USD';
}

function normalizeCouponCurrency(value) {
  const code = String(value || 'ALL').trim().toUpperCase();
  if (!['ALL', 'USD'].includes(code)) throw problem('年卡与订阅仅支持美元优惠码。');
  return code;
}

function normalizeCode(value) {
  const code = String(value || '').trim().toUpperCase();
  if (!CODE_PATTERN.test(code)) throw problem('优惠码需为 3–32 位字母、数字、短横线或下划线。');
  return code;
}

function validateDiscount(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 5 || n > 100 || n % 5 !== 0) {
    throw problem('折扣比例须为 5%–100%，且为 5% 的整数倍。');
  }
  return n;
}

function validateLifetime(value, discount) {
  if (![true, false, 1, 0].includes(value)) throw problem('无效的 Pro 权益期限。');
  if (value && discount !== 100) throw problem('仅全免优惠码可开通永久 Pro。');
  return Number(value);
}

function validateMaxRedemptions(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > 1000000) {
    throw problem('使用次数上限需为正整数，或留空表示不限。');
  }
  return n;
}

function validateExpiresAt(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw problem('过期时间格式无效。');
  return n;
}

function validateNote(value) {
  const text = String(value ?? '').trim();
  if (text.length > 200 || text.includes('\0')) throw problem('备注长度不能超过 200 个字符。');
  return text;
}

export function computeAmount(baseAmount, discountPercent) {
  const finalAmount = Math.round((baseAmount * (100 - discountPercent)) / 100);
  return {
    base_amount: baseAmount,
    discount_percent: discountPercent,
    discount_amount: baseAmount - finalAmount,
    final_amount: finalAmount,
  };
}

function generateOrderId() {
  const date = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const suffix = [...bytes].map(b => alphabet[b % alphabet.length]).join('');
  return `PRO-${date}-${suffix}`;
}

async function resolveCoupon(db, tenantId, rawCode, currency) {
  const trimmed = String(rawCode || '').trim();
  if (!trimmed) return null;
  const code = normalizeCode(trimmed);
  const coupon = await db.prepare(
    'SELECT id,code,discount_percent,currency,max_redemptions,redeemed_count,expires_at,active,note,lifetime FROM promo_coupons WHERE code=?'
  ).bind(code).first();
  if (!coupon) throw problem('优惠码不存在。', 404);
  if (!coupon.active) throw problem('该优惠码已停用。', 400);
  if (coupon.expires_at !== null && coupon.expires_at <= Date.now()) throw problem('该优惠码已过期。', 400);
  if (coupon.currency !== 'ALL' && coupon.currency !== currency) {
    throw problem(`该优惠码仅适用于 ${coupon.currency} 结算。`, 400);
  }
  if (coupon.max_redemptions !== null && coupon.redeemed_count >= coupon.max_redemptions) {
    throw problem('该优惠码已被领完。', 409);
  }
  if (coupon.max_redemptions !== null) {
    const reserved = await db.prepare(`SELECT COUNT(*) AS n FROM pro_orders
      WHERE coupon_id=? AND status='pending' AND tenant_id<>?`).bind(coupon.id, tenantId).first();
    if (coupon.redeemed_count + reserved.n >= coupon.max_redemptions) {
      throw problem('优惠码名额已被待支付订单占用。', 409);
    }
  }
  const used = await db.prepare('SELECT id FROM coupon_redemptions WHERE coupon_id=? AND tenant_id=?')
    .bind(coupon.id, tenantId).first();
  if (used) throw problem('当前账号已使用过该优惠码。', 409);
  return coupon;
}

async function fulfillOrder(db, order, insert = null, lifetime = false) {
  if (order.status === 'paid') return { already_paid: true, order };
  if (order.status !== 'pending') throw problem('只有待支付订单可以确认解锁。', 409);
  const now = Date.now();
  const nextExpiry = lifetime ? null : now + (order.duration_days || ANNUAL_DAYS) * DAY_MS;
  const statements = insert ? [insert] : [];
  statements.push(db.prepare(`UPDATE pro_orders SET status='paid',paid_at=?,entitlement_expires_at=?,updated_at=?
    WHERE id=? AND status='pending'`).bind(now, nextExpiry, now, order.id));
  if (order.provider === 'coupon') {
    statements.push(db.prepare(`INSERT INTO tenant_entitlements(tenant_id,plan,expires_at,source,updated_at)
      SELECT ?,'pro',?,'manual',? WHERE changes()=1
      ON CONFLICT(tenant_id) DO UPDATE SET plan='pro',expires_at=excluded.expires_at,source='manual',updated_at=excluded.updated_at`)
      .bind(order.tenant_id, nextExpiry, now));
  }
  await db.batch(statements);
  const updated = await db.prepare('SELECT * FROM pro_orders WHERE id=?').bind(order.id).first();
  if (!updated) throw problem('权益期限已变更，请重新应用优惠码。', 409);
  if (updated.status !== 'paid') throw problem('订单状态已变化。', 409);
  return { already_paid: false, order: updated };
}

// Older deployments mirrored manual/Stripe orders into tenant_entitlements.
// Never remove a subsequent admin grant, permanent voucher or other paid order.
async function refundLegacy(db, order) {
  await db.batch([
    db.prepare(`UPDATE pro_orders SET status='refunded',updated_at=? WHERE id=? AND status='paid'`)
      .bind(Date.now(), order.id),
    db.prepare(`DELETE FROM tenant_entitlements WHERE changes()=1 AND tenant_id=? AND updated_at=?
      AND expires_at=? AND expires_at IS NOT NULL`).bind(order.tenant_id, order.paid_at, order.entitlement_expires_at)
  ]);
}

async function createStripeSession(env, order, origin) {
  const form = new URLSearchParams();
  form.set('mode', 'payment');
  form.set('client_reference_id', order.id);
  form.set('success_url', `${origin}/?pro_order=${encodeURIComponent(order.id)}&pro_checkout=success`);
  form.set('cancel_url', `${origin}/?pro_order=${encodeURIComponent(order.id)}&pro_checkout=cancel`);
  form.set('line_items[0][quantity]', '1');
  form.set('line_items[0][price_data][currency]', order.currency.toLowerCase());
  form.set('line_items[0][price_data][unit_amount]', String(order.final_amount));
  form.set('line_items[0][price_data][product_data][name]', 'Home Pro (Annual / 1 Year)');
  form.set(
    'line_items[0][price_data][product_data][description]',
    order.coupon_code ? `Coupon ${order.coupon_code} (${order.discount_percent}% OFF)` : 'Link checker, 35-day automatic backups, and BlueLock'
  );
  form.set('metadata[order_id]', order.id);
  form.set('payment_intent_data[metadata][order_id]', order.id);
  form.set('metadata[tenant_id]', String(order.tenant_id));
  if (order.coupon_code) form.set('metadata[coupon_code]', order.coupon_code);

  const fetchImpl = env.STRIPE_FETCH || fetch;
  const response = await fetchImpl('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.id || !data.url) {
    throw problem('支付通道创建订单失败，请稍后重试。', 502);
  }
  return { id: data.id, url: data.url };
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyStripeSignature(rawBody, header, secret) {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(
    header.split(',').map(part => {
      const idx = part.indexOf('=');
      return idx > 0 ? [part.slice(0, idx).trim(), part.slice(idx + 1).trim()] : ['', ''];
    })
  );
  const timestamp = Number(parts.t);
  if (!Number.isFinite(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > 300) return false;
  const signatures = header
    .split(',')
    .map(p => p.trim())
    .filter(p => p.startsWith('v1='))
    .map(p => p.slice(3));
  if (!signatures.length) return false;

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${parts.t}.${rawBody}`));
  const expected = [...new Uint8Array(sigBuf)].map(b => b.toString(16).padStart(2, '0')).join('');
  return signatures.some(sig => constantTimeEqual(sig, expected));
}

export async function billingWebhookRoute(request, env, path) {
  if (path === 'billing/webhooks/creem') return creemWebhook(request, env);
  if (path !== 'billing/webhooks/stripe') return null;
  if (request.method.toUpperCase() !== 'POST') throw problem('Method not allowed.', 405);
  if (!env.STRIPE_WEBHOOK_SECRET) throw problem('Stripe webhook is not configured.', 503);

  const rawBody = await request.text();
  const sig = request.headers.get('stripe-signature') || '';
  if (!(await verifyStripeSignature(rawBody, sig, env.STRIPE_WEBHOOK_SECRET))) {
    throw problem('Invalid webhook signature.', 400);
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    throw problem('Invalid webhook JSON.', 400);
  }

  const db = env.DB;
  if (event.type === 'checkout.session.completed') {
    const session = event.data?.object || {};
    const orderId = session.metadata?.order_id || session.client_reference_id;
    if (!orderId) return { status: 200, body: { received: true } };
    const order = await db.prepare('SELECT * FROM pro_orders WHERE id=?').bind(orderId).first();
    if (order?.provider !== 'stripe' || order.provider_session_id !== session.id) return { status: 200, body: { received: true } };
    if (session.payment_status !== 'paid') return { status: 200, body: { received: true } };
    if (Number(session.amount_total) !== order.final_amount ||
        String(session.currency || '').toUpperCase() !== order.currency) {
      throw problem('Payment amount or currency mismatch.', 400);
    }
    await fulfillOrder(db, order);
    return { status: 200, body: { received: true, unlocked: true } };
  }

  if (event.type === 'charge.refunded') {
    const charge = event.data?.object || {};
    const orderId = charge.metadata?.order_id;
    if (orderId) {
      const order = await db.prepare('SELECT * FROM pro_orders WHERE id=?').bind(orderId).first();
      if (order?.provider === 'stripe' && order.status === 'paid' && charge.refunded === true &&
          charge.amount_refunded === order.final_amount && charge.currency?.toUpperCase() === order.currency) {
        await refundLegacy(db, order);
      }
    }
  }

  return { status: 200, body: { received: true } };
}

async function cancelPending(env, id, tenantId) {
  const db = env.DB;
  const order = await db.prepare(`SELECT provider,discount_id,reserved_until,status,provider_session_id
    FROM pro_orders WHERE id=? AND tenant_id=?`).bind(id, tenantId).first();
  if (!order) throw problem('订单不存在。', 404);
  if (order.status === 'canceled') return;
  if (order.status !== 'pending' || !['creem', 'manual'].includes(order.provider)) {
    throw problem('订单状态已变化，请刷新。', 409);
  }
  if (order.provider === 'creem') {
    if (!order.provider_session_id) throw problem('正在生成付款链接，请稍后再试。', 409);
    await withdrawDiscount(env, order);
  }
  const result = await db.prepare(`UPDATE pro_orders SET status='canceled',checkout_url=NULL,updated_at=?
    WHERE id=? AND tenant_id=? AND status='pending'`).bind(Date.now(), id, tenantId).run();
  if (!result.meta.changes) throw problem('订单无法取消或不存在。', 409);
}

export async function billingRoutes(request, env, actor, path) {
  if (!path.startsWith('billing/')) return null;
  const db = env.DB;
  const tenantId = actor.tenant.id;
  const method = request.method.toUpperCase();
  const ok = (body, status = 200) => ({ body, status });

  if (method === 'GET' && path === 'billing/plans') {
    return ok({
      plans: PRO_PLANS,
      pass_enabled: creemEnabled(env),
      creem_enabled: creemEnabled(env),
      stripe_enabled: Boolean(env.STRIPE_SECRET_KEY),
      entitlement: await entitlement(db, actor),
    });
  }

  if (['billing/quote', 'billing/checkout'].includes(path) && method === 'POST') {
    if (isAdmin(actor)) throw problem('管理员已免费拥有 Pro 权益，无需付款或兑换。', 409);
    if (env.REGISTRATION_LIMITER && !(await env.REGISTRATION_LIMITER.limit({ key: 'billing:' + tenantId })).success) {
      throw problem('操作过于频繁，请稍后重试。', 429);
    }
  }
  if (path.startsWith('billing/orders') || ['billing/quote', 'billing/checkout'].includes(path) || path.startsWith('billing/admin/')) {
    await db.prepare(`UPDATE pro_orders SET status='expired',checkout_url=NULL WHERE status='pending'
      AND (reserved_until<=? OR (provider='creem' AND provider_session_id IS NULL AND created_at<=?))`)
      .bind(Date.now(), Date.now() - 90000).run();
  }
  if (method === 'POST' && path === 'billing/quote') {
    const body = await readBody(request);
    const currency = normalizeCurrency(body?.currency ?? 'USD');
    const plan = PRO_PLANS[currency];
    const coupon = await resolveCoupon(db, tenantId, body?.coupon_code, currency);
    const pricing = computeAmount(plan.base_amount, coupon ? coupon.discount_percent : 0);
    return ok({
      currency,
      duration_days: coupon?.lifetime ? null : plan.duration_days,
      ...pricing,
      coupon: coupon ? { code: coupon.code, discount_percent: coupon.discount_percent, currency: coupon.currency, lifetime: Boolean(coupon.lifetime) } : null,
      instant_unlock: pricing.final_amount === 0,
      creem_enabled: creemEnabled(env),
      stripe_enabled: Boolean(env.STRIPE_SECRET_KEY),
    });
  }

  if (method === 'POST' && path === 'billing/checkout') {
    const body = await readBody(request);
    const currency = normalizeCurrency(body?.currency ?? 'USD');
    const plan = PRO_PLANS[currency];
    const coupon = await resolveCoupon(db, tenantId, body?.coupon_code, currency);
    const pricing = computeAmount(plan.base_amount, coupon ? coupon.discount_percent : 0);
    const orderId = generateOrderId();
    const now = Date.now();
    const isInstantFree = pricing.final_amount === 0;
    // Older clients only offered renewal on USD orders. Never silently swap products.
    const requestedPlan = body?.plan ?? 'pro_annual';
    if (!['pro_annual', 'pro_pass'].includes(requestedPlan)) throw problem('无效的 Pro 方案。');
    const orderPlan = isInstantFree ? 'pro_pass' : requestedPlan;
    const provider = isInstantFree ? 'coupon' : creemEnabled(env) ? 'creem'
      : env.STRIPE_SECRET_KEY && orderPlan === 'pro_annual' ? 'stripe' : null;
    if (body?.expected_final_amount !== undefined && body.expected_final_amount !== pricing.final_amount) {
      throw problem('价格已变更，请重新确认优惠码和金额。', 409);
    }
    if (body?.expected_lifetime !== undefined && body.expected_lifetime !== Boolean(coupon?.lifetime)) {
      throw problem('权益期限已变更，请重新应用优惠码。', 409);
    }
    if (!provider) throw problem('美元支付暂不可用。', 503);
    const access = await entitlement(db, actor);
    if (access.active) {
      throw problem('Pro 已生效，无需重复订阅。', 409);
    }
    const pending = await db.prepare(`SELECT * FROM pro_orders WHERE tenant_id=? AND status='pending'
      LIMIT 1`).bind(tenantId).first();
    if (pending) {
      if (pending.provider === provider && pending.plan === orderPlan && pending.coupon_id === (coupon?.id ?? null) &&
          pending.final_amount === pricing.final_amount && pending.checkout_url) {
        return ok({ unlocked: false, checkout_url: pending.checkout_url, order: { id: pending.id } });
      }
      throw problem('已有待支付订单，请先处理或等待订单过期。', 409);
    }
    const reservedUntil = provider === 'creem' ? now + 30 * 60000 : now + DAY_MS;
    try {
      const insert = db.prepare(`INSERT INTO pro_orders(
        id,tenant_id,plan,duration_days,currency,base_amount,discount_percent,final_amount,
        coupon_id,coupon_code,provider,status,created_at,updated_at,reserved_until
      ) SELECT ?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?
        WHERE ? IS NULL OR EXISTS(SELECT 1 FROM promo_coupons WHERE id=? AND lifetime=?)
      `).bind(
        orderId, tenantId, orderPlan, plan.duration_days, currency, pricing.base_amount,
        pricing.discount_percent, pricing.final_amount, coupon?.id ?? null, coupon?.code ?? null,
        provider, now, now, reservedUntil, coupon?.id ?? null, coupon?.id ?? null, coupon?.lifetime ?? 0
      );
      if (isInstantFree) {
        const order = { id: orderId, tenant_id: tenantId, provider, status: 'pending', duration_days: plan.duration_days };
        const fulfilled = await fulfillOrder(db, order, insert, coupon.lifetime === 1);
        return ok({
          unlocked: true,
          order: coupon.lifetime ? { ...fulfilled.order, duration_days: null } : fulfilled.order,
          entitlement: await entitlement(db, actor),
        }, 201);
      }
      if (!(await insert.run()).meta.changes) throw problem('权益期限已变更，请重新应用优惠码。', 409);
    } catch (error) {
      if (/pro already active/i.test(error.message)) throw problem('Pro 已生效，无需重复订阅。', 409);
      if (/pending order exists|UNIQUE constraint failed: pro_orders.tenant_id/i.test(error.message)) {
        throw problem('已有待支付订单，请先处理或等待订单过期。', 409);
      }
      if (/coupon unavailable/i.test(error.message)) throw problem('优惠码名额已用完或已被待支付订单占用。', 409);
      throw error;
    }

    const created = await db.prepare('SELECT * FROM pro_orders WHERE id=?').bind(orderId).first();

    if (provider === 'creem') {
      try {
        const checkout_url = await createCreemCheckout(env, created);
        return ok({ unlocked: false, checkout_url, order: created }, 201);
      } catch (error) {
        await db.prepare("UPDATE pro_orders SET status='canceled' WHERE id=? AND status='pending'").bind(orderId).run();
        throw error;
      }
    }

    if (provider === 'stripe') {
      const requestOrigin = (() => {
        try {
          return env.SITE_ORIGIN || new URL(request.url).origin;
        } catch {
          return 'https://home.zhaoyouning.com';
        }
      })();
      const session = await createStripeSession(env, created, requestOrigin).catch(async error => {
        await db.prepare("UPDATE pro_orders SET status='canceled' WHERE id=? AND status='pending'").bind(orderId).run();
        throw error;
      });
      await db.prepare('UPDATE pro_orders SET provider_session_id=?,updated_at=? WHERE id=?')
        .bind(session.id, Date.now(), orderId).run();
      return ok({
        unlocked: false,
        checkout_url: session.url,
        order: { ...created, provider_session_id: session.id },
      }, 201);
    }

    throw problem('支付暂不可用。', 503);
  }

  if (method === 'GET' && path === 'billing/orders') {
    const { results } = await db.prepare(`SELECT id,plan,currency,base_amount,discount_percent,final_amount,
      coupon_code,provider,status,reserved_until,paid_at,entitlement_expires_at,created_at
      FROM pro_orders WHERE tenant_id=? AND status IN ('pending','paid') ORDER BY (status='pending') DESC,created_at DESC LIMIT 30`).bind(tenantId).all();
    return ok({ data: results, server_time: Date.now(), entitlement: await entitlement(db, actor) });
  }

  if (method === 'GET' && /^billing\/orders\/[A-Z0-9-]+$/i.test(path)) {
    const id = path.split('/')[2];
    const order = await db.prepare(`SELECT CASE WHEN provider='creem' AND status='pending' AND reserved_until>? THEN checkout_url END AS checkout_url,
      id,plan,currency,base_amount,discount_percent,final_amount,
      coupon_code,provider,status,reserved_until,paid_at,entitlement_expires_at,created_at
      FROM pro_orders WHERE id=? AND tenant_id=?`).bind(Date.now(), id, tenantId).first();
    if (!order) throw problem('Order not found.', 404);
    const access = await entitlement(db, actor);
    if (access.active) order.checkout_url = null;
    return ok({ order, entitlement: access });
  }

  if (method === 'POST' && /^billing\/orders\/[A-Z0-9-]+\/cancel$/i.test(path)) {
    const id = path.split('/')[2];
    await cancelPending(env, id, tenantId);
    return ok({ ok: true });
  }

  // Platform administrator routes: coupons & orders management
  if (path.startsWith('billing/admin/')) {
    if (actor.role !== 'platform') throw problem('Platform administrator required.', 403);

    if (method === 'GET' && path === 'billing/admin/coupons') {
      const { results } = await db.prepare(
        `SELECT c.*,(SELECT COUNT(*) FROM pro_orders o WHERE o.coupon_id=c.id AND o.status='pending') AS reserved
         FROM promo_coupons c ORDER BY c.created_at DESC, c.id DESC`
      ).all();
      return ok({ data: results, plans: PRO_PLANS });
    }

    if (method === 'POST' && path === 'billing/admin/coupons') {
      const body = await readBody(request);
      const code = normalizeCode(body?.code);
      const discount = validateDiscount(body?.discount_percent);
      const currency = normalizeCouponCurrency(body?.currency);
      const maxRedemptions = validateMaxRedemptions(body?.max_redemptions);
      const lifetime = validateLifetime(body?.lifetime ?? false, discount);
      const expiresAt = validateExpiresAt(body?.expires_at);
      const active = body?.active === false || body?.active === 0 ? 0 : 1;
      const note = validateNote(body?.note);
      const now = Date.now();
      const result = await db.prepare(`INSERT INTO promo_coupons(
        code,discount_percent,currency,max_redemptions,redeemed_count,expires_at,active,note,created_at,updated_at,lifetime
      ) VALUES(?,?,?,?,0,?,?,?,?,?,?)`).bind(code, discount, currency, maxRedemptions, expiresAt, active, note, now, now, lifetime).run();
      const coupon = await db.prepare('SELECT * FROM promo_coupons WHERE id=?').bind(result.meta.last_row_id).first();
      return ok({ coupon }, 201);
    }

    if (/^billing\/admin\/coupons\/\d+$/.test(path)) {
      const couponId = Number(path.split('/')[3]);
      const existing = await db.prepare('SELECT * FROM promo_coupons WHERE id=?').bind(couponId).first();
      if (!existing) throw problem('优惠码不存在。', 404);

      const reserved = await db.prepare("SELECT COUNT(*) AS n FROM pro_orders WHERE coupon_id=? AND status='pending'").bind(couponId).first();
      if (method === 'PUT') {
        const body = await readBody(request);
        const discount = body?.discount_percent !== undefined ? validateDiscount(body.discount_percent) : existing.discount_percent;
        const currency = body?.currency !== undefined ? normalizeCouponCurrency(body.currency) : existing.currency;
        const maxRedemptions = body?.max_redemptions !== undefined ? validateMaxRedemptions(body.max_redemptions) : existing.max_redemptions;
        if (maxRedemptions !== null && maxRedemptions < existing.redeemed_count + reserved.n) {
          throw problem(`使用次数上限不能小于已使用和预留次数（${existing.redeemed_count + reserved.n}）。`, 400);
        }
        const lifetime = validateLifetime(body?.lifetime ?? existing.lifetime, discount);
        const expiresAt = body?.expires_at !== undefined ? validateExpiresAt(body.expires_at) : existing.expires_at;
        const active = body?.active !== undefined ? (body.active ? 1 : 0) : existing.active;
        const note = body?.note !== undefined ? validateNote(body.note) : existing.note;
        await db.prepare(`UPDATE promo_coupons
          SET discount_percent=?,currency=?,max_redemptions=?,expires_at=?,active=?,note=?,updated_at=?,lifetime=?
          WHERE id=?`).bind(discount, currency, maxRedemptions, expiresAt, active, note, Date.now(), lifetime, couponId).run();
        const coupon = await db.prepare('SELECT * FROM promo_coupons WHERE id=?').bind(couponId).first();
        return ok({ coupon });
      }

      if (method === 'DELETE') {
        const issued = await db.prepare(`SELECT 1 FROM pro_orders WHERE coupon_id=?
          AND provider='creem' AND provider_session_id IS NOT NULL`).bind(couponId).first();
        if (existing.redeemed_count || reserved.n || issued) throw problem('该优惠码已有订单，请改用停用。', 409);
        await db.prepare('DELETE FROM promo_coupons WHERE id=?').bind(couponId).run();
        return ok({ ok: true });
      }
    }

    if (method === 'GET' && path === 'billing/admin/orders') {
      const { results } = await db.prepare(`SELECT o.id,o.tenant_id,t.name AS tenant_name,t.slug AS tenant_slug,
        o.plan,o.currency,o.base_amount,o.discount_percent,o.final_amount,o.coupon_code,o.provider,o.status,
        o.paid_at,o.entitlement_expires_at,o.created_at
        FROM pro_orders o JOIN tenants t ON t.id=o.tenant_id
        ORDER BY o.created_at DESC LIMIT 100`).all();
      return ok({ data: results });
    }

    if (method === 'POST' && /^billing\/admin\/orders\/[A-Z0-9-]+\/confirm$/i.test(path)) {
      const id = path.split('/')[3];
      const order = await db.prepare('SELECT * FROM pro_orders WHERE id=?').bind(id).first();
      if (!order) throw problem('订单不存在。', 404);
      if (order.provider !== 'manual') throw problem('仅允许手动处理人工收款订单。', 409);
      const fulfilled = await fulfillOrder(db, order);
      return ok({ ok: true, already_paid: fulfilled.already_paid, order: fulfilled.order });
    }

    if (method === 'POST' && /^billing\/admin\/orders\/[A-Z0-9-]+\/refund$/i.test(path)) {
      const id = path.split('/')[3];
      const order = await db.prepare('SELECT * FROM pro_orders WHERE id=?').bind(id).first();
      if (!order) throw problem('订单不存在。', 404);
      if (order.provider !== 'manual') throw problem('仅允许手动处理人工收款订单。', 409);
      if (order.status !== 'paid') throw problem('只有已支付订单可以退款。', 409);
      await refundLegacy(db, order);
      return ok({ ok: true });
    }

    if (method === 'POST' && /^billing\/admin\/orders\/[A-Z0-9-]+\/cancel$/i.test(path)) {
      const id = path.split('/')[3];
      const order = await db.prepare('SELECT tenant_id FROM pro_orders WHERE id=?').bind(id).first();
      if (!order) throw problem('订单不存在。', 404);
      await cancelPending(env, id, order.tenant_id);
      return ok({ ok: true });
    }
  }

  return null;
}
