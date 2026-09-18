'use strict';
const crypto = require('crypto');
const express = require('express');
const { config } = require('./config');
const { performCheck, buildDailyReport } = require('./checker');
const telegram = require('./telegram');
const email = require('./email');
const agent = require('./agent');

// Team members are deliberately never told *where* a node lives — no URL,
// host or port. That is enforced here, on the way out of the server, so it
// holds even if someone calls the API directly instead of using the UI.
function sanitizeNode(node, isOwner, uptime7, uptime30) {
  const base = {
    id: node.id,
    siteId: node.siteId,
    name: node.name,
    kind: node.kind,
    monitorType: node.monitor ? node.monitor.type : 'manual',
    status: node.status,
    lastLatencyMs: node.lastLatencyMs,
    lastCheckAt: node.lastCheckAt,
    lastChangeAt: node.lastChangeAt,
    lastError: node.lastError,
    uptime7d: uptime7 == null ? null : uptime7,
    uptime30d: uptime30 == null ? null : uptime30,
    createdAt: node.createdAt
  };
  if (isOwner) {
    base.monitor = node.monitor;
    base.manualStatus = node.manualStatus;
    base.thresholds = node.thresholds;
  }
  return base;
}

// Wraps an async route so a rejected promise becomes a normal error response
// instead of an unhandled rejection that silently kills the request.
function wrap(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    role: user.role,
    createdAt: user.createdAt,
    mustChangePassword: !!user.mustChangePassword,
    emailVerified: !!user.emailVerified
  };
}

