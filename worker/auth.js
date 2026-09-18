// Authentication for the Workers runtime.
//
// Passwords use PBKDF2 via Web Crypto — Node's scrypt does not exist here.
// Sessions are DB-backed (the same app_sessions table and token-lookup
// design as src/auth.js) rather than a signed stateless cookie: a Worker
// isolate has no shared memory to keep an in-memory Map in anyway, so the
// DB round-trip this needs is no real cost, and it buys server-side revoke
// (logout actually invalidates the token) and the "remember me" duration
// choice, neither of which a stateless cookie can do.

const SESSION_COOKIE = 'monsys_session';
const REMEMBERED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const UNREMEMBERED_TTL_MS = 24 * 60 * 60 * 1000;
const PBKDF2_ITERATIONS = 100000;

const encoder = new TextEncoder();

function toHex(buffer) {
  return [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function randomToken(bytes = 32) {
  return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function hashPassword(password, existingSaltHex) {
  const salt = existingSaltHex
    ? Uint8Array.from(existingSaltHex.match(/.{2}/g).map(h => parseInt(h, 16)))
    : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    key,
    256
  );
  return { salt: toHex(salt), hash: toHex(bits) };
}

export async function verifyPassword(password, saltHex, expectedHashHex) {
  if (!saltHex || !expectedHashHex) return false;
  const { hash } = await hashPassword(password, saltHex);
  if (hash.length !== expectedHashHex.length) return false;
  let diff = 0;
  for (let i = 0; i < hash.length; i++) diff |= hash.charCodeAt(i) ^ expectedHashHex.charCodeAt(i);
  return diff === 0;
}

export function randomPassword(length = 14) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return [...bytes].map(b => alphabet[b % alphabet.length]).join('');
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  header.split(';').forEach(pair => {
    const idx = pair.indexOf('=');
    if (idx === -1) return;
    const k = pair.slice(0, idx).trim();
    const v = pair.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  });
  return out;
}

// Resolves the signed-in user (if any) for one request. Returns
// { user, sessionToken } — user is null when there's no valid session.
export async function readSessionUser(request, store) {
  const token = parseCookies(request.headers.get('cookie'))[SESSION_COOKIE];
  if (!token) return { user: null, sessionToken: null };
  const session = await store.getDbSession(token);
  if (!session || session.expiresAt <= Date.now()) {
    if (token) await store.deleteDbSession(token);
    return { user: null, sessionToken: null };
  }
  const user = await store.findUserById(session.userId);
  if (!user) {
    await store.deleteDbSession(token);
    return { user: null, sessionToken: null };
  }
  return { user, sessionToken: token };
}

// remember: the login screen's checkbox. Signup and any caller that omits
// it gets a persistent session — a brand-new account has no reason to be
// logged back out the same day.
export async function createSessionCookie(store, userId, remember) {
  const remembered = remember !== false;
  const ttl = remembered ? REMEMBERED_TTL_MS : UNREMEMBERED_TTL_MS;
  const token = randomToken();
  await store.createDbSession(token, userId, Date.now() + ttl);
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax` +
    (remembered ? `; Max-Age=${Math.floor(ttl / 1000)}` : '');
}

export async function clearSessionCookie(store, sessionToken) {
  if (sessionToken) await store.deleteDbSession(sessionToken);
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

// `bucket` keeps sign-in and sign-up counted separately, matching src/auth.js.
// Kept in a module-level Map: an isolate can serve several requests before
// Cloudflare recycles it, so this still meaningfully throttles a burst from
// the same isolate even though it isn't durable across isolates.
const loginAttempts = new Map();
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX = 8;

export function checkRateLimit(ip, bucket, max) {
  const key = (bucket || 'login') + ':' + ip;
  const now = Date.now();
  const rec = loginAttempts.get(key);
  if (!rec || rec.resetAt < now) {
    loginAttempts.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return true;
  }
  rec.count++;
  return rec.count <= (max || RATE_LIMIT_MAX);
}
