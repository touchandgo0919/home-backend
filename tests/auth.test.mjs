import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { hashToken, TOKEN_HASH_PREFIX } from "../src/auth.js";
import { resetGoogleKeyCache } from "../src/google.js";

const b64u = (bytes) =>
  Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
const b64uJson = (value) => b64u(JSON.stringify(value));

async function makeGoogleEnv(env) {
  resetGoogleKeyCache();
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  env.GOOGLE_CLIENT_ID = "web-client.apps.googleusercontent.com,ext-client.apps.googleusercontent.com";
  env.GOOGLE_JWKS_FETCH = async () =>
    new Response(JSON.stringify({ keys: [{ ...publicJwk, kid: "test-key-1", alg: "RS256", use: "sig" }] }), {
      headers: { "cache-control": "max-age=3600" },
    });
  const signIdToken = async (claims = {}, header = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const encodedHeader = b64uJson({ alg: "RS256", kid: "test-key-1", typ: "JWT", ...header });
    const encodedPayload = b64uJson({
      iss: "https://accounts.google.com",
      aud: "web-client.apps.googleusercontent.com",
      sub: "google-user-1001",
      email: "user@example.com",
      email_verified: true,
      name: "Alice",
      iat: now - 5,
      exp: now + 300,
      ...claims,
    });
    const signingInput = `${encodedHeader}.${encodedPayload}`;
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      pair.privateKey,
      new TextEncoder().encode(signingInput)
    );
    return `${signingInput}.${b64u(new Uint8Array(signature))}`;
  };
  return { signIdToken };
}

test("tokens are hashed at rest, generated server-side, and never returned by GET /tenants", async () => {
  const { sql, call } = setup();
  // Legacy plaintext row is upgraded in place on first use.
  assert.equal((await call("auth/session", null, "existing-admin")).status, 200);
  const migrated = sql.prepare("SELECT token FROM tenant_tokens WHERE id = 1").get().token;
  assert.equal(migrated, await hashToken("existing-admin"));
  assert.equal(sql.prepare("SELECT admin_token FROM tenants WHERE id = 1").get().admin_token, migrated);

  // Stored hash value itself is rejected if presented as a bearer token.
  assert.equal((await call("auth/session", null, migrated)).status, 401);

  const created = await call(
    "tenants",
    { slug: "alice", name: "Alice", admin_token: "weak", token_role: "admin" },
    "existing-admin"
  );
  assert.equal(created.status, 201);
  assert.match(created.body.token, /^[a-f0-9]{64}$/);
  assert.equal(
    sql.prepare("SELECT admin_token FROM tenants WHERE id = ?").get(created.body.id).admin_token,
    await hashToken(created.body.token)
  );

  const list = await call("tenants", null, "existing-admin");
  assert.equal(list.status, 200);
  for (const tenant of list.body.data) {
    assert.equal("admin_token" in tenant, false);
    assert.equal("token" in tenant, false);
  }

  // Rotating a tenant token replaces the credential immediately.
  const rotated = await call(
    `tenants/${created.body.id}`,
    { slug: "alice", name: "Alice", token_role: "admin", rotate_token: true },
    "existing-admin",
    "PUT"
  );
  assert.equal(rotated.status, 200);
  assert.match(rotated.body.token, /^[a-f0-9]{64}$/);
  assert.notEqual(rotated.body.token, created.body.token);
  assert.equal((await call("auth/session", null, created.body.token)).status, 401);
  assert.equal((await call("auth/session", null, rotated.body.token)).status, 200);

  // Extra account tokens are also generated server-side and hashed at rest.
  const extra = await call("tokens", { name: "Laptop", role: "editor", token: "ignored" }, rotated.body.token);
  assert.equal(extra.status, 201);
  assert.match(extra.body.token, /^[a-f0-9]{64}$/);
  const storedExtra = sql.prepare("SELECT token FROM tenant_tokens WHERE id = ?").get(extra.body.id).token;
  assert.ok(storedExtra.startsWith(TOKEN_HASH_PREFIX));
});

test("failed attempts are limited without locking out valid credentials on a shared proxy IP", async () => {
  const { env, call } = setup();
  env.PROXY_SHARED_SECRET = "proxy-secret-value";
  for (let i = 0; i < 30; i += 1) {
    assert.equal((await call("auth/session", null, `wrong-${i}`, "GET", { "x-real-ip": "203.0.113.8" })).status, 401);
  }
  assert.equal((await call("auth/session", null, "existing-admin")).status, 200);
  assert.equal((await call("auth/session", null, "another-wrong")).status, 429);

  const forwarded = { "x-home-proxy-secret": "proxy-secret-value", "x-real-ip": "203.0.113.8" };
  for (let i = 0; i < 30; i += 1) {
    assert.equal((await call("auth/session", null, `bad-trusted-${i}`, "GET", forwarded)).status, 401);
  }
  assert.equal((await call("auth/session", null, "existing-admin", "GET", forwarded)).status, 200);
  assert.equal((await call("auth/session", null, "another-wrong", "GET", forwarded)).status, 429);
});

