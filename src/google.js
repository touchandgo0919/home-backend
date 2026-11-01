// Google Sign-In: verify Google-issued ID tokens with WebCrypto (no dependencies).
const JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);
const CLOCK_SKEW_SECONDS = 60;
let jwksCache = { keys: null, expiresAt: 0 };

const invalid = (message = "Google 登录验证失败，请重试。Google sign-in could not be verified.", status = 401) =>
  Object.assign(new Error(message), { status });

export function googleClientIds(env) {
  return String(env.GOOGLE_CLIENT_ID || "").split(",").map((item) => item.trim()).filter(Boolean);
}

function base64UrlBytes(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

const base64UrlJson = (value) => JSON.parse(new TextDecoder().decode(base64UrlBytes(value)));

async function googleKeys(env, now) {
  if (jwksCache.keys && jwksCache.expiresAt > now) return jwksCache.keys;
  const response = await (env.GOOGLE_JWKS_FETCH || fetch)(JWKS_URL);
  if (!response.ok) throw invalid("Google 登录暂不可用，请稍后重试。", 503);
  const body = await response.json();
  const maxAge = Number(/max-age=(\d+)/.exec(response.headers.get("cache-control") || "")?.[1] || 3600);
  jwksCache = { keys: Array.isArray(body.keys) ? body.keys : [], expiresAt: now + Math.min(maxAge, 86400) * 1000 };
  return jwksCache.keys;
}

export function resetGoogleKeyCache() {
  jwksCache = { keys: null, expiresAt: 0 };
}

export async function verifyGoogleIdToken(credential, env, now = Date.now()) {
  const audiences = googleClientIds(env);
  if (!audiences.length) throw invalid("Google 登录未启用。Google sign-in is not enabled.", 503);
  if (typeof credential !== "string" || credential.length > 8192) throw invalid();
  const parts = credential.split(".");
  if (parts.length !== 3) throw invalid();

  let header;
  let payload;
  try {
    header = base64UrlJson(parts[0]);
    payload = base64UrlJson(parts[1]);
  } catch {
    throw invalid();
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string") throw invalid();

  const jwk = (await googleKeys(env, now)).find((key) => key.kid === header.kid && key.kty === "RSA");
  if (!jwk) throw invalid();
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const verified = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    base64UrlBytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  );
  if (!verified) throw invalid();

  const seconds = Math.floor(now / 1000);
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!ISSUERS.has(payload.iss)) throw invalid();
  if (!aud.some((value) => audiences.includes(value))) throw invalid();
  if (Array.isArray(payload.aud) && payload.aud.length > 1 && !audiences.includes(payload.azp)) throw invalid();
  if (!Number.isFinite(payload.exp) || payload.exp + CLOCK_SKEW_SECONDS < seconds) throw invalid();
  if (Number.isFinite(payload.iat) && payload.iat - CLOCK_SKEW_SECONDS > seconds) throw invalid();
  if (typeof payload.sub !== "string" || !/^[0-9A-Za-z_-]{1,255}$/.test(payload.sub)) throw invalid();

  return {
    subject: payload.sub,
    email: payload.email_verified === true && typeof payload.email === "string" ? payload.email.slice(0, 320) : null,
    name: typeof payload.name === "string" ? payload.name.trim() : "",
    nonce: typeof payload.nonce === "string" ? payload.nonce : null,
  };
}
