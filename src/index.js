import {
  authFailureStatement,
  clientIp,
  hashToken,
  isThrottled,
  newToken,
  recordAuthFailure,
  SESSION_LIFETIME_MS,
  shouldRenewSession,
  timingSafeEqual,
  tooManyAuthFailures,
  TOKEN_HASH_PREFIX,
} from "./auth.js";
import { backupRoutes, scheduledBackup } from "./backups.js";
import { billingRoutes, billingWebhookRoute } from "./billing.js";
import { identityRoutes, linkedIdentityRoutes } from "./identities.js";
import { library } from "./library.js";
import { proRoutes } from "./pro.js";
import { register } from "./register.js";

const DEFAULT_TENANT = "zhaotao";

const corsHeaders = (request, env) => {
  const origin = request.headers.get("origin") || "";
  const configured = String(env.CORS_ORIGIN || "*")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const allowOrigin = configured.includes("*") || !origin
    ? "*"
    : configured.includes(origin)
      ? origin
      : configured[0] || "*";

  return {
    "access-control-allow-origin": allowOrigin,
    "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
    "access-control-allow-headers": "content-type, authorization, x-tenant-slug",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
};

const withCors = (response, request, env) => {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders(request, env))) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    },
  });

const getPath = (context) => {
  const path = context.params.path;
  return Array.isArray(path) ? path.join("/") : path || "";
};

const requireDb = (env) => {
  if (!env.DB) {
    throw Object.assign(new Error("D1 binding DB is not configured."), { status: 503 });
  }
  return env.DB;
};

const readJson = async (request) => {
  try {
    return await request.json();
  } catch {
    throw Object.assign(new Error("Invalid JSON body."), { status: 400 });
  }
};

const requireText = (value, field) => {
  const text = String(value || "").trim();
  if (!text) {
    throw Object.assign(new Error(`${field} is required.`), { status: 400 });
  }
  return text;
};

const normalizeSlug = (value) => {
  const slug = requireText(value, "tenant").toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{1,62}$/.test(slug)) {
    throw Object.assign(new Error("Tenant must be 2-63 lowercase letters, numbers, hyphens, or underscores."), {
      status: 400,
    });
  }
  return slug;
};

const faviconUrlForBookmark = (url) => {
  try {
    return `https://${new URL(url).hostname}/favicon.ico`;
  } catch {
    return "";
  }
};

const toId = (value) => {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw Object.assign(new Error("A valid id is required."), { status: 400 });
  }
  return id;
};

const requireRole = (value) => {
  const role = String(value || "admin").trim();
  if (!["admin", "editor"].includes(role)) {
    throw Object.assign(new Error("role must be admin or editor."), { status: 400 });
  }
  return role;
};