test("migration freeze blocks reads and writes before database access", async () => {
  const { sql, env, call } = setup();
  env.MIGRATION_READ_ONLY = "true";
  assert.equal((await call("nav")).status, 503);
  assert.equal((await call("auth/session", null, "existing-admin")).status, 503);
  assert.equal((await call("auth/register", { name: "New", registration_key: "a".repeat(64) })).status, 503);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM tenants").get().n, 1);
});

test("tenant creation and token rotation roll back when credential updates fail", async () => {
  const first = setup();
  first.sql.exec("CREATE TRIGGER reject_new_token BEFORE INSERT ON tenant_tokens BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;");
  assert.equal((await first.call("tenants", { slug: "alice", name: "Alice", token_role: "editor" }, "platform-test-token")).status, 500);
  assert.equal(first.sql.prepare("SELECT COUNT(*) AS n FROM tenants").get().n, 1);

  const second = setup();
  second.sql.exec("CREATE TRIGGER reject_role_update BEFORE UPDATE OF role ON tenant_tokens BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;");
  const before = second.sql.prepare("SELECT admin_token FROM tenants WHERE id = 1").get().admin_token;
  assert.equal((await second.call("tenants/1", { slug: "zhaotao", name: "zhaotao", token_role: "admin", rotate_token: true }, "platform-test-token", "PUT")).status, 500);
  assert.equal(second.sql.prepare("SELECT admin_token FROM tenants WHERE id = 1").get().admin_token, before);
  assert.equal((await second.call("auth/session", null, "existing-admin")).status, 200);
});

test("Google sign-in verifies JWTs, provisions an isolated account, and supports linking and logout", async () => {
  const { sql, env, call } = setup();
  const { signIdToken } = await makeGoogleEnv(env);

  // Reject wrong audience, wrong issuer, expired token, and tampered signature.
  assert.equal((await call("auth/google", { credential: await signIdToken({ aud: "other" }) })).status, 401);
  assert.equal((await call("auth/google", { credential: await signIdToken({ iss: "https://evil.example" }) })).status, 401);
  assert.equal((await call("auth/google", { credential: await signIdToken({ exp: 100 }) })).status, 401);
  const validJwt = await signIdToken({ nonce: "n-1" });
  assert.equal((await call("auth/google", { credential: `${validJwt}tamper`, nonce: "n-1" })).status, 401);
  assert.equal((await call("auth/google", { credential: validJwt, nonce: "wrong-nonce" })).status, 401);

  // First login creates an isolated editor account and issues a session token.
  const first = await call("auth/google", { credential: validJwt, nonce: "n-1" });
  assert.equal(first.status, 201);
  assert.equal(first.body.created, true);
  assert.match(first.body.token, /^[a-f0-9]{64}$/);
  assert.equal(first.body.nav.role, "editor");

  // Second login with the same Google subject reuses the account.
  const second = await call("auth/google", { credential: await signIdToken() });
  assert.equal(second.status, 200);
  assert.equal(second.body.created, false);
  assert.equal(second.body.nav.tenant.id, first.body.nav.tenant.id);

  // Signing out revokes the session token on the server.
  assert.equal((await call("auth/session", null, first.body.token)).status, 200);
  assert.equal((await call("auth/logout", {}, first.body.token)).status, 200);
  assert.equal((await call("auth/session", null, first.body.token)).status, 401);

  // Linking a second Google identity to an existing account requires an authenticated token
  // and unlinking revokes sessions issued through that identity.
  const linkJwt = await signIdToken({ sub: "google-user-2002", email: "owner@example.com" });
  assert.equal((await call("auth/google/link", { credential: linkJwt }, "platform-test-token")).status, 403);
  const linked = await call("auth/google/link", { credential: linkJwt }, "existing-admin");
  assert.equal(linked.status, 201);

  // Another tenant cannot claim an already linked Google account.
  assert.equal((await call("auth/google/link", { credential: linkJwt }, second.body.token)).status, 409);

  const ownerLogin = await call("auth/google", { credential: linkJwt });
  assert.equal(ownerLogin.status, 200);
  assert.equal(ownerLogin.body.nav.tenant.slug, "zhaotao");
  assert.equal(ownerLogin.body.nav.role, "admin");
  assert.equal((await call("tenants", null, ownerLogin.body.token)).status, 403);

  const unlinked = await call(`auth/identities/${linked.body.id}`, null, "existing-admin", "DELETE");
  assert.equal(unlinked.status, 200);
  assert.equal((await call("auth/session", null, ownerLogin.body.token)).status, 401);

  // Expired session tokens are rejected.
  sql.prepare("UPDATE tenant_tokens SET expires_at = ? WHERE tenant_id = ?").run(Date.now() - 1000, first.body.nav.tenant.id);
  assert.equal((await call("auth/session", null, second.body.token)).status, 401);
});

test("unexpected database errors do not leak SQL details to clients", async () => {
  const { sql, call } = setup();
  sql.exec("CREATE TRIGGER boom BEFORE INSERT ON categories BEGIN SELECT RAISE(ABORT, 'secret_sql_detail'); END;");
  const res = await call("categories", { name: "Trigger" }, "existing-admin");
  assert.equal(res.status, 500);
  assert.equal(/secret_sql_detail/.test(res.body.error), false);
});
