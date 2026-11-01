// Credential helpers. Tokens are bearer secrets: only their SHA-256 hash is stored.
export const TOKEN_HASH_PREFIX = "sha256:";
export const SESSION_LIFETIME_MS = 90 * 86400000;
const SESSION_RENEW_AFTER_MS = 86400000;
const AUTH_FAILURE_WINDOW_MS = 10 * 60000;
const AUTH_FAILURE_LIMIT = 30;

const encoder = new TextEncoder();
const hex = (buffer) => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

export async function hashToken(token) {
  return TOKEN_HASH_PREFIX + hex(await crypto.subtle.digest("SHA-256", encoder.encode(token)));
}

export function newToken() {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}

export async function timingSafeEqual(a, b) {
  // Compare fixed-length digests so neither length nor content leaks via timing.
  const [x, y] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(String(a))),
    crypto.subtle.digest("SHA-256", encoder.encode(String(b))),
  ]);
  const left = new Uint8Array(x);
  const right = new Uint8Array(y);
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) diff |= left[index] ^ right[index];
  return diff === 0;
}

// The Aliyun proxy forwards every user from one address. Trust its X-Real-IP only
// when the request carries the shared proxy secret; otherwise use Cloudflare's peer IP.
export async function clientIp(request, env) {
  const secret = env.PROXY_SHARED_SECRET || "";
  const presented = request.headers.get("x-home-proxy-secret") || "";
  const realIp = request.headers.get("x-real-ip") || "";
  if (secret && presented && realIp && await timingSafeEqual(presented, secret)) return realIp;
  return request.headers.get("cf-connecting-ip") || "unknown";
}

const failureKey = (ip, now) => `${ip}:${Math.floor(now / AUTH_FAILURE_WINDOW_MS)}`;

export const tooManyAuthFailures = () =>
  Object.assign(new Error("登录尝试过于频繁，请稍后再试。Too many sign-in attempts. Try again later."), { status: 429 });

export function authFailureStatement(db, ip, now) {
  return db.prepare("SELECT count FROM auth_failures WHERE key = ? AND expires_at > ?").bind(failureKey(ip, now), now);
}

export function isThrottled(row) {
  return Boolean(row && row.count >= AUTH_FAILURE_LIMIT);
}

export async function recordAuthFailure(db, ip, now) {
  await db
    .prepare(
      `INSERT INTO auth_failures (key, count, expires_at) VALUES (?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET count = count + 1`
    )
    .bind(failureKey(ip, now), now + AUTH_FAILURE_WINDOW_MS)
    .run();
}

export function shouldRenewSession(row, now) {
  return row.kind === "session" && (!row.last_used_at || row.last_used_at < now - SESSION_RENEW_AFTER_MS);
}

export async function issueSessionToken(db, tenantId, role, name, identityId = null, now = Date.now()) {
  const token = newToken();
  const expiresAt = now + SESSION_LIFETIME_MS;
  await db
    .prepare(
      `INSERT INTO tenant_tokens (tenant_id, name, token, role, kind, expires_at, last_used_at, identity_id)
       VALUES (?, ?, ?, ?, 'session', ?, ?, ?)`
    )
    .bind(tenantId, name.slice(0, 100), await hashToken(token), role, expiresAt, now, identityId)
    .run();
  return { token, expires_at: expiresAt };
}