// Bearer tokens only. Cookie authentication was removed: the API is cross-origin,
// so the cookie was never sent by the site and only added CSRF surface.
const bearerToken = (request) => (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();

const rawRequestedTenantSlug = (request) => {
  const url = new URL(request.url);
  const value = url.searchParams.get("tenant") || request.headers.get("x-tenant-slug");
  return value ? normalizeSlug(value) : null;
};

const requestedTenantSlug = (request) => rawRequestedTenantSlug(request) || DEFAULT_TENANT;

const emptyNav = () => ({
  authenticated: false,
  tenant: null,
  data: [],
});

async function getTenantBySlug(db, slug) {
  const tenant = await db
    .prepare("SELECT id, slug, name, sort_order FROM tenants WHERE slug = ?")
    .bind(slug)
    .first();
  if (!tenant) {
    throw Object.assign(new Error("Tenant not found."), { status: 404 });
  }
  return tenant;
}

async function requireActor(request, env, db) {
  const token = bearerToken(request);
  if (!token) {
    throw Object.assign(new Error("Unauthorized"), { status: 401 });
  }

  const now = Date.now();
  const ip = await clientIp(request, env);
  const platformToken = env.ADMIN_TOKEN || "";
  const requestedSlug = rawRequestedTenantSlug(request);
  const tenantSlug = requestedSlug || DEFAULT_TENANT;
  const tokenHash = await hashToken(token);

  // One round trip: failed-attempt throttle state plus the credential lookup. The
  // plaintext comparison only matches rows not yet converted by the hash migration.
  const [failures, tokenRows] = await db.batch([
    authFailureStatement(db, ip, now),
    db.prepare(
      `SELECT tenant_tokens.id AS token_id, tenant_tokens.name AS token_name, tenant_tokens.role,
              tenant_tokens.token AS stored_token, tenant_tokens.kind, tenant_tokens.expires_at,
              tenant_tokens.last_used_at,
              tenants.id, tenants.slug, tenants.name, tenants.admin_token, tenants.sort_order
       FROM tenant_tokens
       JOIN tenants ON tenants.id = tenant_tokens.tenant_id
       WHERE tenant_tokens.token IN (?, ?)
       LIMIT 1`
    ).bind(tokenHash, token),
  ]);
  if (platformToken && await timingSafeEqual(token, platformToken)) {
    const tenant = await getTenantBySlug(db, tenantSlug);
    return { role: "platform", tenant };
  }

  const tokenRow = tokenRows.results?.[0];
  // Stored hashes are never accepted as credentials, even if a backup leaks.
  const usable = tokenRow
    && !token.startsWith(TOKEN_HASH_PREFIX)
    && (tokenRow.expires_at === null || tokenRow.expires_at > now);
  if (!usable) {
    // A shared relay IP must not let bad guesses lock out a valid credential.
    if (isThrottled(failures.results?.[0])) throw tooManyAuthFailures();
    await recordAuthFailure(db, ip, now);
    throw Object.assign(new Error("Unauthorized"), { status: 401 });
  }

  const legacyPlaintext = tokenRow.stored_token === token;
  if (legacyPlaintext) {
    await db.batch([
      db.prepare("UPDATE tenant_tokens SET token = ? WHERE id = ? AND token = ?").bind(tokenHash, tokenRow.token_id, token),
      db.prepare("UPDATE tenants SET admin_token = ? WHERE id = ? AND admin_token = ?").bind(tokenHash, tokenRow.id, token),
    ]);
  }
  if (shouldRenewSession(tokenRow, now)) {
    await db.prepare("UPDATE tenant_tokens SET expires_at = ?, last_used_at = ? WHERE id = ?")
      .bind(now + SESSION_LIFETIME_MS, now, tokenRow.token_id)
      .run();
  }

  // The original zhaotao administrator owns this installation. Only its
  // primary admin token receives platform access; extra account tokens do not.
  const isPrimaryPlatformAdmin = tokenRow.slug === DEFAULT_TENANT
    && tokenRow.role === "admin"
    && tokenRow.kind === "api"
    && (tokenRow.admin_token === tokenHash || tokenRow.admin_token === token);
  if (requestedSlug && requestedSlug !== tokenRow.slug && !isPrimaryPlatformAdmin) {
    throw Object.assign(new Error("Token does not belong to requested tenant."), { status: 403 });
  }
  const tenant = isPrimaryPlatformAdmin && requestedSlug && requestedSlug !== tokenRow.slug
    ? await getTenantBySlug(db, requestedSlug)
    : {
        id: tokenRow.id,
        slug: tokenRow.slug,
        name: tokenRow.name,
        sort_order: tokenRow.sort_order,
      };
  return {
    role: isPrimaryPlatformAdmin ? "platform" : tokenRow.role,
    token: { id: tokenRow.token_id, name: tokenRow.token_name, kind: tokenRow.kind },
    tenant,
  };
}

async function getOptionalActor(request, env, db) {
  try {
    return await requireActor(request, env, db);
  } catch (error) {
    if (error.status === 401) {
      return null;
    }
    throw error;
  }
}

function requireTenantAdmin(actor) {
  if (!["platform", "admin"].includes(actor.role)) {
    throw Object.assign(new Error("Tenant administrator token is required."), { status: 403 });
  }
}

function requirePlatformAdmin(actor) {
  if (actor.role !== "platform") {
    throw Object.assign(new Error("Platform administrator token is required."), { status: 403 });
  }
}

async function getNavForTenant(db, tenant) {
  const [{ results: categories }, { results: bookmarks }] = await db.batch([
    db.prepare("SELECT id, name AS category, icon, sort_order FROM categories WHERE tenant_id = ? AND deleted_at IS NULL ORDER BY sort_order, id")
      .bind(tenant.id),
    db.prepare(
      `SELECT id, tenant_id, category_id, title, url, icon_url, sort_order
       FROM bookmarks
       WHERE tenant_id = ? AND deleted_at IS NULL
       AND category_id IN (SELECT id FROM categories WHERE tenant_id = ? AND deleted_at IS NULL)
       ORDER BY category_id, sort_order, id`
    )
      .bind(tenant.id, tenant.id),
  ]);

  const bookmarksByCategory = new Map();
  for (const bookmark of bookmarks) {
    if (!bookmarksByCategory.has(bookmark.category_id)) {
      bookmarksByCategory.set(bookmark.category_id, []);
    }
    bookmarksByCategory.get(bookmark.category_id).push({
      id: bookmark.id,
      tenant_id: bookmark.tenant_id,
      category_id: bookmark.category_id,
      title: bookmark.title,
      url: bookmark.url,
      icon_url: bookmark.icon_url || faviconUrlForBookmark(bookmark.url),
      sort_order: bookmark.sort_order,
    });
  }

  return {
    authenticated: true,
    tenant: { id: tenant.id, slug: tenant.slug, name: tenant.name },
    data: categories.map((category) => ({
      id: category.id,
      category: category.category,
      icon: category.icon,
      sort_order: category.sort_order,
      links: bookmarksByCategory.get(category.id) || [],
    })),
  };
}

async function getNav(db, slug) {
  return getNavForTenant(db, await getTenantBySlug(db, slug));
}

async function listTenants(db) {
  // Credentials are never returned; Tokens are shown once when created or rotated.
  const { results } = await db
    .prepare(
      `SELECT tenants.id, tenants.slug, tenants.name, tenants.sort_order,
              tenants.created_at, tenants.updated_at,
              COALESCE(
                (SELECT role FROM tenant_tokens
                 WHERE tenant_tokens.tenant_id = tenants.id
                   AND tenant_tokens.token = tenants.admin_token
                 ORDER BY tenant_tokens.id
                 LIMIT 1),
                'admin'
              ) AS token_role
       FROM tenants
       ORDER BY tenants.sort_order, tenants.id`
    )
    .all();
  return results;
}

const tokenLabel = (name, role) => `${name} ${role === "admin" ? "管理员" : "编辑者"}`;

async function createTenant(db, body) {
  const slug = normalizeSlug(body.slug);
  const name = requireText(body.name || body.slug, "name");
  const tokenRole = requireRole(body.token_role || body.tokenRole || body.role);
  const sortOrder = Number.isInteger(body.sort_order) ? body.sort_order : Date.now();
  // Tokens are always generated server-side (256-bit); client-chosen values are ignored.
  const token = newToken();
  const tokenHash = await hashToken(token);
  const [result] = await db.batch([
    db.prepare("INSERT INTO tenants (slug, name, admin_token, sort_order) VALUES (?, ?, ?, ?)")
      .bind(slug, name, tokenHash, sortOrder),
    db.prepare("INSERT INTO tenant_tokens (tenant_id, name, token, role) SELECT id, ?, ?, ? FROM tenants WHERE slug = ?")
      .bind(tokenLabel(name, tokenRole), tokenHash, tokenRole, slug),
  ]);
  return { id: result.meta.last_row_id, slug, name, token };
}

async function updateTenant(db, id, body) {
  const slug = normalizeSlug(body.slug);
  const name = requireText(body.name || body.slug, "name");
  const tokenRole = requireRole(body.token_role || body.tokenRole || body.role);
  const existing = await db.prepare("SELECT admin_token FROM tenants WHERE id = ?").bind(id).first();
  if (!existing) {
    throw Object.assign(new Error("Tenant not found."), { status: 404 });
  }

  let token = null;
  let assignedToken = existing.admin_token;
  if (body.rotate_token === true) {
    token = newToken();
    assignedToken = await hashToken(token);
  }
  const tokenName = tokenLabel(name, tokenRole);
  // The credential and its tenant pointer must change in the same transaction.
  // A failed role update must never invalidate the old token without returning the new one.
  const [tenantUpdate] = await db.batch([
    db.prepare("UPDATE tenants SET slug = ?, name = ?, admin_token = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND admin_token = ?")
      .bind(slug, name, assignedToken, id, existing.admin_token),
    db.prepare("UPDATE tenant_tokens SET token = ?, name = ?, role = ?, updated_at = CURRENT_TIMESTAMP WHERE tenant_id = ? AND token = ? AND EXISTS (SELECT 1 FROM tenants WHERE id = ? AND admin_token = ?)")
      .bind(assignedToken, tokenName, tokenRole, id, existing.admin_token, id, assignedToken),
    db.prepare("INSERT INTO tenant_tokens (tenant_id, name, token, role) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM tenants WHERE id = ? AND admin_token = ?) AND NOT EXISTS (SELECT 1 FROM tenant_tokens WHERE tenant_id = ? AND token = ?)")
      .bind(id, tokenName, assignedToken, tokenRole, id, assignedToken, id, assignedToken),
  ]);
  if (!tenantUpdate.meta?.changes) {
    throw Object.assign(new Error("Tenant changed during update. Please reload and retry."), { status: 409 });
  }

  return token ? { id, slug, name, token } : { id, slug, name };
}

async function listTokens(db, actor) {
  const { results } = await db
    .prepare(
      `SELECT id, name, role, kind, expires_at, last_used_at, created_at, updated_at
       FROM tenant_tokens
       WHERE tenant_id = ? AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY id`
    )
    .bind(actor.tenant.id, Date.now())
    .all();
  return results.map((item) => ({ ...item, current: item.id === actor.token?.id }));
}

async function createToken(db, tenantId, body) {
  const name = requireText(body.name, "name").slice(0, 100);
  const role = requireRole(body.role || "editor");
  const token = newToken();
  const result = await db
    .prepare("INSERT INTO tenant_tokens (tenant_id, name, token, role) VALUES (?, ?, ?, ?)")
    .bind(tenantId, name, await hashToken(token), role)
    .run();
  return { id: result.meta.last_row_id, name, role, token };
}

async function updateCategory(db, tenantId, id, body) {
  const name = requireText(body.name || body.category, "name");
  const icon = requireText(body.icon || "book", "icon");
  await db
    .prepare("UPDATE categories SET name = ?, icon = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND tenant_id = ?")
    .bind(name, icon, id, tenantId)
    .run();
  return { id };
}

async function reorder(db, tenantId, table, ids, categoryId) {
  if (!Array.isArray(ids) || ids.some((id) => !Number.isInteger(Number(id)))) {
    throw Object.assign(new Error("ids must be an array of numeric ids."), { status: 400 });
  }

  if (table === "bookmarks") {
    const category = await db
      .prepare("SELECT id FROM categories WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL")
      .bind(categoryId, tenantId)
      .first();
    if (!category) {
      throw Object.assign(new Error("Category not found for tenant."), { status: 404 });
    }
  }

  const statements = ids.map((id, index) => {
    if (table === "bookmarks") {
      return db
        .prepare(
          `UPDATE bookmarks
           SET sort_order = ?, tenant_id = ?, category_id = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL`
        )
        .bind(index, tenantId, categoryId, Number(id), tenantId);
    }

    return db
      .prepare("UPDATE categories SET sort_order = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND tenant_id = ?")
      .bind(index, Number(id), tenantId);
  });

  if (statements.length) {
    await db.batch(statements);
  }

  return { ok: true };
}

export async function onRequest(context) {
  const { request, env } = context;
  const method = request.method.toUpperCase();
  const path = getPath(context).replace(/^\/+|\/+$/g, "");
  const parts = path.split("/").filter(Boolean);

  try {
    // Freeze every route during the final D1 export. Even GET auth requests can
    // renew sessions, so a write-only block would still permit database drift.
    if (env.MIGRATION_READ_ONLY === "true") {
      return json({ error: "服务正在迁移，请稍后重试。Service migration in progress." }, 503, { "retry-after": "120" });
    }
    const db = requireDb(env);

    if (method === "POST" && path === "auth/register") {
      const { token, tenant } = await register(request, env, db);
      return json({ token, nav: { ...await getNavForTenant(db, tenant), role: "editor" } }, 201);
    }

    if (method === "GET" && path === "nav") {
      const actor = await getOptionalActor(request, env, db);
      if (!actor) {
        return json(emptyNav());
      }
      const requestedSlug = rawRequestedTenantSlug(request);
      const nav = actor.role === "platform" && requestedSlug && requestedSlug !== actor.tenant.slug
        ? await getNav(db, requestedSlug)
        : await getNavForTenant(db, actor.tenant);
      return json({ ...nav, role: actor.role });
    }

    if (path === "health") {
      return json({ ok: true });
    }

    if (method === "GET" && path === "auth/session") {
      const actor = await requireActor(request, env, db);
      return json({
        role: actor.role,
        tenant: { id: actor.tenant.id, slug: actor.tenant.slug, name: actor.tenant.name },
      });
    }

    if (method === "POST" && path === "auth/token") {
      const body = await readJson(request);
      // Keep the original headers so throttling sees the real client address.
      const headers = new Headers(request.headers);
      headers.set("authorization", `Bearer ${requireText(body.token, "token")}`);
      const actor = await requireActor(new Request(request.url, { headers }), env, db);
      return json({
        role: actor.role,
        tenant: { id: actor.tenant.id, slug: actor.tenant.slug, name: actor.tenant.name },
      });
    }

    if (method === "POST" && path === "auth/logout") {
      // Signing out ends an expiring session server-side. Long-lived API Tokens
      // are revoked explicitly from the admin page instead.
      const actor = await getOptionalActor(request, env, db).catch(() => null);
      if (actor?.token?.kind === "session") {
        await db.prepare("DELETE FROM tenant_tokens WHERE id = ? AND kind = 'session'").bind(actor.token.id).run();
      }
      return json({ ok: true });
    }

    const identity = await identityRoutes(request, env, db, path, { getNavForTenant });
    if (identity) return json(identity.body, identity.status);

    const webhook = await billingWebhookRoute(request, env, path);
    if (webhook) return json(webhook.body, webhook.status);

    const actor = await requireActor(request, env, db);
    const tenantId = actor.tenant.id;
    const linked = await linkedIdentityRoutes(request, env, db, actor, path);
    if (linked) return json(linked.body, linked.status);
    const billing = await billingRoutes(request, env, actor, path);
    if (billing) return json(billing.body, billing.status);
    const pro = await proRoutes(request, env, actor, path);
    if (pro) return json(pro.body, pro.status);
    const backup = await backupRoutes(request, env, actor, path);
    if (backup) return json(backup.body, backup.status);
    const enhanced = await library(request, env, actor, path);
    if (enhanced) return json(enhanced.body, enhanced.status);

    if (method === "GET" && path === "tenants") {
      requirePlatformAdmin(actor);
      return json({ data: await listTenants(db) });
    }

    if (method === "POST" && path === "tenants") {
      requirePlatformAdmin(actor);
      return json(await createTenant(db, await readJson(request)), 201);
    }

    if (method === "PUT" && parts[0] === "tenants" && parts[1]) {
      requirePlatformAdmin(actor);
      const id = toId(parts[1]);
      return json(await updateTenant(db, id, await readJson(request)));
    }

    if (method === "DELETE" && parts[0] === "tenants" && parts[1]) {
      requirePlatformAdmin(actor);
      await db.prepare("DELETE FROM tenants WHERE id = ? AND slug <> ?").bind(toId(parts[1]), DEFAULT_TENANT).run();
      return json({ ok: true });
    }

    if (method === "GET" && path === "tokens") {
      requireTenantAdmin(actor);
      return json({ data: await listTokens(db, actor) });
    }

    if (method === "POST" && path === "tokens") {
      requireTenantAdmin(actor);
      return json(await createToken(db, tenantId, await readJson(request)), 201);
    }

    if (method === "DELETE" && parts[0] === "tokens" && parts[1]) {
      requireTenantAdmin(actor);
      await db.prepare("DELETE FROM tenant_tokens WHERE id = ? AND tenant_id = ?").bind(toId(parts[1]), tenantId).run();
      return json({ ok: true });
    }

    // POST/DELETE categories and POST/PUT/DELETE bookmarks are served by library.js.
    if (method === "PUT" && parts[0] === "categories" && parts[1]) {
      return json(await updateCategory(db, tenantId, toId(parts[1]), await readJson(request)));
    }

    if (method === "POST" && path === "reorder/categories") {
      const body = await readJson(request);
      return json(await reorder(db, tenantId, "categories", body.ids));
    }

    if (method === "POST" && path === "reorder/bookmarks") {
      const body = await readJson(request);
      return json(await reorder(db, tenantId, "bookmarks", body.ids, toId(body.category_id)));
    }

    return json({ error: "Not found" }, 404);
  } catch (error) {
    if (path === "auth/register" && !error.status) {
      console.error("registration failed", error);
      return json({ error: "注册暂未完成，请稍后使用同一注册凭据重试。" }, 500);
    }
    if (!error.status && /UNIQUE constraint failed/i.test(String(error.message))) {
      return json({ error: "数据已存在。Already exists." }, 409);
    }
    if (!error.status) {
      // Never expose database or runtime internals to clients.
      console.error("unhandled error", path, error);
      return json({ error: "服务器错误，请稍后重试。Server error, please retry." }, 500);
    }
    return json({ error: error.message || "Unexpected error" }, error.status);
  }
}

export default {
  async scheduled(event, env, ctx) {
    if (env.MIGRATION_READ_ONLY !== "true") ctx.waitUntil(scheduledBackup(env));
  },
  async fetch(request, env) {
    if (request.method.toUpperCase() === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\/?/, "").replace(/^\/+/, "");
    const response = await onRequest({
      request,
      env,
      params: { path },
    });

    return withCors(response, request, env);
  },
};
