'use strict';
const crypto = require('crypto');

const SESSION_COOKIE = 'monsys_session';
// "Remember me" checked: a persistent cookie, 30 days either way. Unchecked:
// a session cookie (no Max-Age, so the browser drops it when it's closed),
// with a short server-side expiry underneath as a safety net for browsers
// that restore tabs across a close instead of actually ending the session.
const REMEMBERED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const UNREMEMBERED_TTL_MS = 24 * 60 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX = 8;

const loginAttempts = new Map(); // ip -> { count, resetAt }

// Password-reset codes, delivered over Telegram and/or email. In-memory and
// short-lived, same pattern as sessions — a restart simply invalidates any
// code in flight, which is fine at 15 minutes.
const RESET_CODE_TTL_MS = 2 * 60 * 1000;
const resetCodesByCode = new Map(); // code -> { userId, expiresAt }
const resetCodesByUser = new Map(); // userId -> code (so a new request retires the old one)

// Email-verification links. Longer-lived than a reset code since nobody
// checks their inbox within 15 minutes of signing up, but the same
// in-memory, restart-clears-it design — worst case someone re-requests one.
const VERIFY_TOKEN_TTL_MS = 48 * 60 * 60 * 1000;
const verifyTokensByToken = new Map(); // token -> { userId, expiresAt }
const verifyTokensByUser = new Map(); // userId -> token

let storeRef = null;

function hashPassword(password, existingSalt) {
  const salt = existingSalt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, hash) {
  if (!salt || !hash) return false;
  const test = crypto.scryptSync(password, salt, 64).toString('hex');
  const a = Buffer.from(test, 'hex');
  const b = Buffer.from(hash, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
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

async function cookieMiddleware(req, res, next) {
  try {
    req.cookies = parseCookies(req.headers.cookie);
    const token = req.cookies[SESSION_COOKIE];
    const session = token ? await storeRef.getDbSession(token) : null;
    if (session && session.expiresAt > Date.now()) {
      req.user = await storeRef.findUserById(session.userId);
      req.sessionToken = token;
      if (!req.user) await storeRef.deleteDbSession(token); // account deleted mid-session
    } else {
      if (token) await storeRef.deleteDbSession(token);
      req.user = null;
    }
    next();
  } catch (err) {
    next(err);
  }
}

// Persisted in Postgres rather than kept in the process's memory — a
// restart (deploy, crash, this dev server reloading) no longer signs
// everyone out, which an in-memory Map could never survive.
// remember is the login screen's "remember me" checkbox; signup and any
// caller that doesn't pass it defaults to true (a brand-new account signing
// in for the first time has no reason to be logged back out same-day).
async function createSession(res, userId, remember) {
  const token = crypto.randomBytes(32).toString('hex');
  const remembered = remember !== false;
  const ttl = remembered ? REMEMBERED_TTL_MS : UNREMEMBERED_TTL_MS;
  const expiresAt = Date.now() + ttl;
  await storeRef.createDbSession(token, userId, expiresAt);
  const cookie = `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax` +
    (remembered ? `; Max-Age=${Math.floor(ttl / 1000)}` : '');
  res.setHeader('Set-Cookie', cookie);
}

async function destroySession(req, res) {
  if (req.sessionToken) await storeRef.deleteDbSession(req.sessionToken);
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
  next();
}

// `bucket` keeps sign-in and sign-up counted separately, so someone failing a
// password does not lock themselves out of creating an account, and vice versa.
function checkRateLimit(ip, bucket, max) {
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

// There is no bootstrap admin any more: anyone can create their own account
// from the sign-up screen, and each account only ever sees its own data.
async function init(store) {
  storeRef = store;
}

function createResetCode(userId) {
  const old = resetCodesByUser.get(userId);
  if (old) resetCodesByCode.delete(old);
  let code;
  do {
    code = String(crypto.randomInt(100000, 1000000));
  } while (resetCodesByCode.has(code));
  const expiresAt = Date.now() + RESET_CODE_TTL_MS;
  resetCodesByCode.set(code, { userId, expiresAt });
  resetCodesByUser.set(userId, code);
  return { code, expiresAt };
}

// One-time: a valid code is consumed whether or not the caller goes on to
// actually reset the password, so a leaked code cannot be replayed.
// A non-destructive check, so the UI can confirm "that code is right" before
// asking for a new password, without burning the code on a step that isn't
// final yet — only consumeResetCode (used when the password is actually set)
// deletes it.
function peekResetCode(code) {
  const rec = resetCodesByCode.get(code);
  if (!rec || rec.expiresAt < Date.now()) return null;
  return rec.userId;
}

function consumeResetCode(code) {
  const rec = resetCodesByCode.get(code);
  resetCodesByCode.delete(code);
  if (!rec) return null;
  if (resetCodesByUser.get(rec.userId) === code) resetCodesByUser.delete(rec.userId);
  if (rec.expiresAt < Date.now()) return null;
  return rec.userId;
}

function createVerifyToken(userId) {
  const old = verifyTokensByUser.get(userId);
  if (old) verifyTokensByToken.delete(old);
  const token = crypto.randomBytes(24).toString('base64url');
  verifyTokensByToken.set(token, { userId, expiresAt: Date.now() + VERIFY_TOKEN_TTL_MS });
  verifyTokensByUser.set(userId, token);
  return token;
}

// Verification is allowed to be checked without being consumed (clicking the
// link twice, or a mail client that pre-fetches it, shouldn't error out) —
// callers pass consume:false for a peek and true to actually confirm it.
function readVerifyToken(token, consume) {
  const rec = verifyTokensByToken.get(token);
  if (!rec || rec.expiresAt < Date.now()) return null;
  if (consume) {
    verifyTokensByToken.delete(token);
    if (verifyTokensByUser.get(rec.userId) === token) verifyTokensByUser.delete(rec.userId);
  }
  return rec.userId;
}

module.exports = {
  init,
  cookieMiddleware,
  createSession,
  destroySession,
  requireAuth,
  requireAdmin,
  hashPassword,
  verifyPassword,
  checkRateLimit,
  createResetCode,
  peekResetCode,
  consumeResetCode,
  createVerifyToken,
  readVerifyToken
};
