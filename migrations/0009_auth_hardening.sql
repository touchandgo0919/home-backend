-- Additive auth hardening: expiring session tokens, failed-auth throttling and
-- external sign-in identities. Existing rows and Tokens are preserved.
-- Plaintext Tokens are converted to SHA-256 hashes by scripts/hash-legacy-tokens.mjs
-- (and lazily by the Worker on first use), because D1 SQL has no SHA-256 function.
ALTER TABLE tenant_tokens ADD COLUMN kind TEXT NOT NULL DEFAULT 'api' CHECK (kind IN ('api', 'session'));
ALTER TABLE tenant_tokens ADD COLUMN expires_at INTEGER;
ALTER TABLE tenant_tokens ADD COLUMN last_used_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_tenant_tokens_expiry ON tenant_tokens(kind, expires_at);

CREATE TABLE IF NOT EXISTS auth_failures (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_identities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL CHECK (provider IN ('google')),
  subject TEXT NOT NULL,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'editor' CHECK (role IN ('admin', 'editor')),
  email TEXT,
  created_at INTEGER NOT NULL,
  last_login_at INTEGER,
  UNIQUE (provider, subject)
);
CREATE INDEX IF NOT EXISTS idx_user_identities_tenant ON user_identities(tenant_id, id);
-- Sessions issued through an identity end when that identity is unlinked.
ALTER TABLE tenant_tokens ADD COLUMN identity_id INTEGER REFERENCES user_identities(id) ON DELETE CASCADE;
