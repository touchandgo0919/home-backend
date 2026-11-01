// External sign-in identities (currently Google). A verified Google account maps to
// exactly one navigation account; signing in issues an expiring session Token.
import { clientIp, hashToken, issueSessionToken, newToken } from "./auth.js";
import { verifyGoogleIdToken, googleClientIds } from "./google.js";

const MAX_IDENTITIES_PER_TENANT = 5;
const problem = (message, status = 400) => Object.assign(new Error(message), { status });
const sha256Hex = async (value) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

async function readSmallJson(request) {
  if (Number(request.headers.get("content-length")) > 16384) throw problem("Request too large.", 413);
  const text = await request.text();
  if (text.length > 16384) throw problem("Request too large.", 413);
  try {
    return JSON.parse(text);
  } catch {
    throw problem("Invalid JSON body.");
  }
}

async function verifiedGoogle(body, env) {
  const identity = await verifyGoogleIdToken(body?.credential, env);
  // Clients that generate a nonce (the extension) may ask the server to enforce it too.
  if (body?.nonce !== undefined && (typeof body.nonce !== "string" || identity.nonce !== body.nonce)) {
    throw problem("Google 登录验证失败，请重试。", 401);
  }
  return identity;
}

const displayName = (google) =>
  (google.name || google.email?.split("@")[0] || "Google").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 40) || "Google";

async function findIdentity(db, subject) {
  return db
    .prepare("SELECT id, tenant_id, role FROM user_identities WHERE provider = 'google' AND subject = ?")
    .bind(subject)
    .first();
}

async function createGoogleAccount(request, env, db, google, language) {
  if (!env.REGISTRATION_LIMITER) throw problem("注册暂未开放，请稍后重试。", 503);
  const { success } = await env.REGISTRATION_LIMITER.limit({ key: `register:${await clientIp(request, env)}` });
  if (!success) throw problem("注册请求过于频繁，请一分钟后重试。", 429);

  const slug = `g-${(await sha256Hex(`home-google-slug:v1:${google.subject}`)).slice(0, 48)}`;
  const now = Date.now();
  // tenants.admin_token is NOT NULL; store the hash of a discarded random value so
  // no usable credential exists until a session is issued below.
  const unusable = await hashToken(newToken());
  await db.batch([
    db.prepare("INSERT INTO tenants (slug, name, admin_token, sort_order) VALUES (?, ?, ?, ?) ON CONFLICT(slug) DO NOTHING")
      .bind(slug, displayName(google), unusable, now),
    db.prepare(
      `INSERT INTO user_identities (provider, subject, tenant_id, role, email, created_at)
       SELECT 'google', ?, id, 'editor', ?, ? FROM tenants WHERE slug = ?
       ON CONFLICT(provider, subject) DO NOTHING`
    ).bind(google.subject, google.email, now, slug),
    db.prepare(
      `INSERT INTO categories (tenant_id, name, icon, sort_order)
       SELECT id, ?, 'book', 0 FROM tenants WHERE slug = ? ON CONFLICT(tenant_id, name) DO NOTHING`
    ).bind(language === "en" ? "My bookmarks" : "我的收藏", slug),
  ]);
  return findIdentity(db, google.subject);
}

export async function identityRoutes(request, env, db, path, deps) {
  const method = request.method.toUpperCase();

  if (method === "GET" && path === "auth/config") {
    return { body: { google_client_id: googleClientIds(env)[0] || null }, status: 200 };
  }

  if (method === "POST" && path === "auth/google") {
    const body = await readSmallJson(request);
    const google = await verifiedGoogle(body, env);
    let identity = await findIdentity(db, google.subject);
    const created = !identity;
    if (!identity) identity = await createGoogleAccount(request, env, db, google, body.language);
    if (!identity) throw problem("Google 账号登录失败，请重试。", 500);

    const now = Date.now();
    await db.prepare("UPDATE user_identities SET last_login_at = ?, email = COALESCE(?, email) WHERE id = ?")
      .bind(now, google.email, identity.id).run();
    const label = typeof body.client === "string" && body.client === "extension" ? "扩展" : "网站";
    const session = await issueSessionToken(db, identity.tenant_id, identity.role, `Google 登录 · ${label} · ${google.email || google.subject}`, identity.id, now);
    const tenant = await db.prepare("SELECT id, slug, name FROM tenants WHERE id = ?").bind(identity.tenant_id).first();
    return {
      body: { ...session, created, nav: { ...await deps.getNavForTenant(db, tenant), role: identity.role } },
      status: created ? 201 : 200,
    };
  }

  return null;
}

// Routes that require an authenticated actor.
export async function linkedIdentityRoutes(request, env, db, actor, path) {
  const method = request.method.toUpperCase();
  const tenantId = actor.tenant.id;

  if (method === "GET" && path === "auth/identities") {
    const { results } = await db
      .prepare("SELECT id, provider, email, created_at, last_login_at FROM user_identities WHERE tenant_id = ? ORDER BY id")
      .bind(tenantId)
      .all();
    return { body: { data: results, google_client_id: googleClientIds(env)[0] || null }, status: 200 };
  }

  if (method === "POST" && path === "auth/google/link") {
    // Linking requires an account Token; the deployment-wide platform secret is not an account.
    if (!actor.token) throw problem("请使用账号 Token 登录后再关联 Google 账号。", 403);
    const google = await verifiedGoogle(await readSmallJson(request), env);
    const existing = await findIdentity(db, google.subject);
    if (existing && existing.tenant_id !== tenantId) throw problem("该 Google 账号已关联其他导航账号。", 409);
    if (existing) return { body: { ok: true, id: existing.id, email: google.email }, status: 200 };
    const count = await db.prepare("SELECT COUNT(*) AS n FROM user_identities WHERE tenant_id = ?").bind(tenantId).first();
    if (count.n >= MAX_IDENTITIES_PER_TENANT) throw problem("每个账号最多关联 5 个 Google 账号。", 409);
    // The identity never grants more than the linking Token; platform access is never delegated.
    const role = actor.role === "editor" ? "editor" : "admin";
    const result = await db
      .prepare(
        `INSERT INTO user_identities (provider, subject, tenant_id, role, email, created_at)
         VALUES ('google', ?, ?, ?, ?, ?) ON CONFLICT(provider, subject) DO NOTHING`
      )
      .bind(google.subject, tenantId, role, google.email, Date.now())
      .run();
    if (!result.meta.changes) throw problem("该 Google 账号已关联其他导航账号。", 409);
    return { body: { ok: true, id: result.meta.last_row_id, email: google.email }, status: 201 };
  }

  const match = /^auth\/identities\/(\d+)$/.exec(path);
  if (method === "DELETE" && match) {
    const id = Number(match[1]);
    await db.batch([
      db.prepare("DELETE FROM tenant_tokens WHERE identity_id = ? AND tenant_id = ?").bind(id, tenantId),
      db.prepare("DELETE FROM user_identities WHERE id = ? AND tenant_id = ?").bind(id, tenantId),
    ]);
    return { body: { ok: true }, status: 200 };
  }

  return null;
}