// Fires a verification email without making the caller wait on it — signup
// must never hang (or fail) just because the mail provider is slow or down.
function sendVerificationInBackground(auth, userId, emailAddress) {
  if (!email.isConfigured() || !emailAddress) return;
  const token = auth.createVerifyToken(userId);
  const verifyUrl = (config.publicUrl || '') + '/api/verify-email?token=' + encodeURIComponent(token);
  email.sendVerificationEmail(emailAddress, verifyUrl).catch(() => {});
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function createApiRouter(store, auth) {
  const router = express.Router();

  // --- Machine access (n8n) ----------------------------------------------
  // A read-only snapshot for automation — the n8n daily-report, MCP-server,
  // watchdog and heartbeat workflows all read from here. Guarded by its own
  // bearer token, not a session, and deliberately scoped to one configured
  // account rather than every account on the platform.
  router.get('/agent/context', wrap(async (req, res) => {
    const expected = String(config.agentToken || '').trim();
    if (!expected) return res.status(503).json({ error: 'Agent access is not configured' });
    const supplied = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (supplied !== expected) return res.status(401).json({ error: 'Invalid agent token' });

    const owner = await store.findUserByEmail(config.agentOwnerEmail);
    if (!owner) return res.status(503).json({ error: 'Agent owner account is not configured' });
    const ownerId = owner.ownerId;

    const today = new Date().toISOString().slice(0, 10);
    const [sites, nodes, events, report] = await Promise.all([
      store.listSites(ownerId),
      store.listNodes(ownerId),
      store.listEvents(ownerId, 60),
      buildDailyReport(store, ownerId, today)
    ]);
    const siteName = Object.fromEntries(sites.map(s => [s.id, s.name]));
    res.json({
      generatedAt: new Date().toISOString(),
      sites: sites.map(s => ({ id: s.id, name: s.name })),
      nodes: nodes.map(n => ({
        name: n.name,
        site: siteName[n.siteId] || null,
        kind: n.kind,
        checkType: n.monitor ? n.monitor.type : 'manual',
        status: n.status,
        latencyMs: n.lastLatencyMs,
        lastResult: n.lastError,
        lastCheckAt: n.lastCheckAt
      })),
      recentEvents: events.map(e => ({
        at: new Date(e.at).toISOString(),
        severity: e.severity,
        site: siteName[e.siteId] || null,
        message: e.message,
        acknowledged: e.ack
      })),
      today: { date: report.date, kpis: report.kpis, perNode: report.perNode, summary: report.summary }
    });
  }));

  // --- Account creation -------------------------------------------------
  // Anyone can open an account; it starts completely empty and can only ever
  // see its own sites, nodes, events and reports.
  router.post('/register', wrap(async (req, res) => {
    if (!auth.checkRateLimit(req.ip, 'register', 5)) {
      return res.status(429).json({ error: 'Too many sign-up attempts, try again later' });
    }
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    const password = String((req.body && req.body.password) || '');
    const displayName = String((req.body && req.body.name) || '').trim();

    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });
    if (!displayName) return res.status(400).json({ error: 'Your name is required' });
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });

    if (await store.findUserByEmail(email)) {
      return res.status(409).json({ error: 'An account with that email already exists' });
    }

    // username stays unique and non-null for the existing schema; the email is
    // what people actually sign in with. The name is now required, so this is
    // just a fallback for accounts created before that rule existed.
    let username = displayName || email.split('@')[0];
    if (await store.findUserByUsername(username)) {
      username = username + '-' + crypto.randomBytes(3).toString('hex');
    }

    const { salt, hash } = auth.hashPassword(password);
    const user = await store.addUser({
      username,
      email,
      salt,
      hash,
      role: 'admin', // owner of their own account
      mustChangePassword: false
    });
    await store.loadSettings(user.ownerId); // materialise their default settings
    sendVerificationInBackground(auth, user.id, email);
    await auth.createSession(res, user.id);
    res.json({ ok: true, user: publicUser(user) });
  }));

  // Re-sends the verification email to the signed-in user's current address
  // — the only path that needs auth, since a brand-new signup already gets
  // one automatically and a changed email gets one from PATCH /account.
  router.post('/account/resend-verification', auth.requireAuth, wrap(async (req, res) => {
    if (!email.isConfigured()) return res.status(503).json({ error: 'Email is not set up on this server yet' });
    if (req.user.emailVerified) return res.json({ ok: true, alreadyVerified: true });
    if (!auth.checkRateLimit(req.ip, 'resend-verify', 5)) {
      return res.status(429).json({ error: 'Too many requests, try again later' });
    }
    sendVerificationInBackground(auth, req.user.id, req.user.email);
    res.json({ ok: true });
  }));

  // Public: the token itself is the credential (it was only ever mailed to
  // the address being confirmed), so this needs no session. Redirects back
  // into the app rather than returning JSON, since it's reached by clicking
  // a link in an email client, not by the SPA's own fetch calls.
  router.get('/verify-email', wrap(async (req, res) => {
    const userId = auth.readVerifyToken(String(req.query.token || ''), true);
    if (!userId) return res.redirect('/?verify=expired');
    await store.updateUser(userId, { emailVerified: true });
    res.redirect('/?verify=ok');
  }));

  // The reset code travels over Telegram and/or email, whichever the account
  // has available — reusing the same connection Settings already offers for
  // alerts, plus email once a provider is configured. The response is
  // deliberately identical no matter which channels fired (or whether the
  // account exists at all), so this endpoint can't be used to probe which
  // emails have accounts.
  // Step 1: does an account exist for this email? The user explicitly chose
  // to reveal this (2026-09-07) — trading the usual anti-enumeration
  // generic-response pattern for a clearer sign-up flow. Telegram still gets
  // the code silently in the background if connected; the UI only ever talks
  // about email.
  router.post('/forgot-password', wrap(async (req, res) => {
    if (!auth.checkRateLimit(req.ip, 'forgot', 5)) {
      return res.status(429).json({ error: 'Too many attempts, try again later' });
    }
    const loginEmail = String((req.body && req.body.email) || '').trim().toLowerCase();
    if (!EMAIL_RE.test(loginEmail)) return res.status(400).json({ error: 'Enter a valid email address' });

    const user = await store.findUserByEmail(loginEmail);
    if (!user) return res.status(404).json({ error: 'No account found with that email' });

    const settings = await store.loadSettings(user.ownerId);
    const chatId = settings.notifications && settings.notifications.telegramChatId;
    const canTelegram = chatId && telegram.isConfigured();
    const canEmail = email.isConfigured();
    if (!canEmail) {
      // Email is the only channel the UI advertises now — no email provider
      // means there is nothing this endpoint can actually do for them.
      return res.status(503).json({ error: 'Email is not set up on this server yet — ask whoever manages it to reset your password directly' });
    }

    const { code } = auth.createResetCode(user.id);
    await Promise.all([
      email.sendPasswordResetCode(user.email, code),
      canTelegram ? telegram.send(
        chatId,
        '🔑 <b>MonSys password reset code:</b> ' + code + '\nIgnore this if you did not request it.'
      ) : Promise.resolve()
    ]);
    res.json({ ok: true });
  }));

  // Step 2: check the code by itself, before asking for a new password —
  // lets the UI say "that code is wrong" immediately rather than only after
  // the person has also typed a new password.
  router.post('/verify-reset-code', wrap(async (req, res) => {
    if (!auth.checkRateLimit(req.ip, 'reset-verify', 10)) {
      return res.status(429).json({ error: 'Too many attempts, try again later' });
    }
    const code = String((req.body && req.body.code) || '').trim();
    if (!code) return res.status(400).json({ error: 'Enter the code' });
    if (!auth.peekResetCode(code)) {
      return res.status(400).json({ error: 'That code is incorrect or has expired' });
    }
    res.json({ ok: true });
  }));

  router.post('/reset-password', wrap(async (req, res) => {
    if (!auth.checkRateLimit(req.ip, 'reset', 10)) {
      return res.status(429).json({ error: 'Too many attempts, try again later' });
    }
    const code = String((req.body && req.body.code) || '').trim();
    const newPassword = String((req.body && req.body.newPassword) || '');
    if (!code || newPassword.length < 8) {
      return res.status(400).json({ error: 'A valid code and a password of at least 8 characters are required' });
    }
    const userId = auth.consumeResetCode(code);
    if (!userId) return res.status(400).json({ error: 'That code is invalid or has expired — request a new one' });
    const { salt, hash } = auth.hashPassword(newPassword);
    await store.updateUser(userId, { salt, hash, mustChangePassword: false });
    res.json({ ok: true });
  }));

  router.post('/login', wrap(async (req, res) => {
    if (!auth.checkRateLimit(req.ip, 'login')) {
      return res.status(429).json({ error: 'Too many login attempts, try again later' });
    }
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    const password = (req.body && req.body.password) || '';
    if (!email || !password) return res.status(400).json({ error: 'Email and password are required' });
    const user = await store.findUserByEmail(email);
    if (!user || !auth.verifyPassword(password, user.salt, user.hash)) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    await auth.createSession(res, user.id, !!(req.body && req.body.remember));
    res.json({ ok: true, user: publicUser(user) });
  }));

  router.post('/logout', wrap(async (req, res) => {
    await auth.destroySession(req, res);
    res.json({ ok: true });
  }));

  router.get('/session', (req, res) => {
    if (!req.user) return res.json({ user: null });
    res.json({ user: publicUser(req.user) });
  });

  // Lets a signed-in user edit their own name and email — separate from
  // /change-password (which stays password-gated) and from the account-owner
  // Settings page (which configures sites, nodes and the team, not the
  // signed-in person themselves).
  router.patch('/account', auth.requireAuth, wrap(async (req, res) => {
    const username = String((req.body && req.body.username) || '').trim();
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    if (!username) return res.status(400).json({ error: 'Your name is required' });
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });

    const emailChanged = email !== req.user.email;
    if (emailChanged) {
      const existing = await store.findUserByEmail(email);
      if (existing && existing.id !== req.user.id) {
        return res.status(409).json({ error: 'That email is already in use' });
      }
    }
    // A changed address hasn't been proven to belong to this person yet —
    // it goes back to unverified until they confirm it, same as a fresh signup.
    const patch = { username, email };
    if (emailChanged) patch.emailVerified = false;
    const updated = await store.updateUser(req.user.id, patch);
    if (emailChanged) sendVerificationInBackground(auth, updated.id, email);
    res.json({ user: publicUser(updated) });
  }));

  router.post('/change-password', auth.requireAuth, wrap(async (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    if (!newPassword || String(newPassword).length < 8) {
      return res.status(400).json({ error: 'New password must be at least 8 characters' });
    }
    if (!auth.verifyPassword(currentPassword || '', req.user.salt, req.user.hash)) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }
    const { salt, hash } = auth.hashPassword(newPassword);
    await store.updateUser(req.user.id, { salt, hash, mustChangePassword: false });
    res.json({ ok: true });
  }));

  // Everything below requires a logged-in session, and reads `owner` — the
  // account the signed-in user belongs to — rather than trusting any id that
  // arrives in the request body.
  router.use(auth.requireAuth);
  router.use((req, res, next) => {
    req.owner = req.user.ownerId;
    req.isOwner = req.user.role === 'admin';
    next();
  });

  router.get('/state', wrap(async (req, res) => {
    const [sites, nodes, up7, up30, settings] = await Promise.all([
      store.listSites(req.owner),
      store.listNodes(req.owner),
      store.uptimeMap(7),
      store.uptimeMap(30),
      store.loadSettings(req.owner)
    ]);
    res.json({
      sites,
      nodes: nodes.map(n => sanitizeNode(n, req.isOwner, up7[n.id], up30[n.id])),
      checkIntervalSec: settings.checkIntervalSec
    });
  }));

  router.get('/nodes/:id/history', wrap(async (req, res) => {
    const node = await store.findNode(req.owner, req.params.id);
    if (!node) return res.status(404).json({ error: 'Node not found' });
    const [history, events] = await Promise.all([
      store.nodeHistory(node.id, 240),
      store.listEventsForNode(req.owner, node.id, 100)
    ]);
    res.json({ history, events });
  }));

  router.get('/events', wrap(async (req, res) => {
    res.json({ events: await store.listEvents(req.owner, 500) });
  }));

  router.get('/reports', wrap(async (req, res) => {
    res.json({ reports: await store.listReports(req.owner, 90) });
  }));

  router.get('/reports/today', wrap(async (req, res) => {
    const date = new Date().toISOString().slice(0, 10);
    res.json({ report: await buildDailyReport(store, req.owner, date) });
  }));

  // --- Account-owner mutations below ------------------------------------
  router.post('/sites', auth.requireAdmin, wrap(async (req, res) => {
    const name = ((req.body && req.body.name) || '').trim();
    if (!name) return res.status(400).json({ error: 'Site name is required' });
    res.json({ site: await store.addSite(req.owner, name) });
  }));

  router.patch('/sites/:id', auth.requireAdmin, wrap(async (req, res) => {
    const name = ((req.body && req.body.name) || '').trim();
    if (!name) return res.status(400).json({ error: 'Site name is required' });
    const site = await store.updateSite(req.owner, req.params.id, { name });
    if (!site) return res.status(404).json({ error: 'Site not found' });
    res.json({ site });
  }));

  router.delete('/sites/:id', auth.requireAdmin, wrap(async (req, res) => {
    await store.deleteSite(req.owner, req.params.id);
    res.json({ ok: true });
  }));

  function validateNodeBody(b) {
    if (!b.name || !b.kind || !b.monitor || !b.monitor.type) {
      return 'name, kind and monitor are required';
    }
    if (!['http', 'tcp', 'ping', 'manual'].includes(b.monitor.type)) return 'unknown monitor type';
    if (b.monitor.type === 'http' && !b.monitor.url) return 'monitor.url is required for http checks';
    if (b.monitor.type === 'tcp' && (!b.monitor.host || !b.monitor.port)) {
      return 'monitor.host and monitor.port are required for tcp checks';
    }
    if (b.monitor.type === 'ping' && !b.monitor.host) return 'monitor.host is required for ping checks';

    const m = b.monitor;
    if (m.type === 'http') {
      // Only http(s): a file:// or similar URL would make the server read its
      // own disk on a schedule for whoever asked.
      let parsed;
      try {
        parsed = new URL(m.url);
      } catch (err) {
        return 'monitor.url must be a full URL, e.g. https://example.com/health';
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return 'monitor.url must start with http:// or https://';
      }
      if (m.headers !== undefined) {
        if (typeof m.headers !== 'object' || Array.isArray(m.headers) || m.headers === null) {
          return 'monitor.headers must be an object of header names and values';
        }
        const names = Object.keys(m.headers);
        if (names.length > 20) return 'A node can carry at most 20 request headers';
        for (const name of names) {
          if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) return 'Invalid header name: ' + name;
          if (typeof m.headers[name] !== 'string') return 'Header ' + name + ' must be a string';
          // A newline here would let a value inject extra headers downstream.
          if (/[\r\n]/.test(m.headers[name])) return 'Header ' + name + ' must not contain line breaks';
        }
      }
      if (m.expectStatus !== undefined) {
        const list = [].concat(m.expectStatus);
        if (!list.length || list.some(s => !Number.isInteger(Number(s)) || Number(s) < 100 || Number(s) > 599)) {
          return 'monitor.expectStatus must be HTTP status codes between 100 and 599';
        }
      }
      if (m.jsonPath !== undefined && typeof m.jsonPath !== 'string') {
        return 'monitor.jsonPath must be a string';
      }
      if (m.expectValue !== undefined && m.jsonPath === undefined) {
        return 'monitor.expectValue needs a monitor.jsonPath to read from';
      }
      if (m.compare !== undefined) {
        if (typeof m.compare !== 'object' || Array.isArray(m.compare) || m.compare === null) {
          return 'monitor.compare must be an object of limits';
        }
        if (!m.jsonPath) return 'A numeric rule needs a monitor.jsonPath to read the number from';
        const allowed = ['warnAbove', 'critAbove', 'warnBelow', 'critBelow'];
        const set = Object.keys(m.compare).filter(k => m.compare[k] !== undefined && m.compare[k] !== null);
        for (const key of set) {
          if (!allowed.includes(key)) return 'Unknown rule "' + key + '" — use ' + allowed.join(', ');
          if (!Number.isFinite(Number(m.compare[key]))) return 'Rule ' + key + ' must be a number';
        }
        if (!set.length) return 'Set at least one warning or critical limit';
        // "warn above 90, critical above 80" would fire critical first and the
        // warning would be unreachable — almost certainly a slip.
        const c = m.compare;
        if (set.includes('warnAbove') && set.includes('critAbove') && Number(c.critAbove) <= Number(c.warnAbove)) {
          return 'The critical limit must be higher than the warning limit';
        }
        if (set.includes('warnBelow') && set.includes('critBelow') && Number(c.critBelow) >= Number(c.warnBelow)) {
          return 'The critical limit must be lower than the warning limit';
        }
      }
    }
    if (m.type === 'tcp') {
      const port = Number(m.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return 'monitor.port must be between 1 and 65535';
    }
    return null;
  }

  router.post('/nodes', auth.requireAdmin, wrap(async (req, res) => {
    const b = req.body || {};
    if (!b.siteId) return res.status(400).json({ error: 'siteId is required' });
    const err = validateNodeBody(b);
    if (err) return res.status(400).json({ error: err });
    // Confirms the site belongs to this account, so a guessed id cannot
    // attach a node to somebody else's site.
    if (!(await store.findSite(req.owner, b.siteId))) {
      return res.status(400).json({ error: 'Unknown siteId' });
    }
    res.json({ node: await store.addNode(req.owner, b) });
  }));

  router.patch('/nodes/:id', auth.requireAdmin, wrap(async (req, res) => {
    const b = req.body || {};
    if (b.monitor) {
      const err = validateNodeBody(Object.assign({ name: 'x', kind: 'x' }, b));
      if (err) return res.status(400).json({ error: err });
    }
    if (b.siteId && !(await store.findSite(req.owner, b.siteId))) {
      return res.status(400).json({ error: 'Unknown siteId' });
    }
    const node = await store.updateNode(req.owner, req.params.id, b);
    if (!node) return res.status(404).json({ error: 'Node not found' });
    res.json({ node });
  }));

  router.delete('/nodes/:id', auth.requireAdmin, wrap(async (req, res) => {
    await store.deleteNode(req.owner, req.params.id);
    res.json({ ok: true });
  }));

  router.post('/nodes/:id/check', auth.requireAdmin, wrap(async (req, res) => {
    const node = await store.findNode(req.owner, req.params.id);
    if (!node) return res.status(404).json({ error: 'Node not found' });
    if (!node.monitor || node.monitor.type === 'manual') {
      return res.status(400).json({ error: 'This node has no automated check to run' });
    }
    res.json({ node: await performCheck(store, node) });
  }));

  router.post('/nodes/:id/manual-status', auth.requireAdmin, wrap(async (req, res) => {
    const status = req.body && req.body.status;
    if (!['up', 'warn', 'crit', 'down'].includes(status)) {
      return res.status(400).json({ error: 'status must be up, warn, crit or down' });
    }
    const node = await store.findNode(req.owner, req.params.id);
    if (!node) return res.status(404).json({ error: 'Node not found' });
    await store.updateNode(req.owner, node.id, { manualStatus: status });
    const outcome = await store.recordCheck(node.id, {
      status,
      latencyMs: null,
      detail: 'Set manually by ' + req.user.username
    });
    if (outcome && outcome.prevStatus !== 'unknown' && outcome.prevStatus !== status) {
      await store.addEvent({
        ownerId: req.owner,
        nodeId: node.id,
        siteId: node.siteId,
        severity: status === 'up' ? 'recovered' : status,
        message: node.name + ' set to ' + status + ' by ' + req.user.username,
        detail: 'Manual status change'
      });
    }
    res.json({ node: outcome ? outcome.node : await store.findNode(req.owner, node.id) });
  }));

  router.post('/events/:id/ack', auth.requireAdmin, wrap(async (req, res) => {
    const e = await store.ackEvent(req.owner, req.params.id, req.user.username);
    if (!e) return res.status(404).json({ error: 'Event not found' });
    res.json({ event: e });
  }));

  // --- Settings ---------------------------------------------------------
  // The stored settings carry a live Telegram link code; it is a credential,
  // so it never leaves the server in a plain settings read.
  function safeSettings(settings) {
    const out = JSON.parse(JSON.stringify(settings));
    if (out.notifications) {
      delete out.notifications.telegramLinkCode;
      out.notifications.telegramConnected = !!out.notifications.telegramChatId;
      delete out.notifications.telegramChatId;
    }
    return out;
  }

  router.get('/settings', auth.requireAdmin, wrap(async (req, res) => {
    const settings = safeSettings(await store.loadSettings(req.owner));
    // The address field defaults to the account's own login email when left
    // blank; show that as a placeholder rather than leaving the field looking
    // unset when it is, in fact, already working.
    if (!settings.notifications.email.address) {
      settings.notifications.emailDefault = req.user.email || null;
    }
    res.json({
      settings,
      telegramAvailable: telegram.isConfigured(),
      emailAvailable: email.isConfigured()
    });
  }));

  router.put('/settings', auth.requireAdmin, wrap(async (req, res) => {
    const b = req.body || {};
    if (b.warnMs !== undefined && b.critMs !== undefined && !(b.critMs > b.warnMs)) {
      return res.status(400).json({ error: 'Critical threshold must be greater than the warning threshold' });
    }
    if (b.checkIntervalSec !== undefined && b.checkIntervalSec < 15) {
      return res.status(400).json({ error: 'Check interval must be at least 15 seconds' });
    }
    if (b.notifications) {
      // Chat id and link code are owned by the Telegram flow below; accepting
      // them here would let anyone point another account's alerts at themselves.
      delete b.notifications.telegramChatId;
      delete b.notifications.telegramLinkCode;
      const hour = b.notifications.dailyReport && b.notifications.dailyReport.hour;
      if (hour !== undefined && (!(hour >= 0) || hour > 23)) {
        return res.status(400).json({ error: 'Daily report hour must be between 0 and 23' });
      }
    }
    res.json({ settings: safeSettings(await store.updateSettings(req.owner, b)) });
  }));

  // --- Telegram linking -------------------------------------------------
  router.post('/telegram/link', auth.requireAdmin, wrap(async (req, res) => {
    if (!telegram.isConfigured()) {
      return res.status(503).json({ error: 'Telegram is not configured on this server yet' });
    }
    const code = crypto.randomBytes(9).toString('base64url');
    await store.updateSettings(req.owner, { notifications: { telegramLinkCode: code } });
    const username = await telegram.getBotUsername();
    res.json({
      code,
      botUsername: username,
      url: username ? 'https://t.me/' + username + '?start=' + code : null
    });
  }));

  router.post('/telegram/test', auth.requireAdmin, wrap(async (req, res) => {
    const settings = await store.loadSettings(req.owner);
    const chatId = settings.notifications && settings.notifications.telegramChatId;
    if (!chatId) return res.status(400).json({ error: 'Telegram is not connected yet' });
    const ok = await telegram.send(chatId, '🔔 Test alert from <b>MonSys</b>. Notifications are working.');
    if (!ok) return res.status(502).json({ error: 'Telegram rejected the message' });
    res.json({ ok: true });
  }));

  router.post('/telegram/unlink', auth.requireAdmin, wrap(async (req, res) => {
    await store.updateSettings(req.owner, {
      notifications: { telegramChatId: '', telegramLinkCode: '' }
    });
    res.json({ ok: true });
  }));

  // --- AI assistant ---------------------------------------------------
  // Every route here checks agent.isConfigured() FIRST, before touching any
  // usage/history table — those tables only exist once
  // migrations/002_agent_usage.sql has been run, and the operator may not
  // have set ANTHROPIC_API_KEY yet either. Both are optional; the rest of
  // the app must work regardless of whether the assistant is turned on.
  router.get('/agent/status', wrap(async (req, res) => {
    if (!agent.isConfigured()) return res.json({ available: false });
    const settings = await store.loadSettings(req.owner);
    const usage = await store.getUsage(req.owner);
    res.json({
      available: true,
      plan: settings.plan,
      tokensUsed: usage.tokensUsed,
      monthlyLimit: agent.monthlyLimitFor(settings),
      period: usage.period
    });
  }));

  // Every conversation the account has had with the assistant, newest first
  // — the sidebar list in the widget's history view.
  router.get('/agent/conversations', wrap(async (req, res) => {
    if (!agent.isConfigured()) return res.json({ conversations: [] });
    res.json({ conversations: await store.listConversations(req.owner) });
  }));

  router.patch('/agent/conversations/:id', wrap(async (req, res) => {
    const title = String((req.body && req.body.title) || '').trim();
    if (!title) return res.status(400).json({ error: 'title is required' });
    const conv = await store.renameConversation(req.owner, req.params.id, title);
    if (!conv) return res.status(404).json({ error: 'Conversation not found' });
    res.json({ conversation: conv });
  }));

  router.delete('/agent/conversations/:id', wrap(async (req, res) => {
    await store.deleteConversation(req.owner, req.params.id);
    res.json({ ok: true });
  }));

  router.get('/agent/history', wrap(async (req, res) => {
    if (!agent.isConfigured()) return res.json({ messages: [] });
    const conversationId = String(req.query.conversationId || '');
    if (!conversationId) return res.json({ messages: [] });
    res.json({ messages: await store.recentAgentMessages(req.owner, conversationId, 100) });
  }));

  // Rate-limited separately from login: a chat turn is expensive (a full
  // model round trip), so the ceiling here is about abuse, not convenience.
  router.post('/agent/chat', wrap(async (req, res) => {
    if (!agent.isConfigured()) {
      return res.status(503).json({ error: 'The AI assistant is not set up on this server yet.' });
    }
    if (!auth.checkRateLimit(req.ip, 'agent', 30)) {
      return res.status(429).json({ error: 'Too many messages — slow down a little' });
    }
    const text = String((req.body && req.body.message) || '').trim();
    if (!text) return res.status(400).json({ error: 'message is required' });
    if (text.length > 4000) return res.status(400).json({ error: 'Message is too long' });

    try {
      // No conversationId means the very first message of a new thread —
      // create it now, titled from this message, so it's in the list from
      // the start even before the reply comes back.
      let conversationId = req.body && req.body.conversationId ? String(req.body.conversationId) : null;
      let conversationTitle = null;
      if (!conversationId) {
        const title = text.length > 60 ? text.slice(0, 57) + '…' : text;
        const conv = await store.createConversation(req.owner, title);
        conversationId = conv.id;
        conversationTitle = conv.title;
      }

      const history = await store.recentAgentMessages(req.owner, conversationId, 12);
      const result = await agent.chat(store, req.owner, conversationId, text, history);
      res.json(Object.assign({ conversationId, conversationTitle }, result));
    } catch (err) {
      if (err.code === 'NOT_CONFIGURED') return res.status(503).json({ error: err.message });
      if (err.code === 'BUDGET_EXCEEDED') {
        return res.status(402).json({ error: err.message, usage: err.usage, limit: err.limit });
      }
      throw err;
    }
  }));

  // --- Team members within this account ---------------------------------
  router.get('/users', auth.requireAdmin, wrap(async (req, res) => {
    const users = await store.listUsers(req.owner);
    res.json({ users: users.map(publicUser) });
  }));

  router.post('/users', auth.requireAdmin, wrap(async (req, res) => {
    const { username, password, role } = req.body || {};
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    if (!username || !password || !email) {
      return res.status(400).json({ error: 'Name, email and password are required' });
    }
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });
    if (String(password).length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
    if (await store.findUserByEmail(email)) {
      return res.status(409).json({ error: 'A user with that email already exists' });
    }
    if (await store.findUserByUsername(username)) {
      return res.status(409).json({ error: 'Username already exists' });
    }
    const { salt, hash } = auth.hashPassword(password);
    const user = await store.addUser({
      username: String(username).trim(),
      email,
      ownerId: req.owner, // joins this account rather than starting a new one
      salt,
      hash,
      role: role === 'admin' ? 'admin' : 'member',
      mustChangePassword: true
    });
    res.json({ user: publicUser(user) });
  }));

  router.delete('/users/:id', auth.requireAdmin, wrap(async (req, res) => {
    if (req.params.id === req.user.id) {
      return res.status(400).json({ error: "You can't delete your own account" });
    }
    const target = await store.findUserById(req.params.id);
    if (!target || target.ownerId !== req.owner) {
      return res.status(404).json({ error: 'User not found' });
    }
    if (target.role === 'admin') {
      const admins = (await store.listUsers(req.owner)).filter(u => u.role === 'admin');
      if (admins.length <= 1) return res.status(400).json({ error: 'At least one admin account must remain' });
    }
    await store.deleteUser(req.params.id);
    res.json({ ok: true });
  }));

  return router;
}

module.exports = { createApiRouter };
