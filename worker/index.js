// MonSys API for the Workers runtime — a port of src/api.js + server.js,
// routed by pathname/method instead of Express (Workers has no Express).
import { buildConfig } from './config.js';
import { createStore } from './store.js';
import * as auth from './auth.js';
import * as agentModule from './agent.js';
import * as telegram from './telegram.js';
import * as email from './email.js';
import { performCheck, buildDailyReport, runAccountMaintenance, checkNode } from './checker.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function randomHex(bytes) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
}
function randomBase64Url(bytes) {
  let binary = '';
  for (const b of crypto.getRandomValues(new Uint8Array(bytes))) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function json(data, init = {}) {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(init.headers || {}) }
  });
}
const error = (status, message, extra) => json(Object.assign({ error: message }, extra || {}), { status });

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

// Team members never see where a node lives — no URL, host or port.
function sanitizeNode(node, isOwner, uptime7, uptime30) {
  const base = {
    id: node.id, siteId: node.siteId, name: node.name, kind: node.kind,
    monitorType: node.monitor ? node.monitor.type : 'manual',
    status: node.status, lastLatencyMs: node.lastLatencyMs, lastCheckAt: node.lastCheckAt,
    lastChangeAt: node.lastChangeAt, lastError: node.lastError,
    uptime7d: uptime7 == null ? null : uptime7, uptime30d: uptime30 == null ? null : uptime30,
    createdAt: node.createdAt
  };
  if (isOwner) {
    base.monitor = node.monitor;
    base.manualStatus = node.manualStatus;
    base.thresholds = node.thresholds;
  }
  return base;
}

function safeSettings(settings) {
  const out = JSON.parse(JSON.stringify(settings));
  if (out.notifications) {
    delete out.notifications.telegramLinkCode;
    out.notifications.telegramConnected = !!out.notifications.telegramChatId;
    delete out.notifications.telegramChatId;
  }
  return out;
}

function validateNodeBody(b) {
  if (!b.name || !b.kind || !b.monitor || !b.monitor.type) return 'name, kind and monitor are required';
  if (!['http', 'tcp', 'ping', 'manual'].includes(b.monitor.type)) return 'unknown monitor type';
  if (b.monitor.type === 'http' && !b.monitor.url) return 'monitor.url is required for http checks';
  if (b.monitor.type === 'tcp' && (!b.monitor.host || !b.monitor.port)) return 'monitor.host and monitor.port are required for tcp checks';
  if (b.monitor.type === 'ping' && !b.monitor.host) return 'monitor.host is required for ping checks';

  const m = b.monitor;
  if (m.type === 'http') {
    let parsed;
    try { parsed = new URL(m.url); } catch (err) { return 'monitor.url must be a full URL, e.g. https://example.com/health'; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'monitor.url must start with http:// or https://';
    if (m.headers !== undefined) {
      if (typeof m.headers !== 'object' || Array.isArray(m.headers) || m.headers === null) return 'monitor.headers must be an object of header names and values';
      const names = Object.keys(m.headers);
      if (names.length > 20) return 'A node can carry at most 20 request headers';
      for (const name of names) {
        if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) return 'Invalid header name: ' + name;
        if (typeof m.headers[name] !== 'string') return 'Header ' + name + ' must be a string';
        if (/[\r\n]/.test(m.headers[name])) return 'Header ' + name + ' must not contain line breaks';
      }
    }
    if (m.expectStatus !== undefined) {
      const list = [].concat(m.expectStatus);
      if (!list.length || list.some(s => !Number.isInteger(Number(s)) || Number(s) < 100 || Number(s) > 599)) {
        return 'monitor.expectStatus must be HTTP status codes between 100 and 599';
      }
    }
    if (m.jsonPath !== undefined && typeof m.jsonPath !== 'string') return 'monitor.jsonPath must be a string';
    if (m.expectValue !== undefined && m.jsonPath === undefined) return 'monitor.expectValue needs a monitor.jsonPath to read from';
    if (m.compare !== undefined) {
      if (typeof m.compare !== 'object' || Array.isArray(m.compare) || m.compare === null) return 'monitor.compare must be an object of limits';
      if (!m.jsonPath) return 'A numeric rule needs a monitor.jsonPath to read the number from';
      const allowed = ['warnAbove', 'critAbove', 'warnBelow', 'critBelow'];
      const set = Object.keys(m.compare).filter(k => m.compare[k] !== undefined && m.compare[k] !== null);
      for (const key of set) {
        if (!allowed.includes(key)) return 'Unknown rule "' + key + '" — use ' + allowed.join(', ');
        if (!Number.isFinite(Number(m.compare[key]))) return 'Rule ' + key + ' must be a number';
      }
      if (!set.length) return 'Set at least one warning or critical limit';
      const c = m.compare;
      if (set.includes('warnAbove') && set.includes('critAbove') && Number(c.critAbove) <= Number(c.warnAbove)) return 'The critical limit must be higher than the warning limit';
      if (set.includes('warnBelow') && set.includes('critBelow') && Number(c.critBelow) >= Number(c.warnBelow)) return 'The critical limit must be lower than the warning limit';
    }
  }
  if (m.type === 'tcp') {
    const port = Number(m.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return 'monitor.port must be between 1 and 65535';
  }
  return null;
}

// Stored on the user row (migrations/006) rather than in memory — a Worker
// has no shared memory to keep a pending-token Map in the way the Node
// server does, and the verify link must still work after Cloudflare
// recycles whichever isolate first handed it out.
function sendVerificationInBackground(config, ctx, store, userId, emailAddress) {
  if (!email.isConfigured(config) || !emailAddress) return;
  ctx.waitUntil((async () => {
    const token = randomBase64Url(24);
    await store.setVerifyToken(userId, token, Date.now() + 48 * 60 * 60 * 1000);
    const verifyUrl = (config.publicUrl || '') + '/api/verify-email?token=' + encodeURIComponent(token);
    await email.sendVerificationEmail(config, emailAddress, verifyUrl).catch(() => {});
  })());
}

async function handleApi(request, env, ctx, url, store, config) {
  const path = url.pathname.replace(/^\/api/, '') || '/';
  const method = request.method;
  const body = ['POST', 'PUT', 'PATCH'].includes(method) ? await request.json().catch(() => ({})) : {};
  const ip = request.headers.get('cf-connecting-ip') || '0.0.0.0';

  // ---- Telegram webhook (public; Telegram itself calls this) ----
  if (path === '/telegram/webhook' && method === 'POST') {
    const secret = request.headers.get('x-telegram-bot-api-secret-token') || '';
    if (!config.telegramBotToken || secret !== config.telegramBotToken.slice(0, 32)) return error(401, 'Invalid webhook secret');
    ctx.waitUntil(telegram.handleWebhookUpdate(config, store, body).catch(err => console.error('telegram webhook:', err.message)));
    return json({ ok: true });
  }

  // ---- account creation ----
  if (path === '/register' && method === 'POST') {
    if (!auth.checkRateLimit(ip, 'register', 5)) return error(429, 'Too many sign-up attempts, try again later');
    const emailAddr = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const displayName = String(body.name || '').trim();
    if (!EMAIL_RE.test(emailAddr)) return error(400, 'Enter a valid email address');
    if (!displayName) return error(400, 'Your name is required');
    if (password.length < 8) return error(400, 'Password must be at least 8 characters');
    if (await store.findUserByEmail(emailAddr)) return error(409, 'An account with that email already exists');

    let username = displayName || emailAddr.split('@')[0];
    if (await store.findUserByUsername(username)) username = username + '-' + randomHex(3);

    const { salt, hash } = await auth.hashPassword(password);
    const user = await store.addUser({ username, email: emailAddr, salt, hash, role: 'admin', mustChangePassword: false });
    await store.loadSettings(user.ownerId);
    sendVerificationInBackground(config, ctx, store, user.id, emailAddr);
    const cookie = await auth.createSessionCookie(store, user.id, true);
    return json({ ok: true, user: publicUser(user) }, { headers: { 'set-cookie': cookie } });
  }

  if (path === '/verify-email' && method === 'GET') {
    const token = String(url.searchParams.get('token') || '');
    const user = token ? await store.findUserByVerifyToken(token) : null;
    if (!user) return Response.redirect(url.origin + '/?verify=expired', 302);
    await store.updateUser(user.id, { emailVerified: true });
    await store.clearVerifyToken(user.id);
    return Response.redirect(url.origin + '/?verify=ok', 302);
  }

  if (path === '/forgot-password' && method === 'POST') {
    if (!auth.checkRateLimit(ip, 'forgot', 5)) return error(429, 'Too many attempts, try again later');
    const loginEmail = String(body.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(loginEmail)) return error(400, 'Enter a valid email address');
    const user = await store.findUserByEmail(loginEmail);
    if (!user) return error(404, 'No account found with that email');
    if (!email.isConfigured(config)) return error(503, 'Email is not set up on this server yet — ask whoever manages it to reset your password directly');

    const settings = await store.loadSettings(user.ownerId);
    const chatId = settings.notifications && settings.notifications.telegramChatId;
    const canTelegram = chatId && telegram.isConfigured(config);
    const code = String(Math.floor(100000 + Math.random() * 900000));
    await store.setResetCode(user.id, code, Date.now() + 2 * 60 * 1000);
    await Promise.all([
      email.sendPasswordResetCode(config, user.email, code),
      canTelegram ? telegram.send(config, chatId, '🔑 <b>MonSys password reset code:</b> ' + code + '\nIgnore this if you did not request it.') : Promise.resolve()
    ]);
    return json({ ok: true });
  }

  if (path === '/verify-reset-code' && method === 'POST') {
    if (!auth.checkRateLimit(ip, 'reset-verify', 10)) return error(429, 'Too many attempts, try again later');
    const code = String(body.code || '').trim();
    if (!code) return error(400, 'Enter the code');
    if (!(await store.findUserByResetCode(code))) return error(400, 'That code is incorrect or has expired');
    return json({ ok: true });
  }

  if (path === '/reset-password' && method === 'POST') {
    if (!auth.checkRateLimit(ip, 'reset', 10)) return error(429, 'Too many attempts, try again later');
    const code = String(body.code || '').trim();
    const newPassword = String(body.newPassword || '');
    if (!code || newPassword.length < 8) return error(400, 'A valid code and a password of at least 8 characters are required');
    const user = await store.findUserByResetCode(code);
    if (!user) return error(400, 'That code is invalid or has expired — request a new one');
    const { salt, hash } = await auth.hashPassword(newPassword);
    await store.updateUser(user.id, { salt, hash, mustChangePassword: false });
    await store.clearResetCode(user.id);
    return json({ ok: true });
  }

  // ---- login/session ----
  if (path === '/login' && method === 'POST') {
    if (!auth.checkRateLimit(ip, 'login')) return error(429, 'Too many login attempts, try again later');
    const emailAddr = String(body.email || '').trim().toLowerCase();
    const password = body.password || '';
    if (!emailAddr || !password) return error(400, 'Email and password are required');
    const user = await store.findUserByEmail(emailAddr);
    if (!user || !(await auth.verifyPassword(password, user.salt, user.hash))) return error(401, 'Invalid email or password');
    const cookie = await auth.createSessionCookie(store, user.id, !!body.remember);
    return json({ ok: true, user: publicUser(user) }, { headers: { 'set-cookie': cookie } });
  }

  const { user: sessionUser, sessionToken } = await auth.readSessionUser(request, store);

  if (path === '/logout' && method === 'POST') {
    const cookie = await auth.clearSessionCookie(store, sessionToken);
    return json({ ok: true }, { headers: { 'set-cookie': cookie } });
  }

  if (path === '/session') {
    return json({ user: sessionUser ? publicUser(sessionUser) : null });
  }

  if (!sessionUser) return error(401, 'Not authenticated');
  const owner = sessionUser.ownerId;
  const isOwner = sessionUser.role === 'admin';
  const requireAdmin = () => (isOwner ? null : error(403, 'Admins only'));

  if (path === '/account' && method === 'PATCH') {
    const username = String(body.username || '').trim();
    const emailAddr = String(body.email || '').trim().toLowerCase();
    if (!username) return error(400, 'Your name is required');
    if (!EMAIL_RE.test(emailAddr)) return error(400, 'Enter a valid email address');
    const emailChanged = emailAddr !== sessionUser.email;
    if (emailChanged) {
      const existing = await store.findUserByEmail(emailAddr);
      if (existing && existing.id !== sessionUser.id) return error(409, 'That email is already in use');
    }
    const patch = { username, email: emailAddr };
    if (emailChanged) patch.emailVerified = false;
    const updated = await store.updateUser(sessionUser.id, patch);
    return json({ user: publicUser(updated) });
  }

  if (path === '/change-password' && method === 'POST') {
    const { currentPassword, newPassword } = body;
    if (!newPassword || String(newPassword).length < 8) return error(400, 'New password must be at least 8 characters');
    if (!(await auth.verifyPassword(currentPassword || '', sessionUser.salt, sessionUser.hash))) return error(401, 'Current password is incorrect');
    const { salt, hash } = await auth.hashPassword(newPassword);
    await store.updateUser(sessionUser.id, { salt, hash, mustChangePassword: false });
    return json({ ok: true });
  }

  if (path === '/account/resend-verification' && method === 'POST') {
    if (!email.isConfigured(config)) return error(503, 'Email is not set up on this server yet');
    if (sessionUser.emailVerified) return json({ ok: true, alreadyVerified: true });
    if (!auth.checkRateLimit(ip, 'resend-verify', 5)) return error(429, 'Too many requests, try again later');
    sendVerificationInBackground(config, ctx, store, sessionUser.id, sessionUser.email);
    return json({ ok: true });
  }

  // ---- read-only, both roles ----
  if (path === '/state' && method === 'GET') {
    const [sites, nodes, up7, up30, settings] = await Promise.all([
      store.listSites(owner), store.listNodes(owner), store.uptimeMap(7), store.uptimeMap(30), store.loadSettings(owner)
    ]);
    return json({
      sites,
      nodes: nodes.map(n => sanitizeNode(n, isOwner, up7[n.id], up30[n.id])),
      checkIntervalSec: settings.checkIntervalSec
    });
  }

  const historyMatch = path.match(/^\/nodes\/([0-9a-f-]{36})\/history$/i);
  if (historyMatch && method === 'GET') {
    const node = await store.findNode(owner, historyMatch[1]);
    if (!node) return error(404, 'Node not found');
    const [history, events] = await Promise.all([store.nodeHistory(node.id, 240), store.listEventsForNode(owner, node.id, 100)]);
    return json({ history, events });
  }

  if (path === '/events' && method === 'GET') return json({ events: await store.listEvents(owner, 500) });
  if (path === '/reports' && method === 'GET') return json({ reports: await store.listReports(owner, 90) });
  if (path === '/reports/today' && method === 'GET') {
    return json({ report: await buildDailyReport(store, owner, new Date().toISOString().slice(0, 10)) });
  }

  // ---- owner-only mutations ----
  if (path === '/sites' && method === 'POST') {
    const denied = requireAdmin(); if (denied) return denied;
    const name = (body.name || '').trim();
    if (!name) return error(400, 'Site name is required');
    return json({ site: await store.addSite(owner, name) });
  }

  const siteMatch = path.match(/^\/sites\/([0-9a-f-]{36})$/i);
  if (siteMatch) {
    const denied = requireAdmin(); if (denied) return denied;
    if (method === 'PATCH') {
      const name = (body.name || '').trim();
      if (!name) return error(400, 'Site name is required');
      const site = await store.updateSite(owner, siteMatch[1], { name });
      return site ? json({ site }) : error(404, 'Site not found');
    }
    if (method === 'DELETE') { await store.deleteSite(owner, siteMatch[1]); return json({ ok: true }); }
  }

  if (path === '/nodes' && method === 'POST') {
    const denied = requireAdmin(); if (denied) return denied;
    if (!body.siteId) return error(400, 'siteId is required');
    const invalid = validateNodeBody(body);
    if (invalid) return error(400, invalid);
    if (!(await store.findSite(owner, body.siteId))) return error(400, 'Unknown siteId');
    return json({ node: await store.addNode(owner, body) });
  }

  const nodeMatch = path.match(/^\/nodes\/([0-9a-f-]{36})$/i);
  if (nodeMatch) {
    const denied = requireAdmin(); if (denied) return denied;
    if (method === 'PATCH') {
      if (body.monitor) {
        const invalid = validateNodeBody(Object.assign({ name: 'x', kind: 'x' }, body));
        if (invalid) return error(400, invalid);
      }
      if (body.siteId && !(await store.findSite(owner, body.siteId))) return error(400, 'Unknown siteId');
      const node = await store.updateNode(owner, nodeMatch[1], body);
      return node ? json({ node }) : error(404, 'Node not found');
    }
    if (method === 'DELETE') { await store.deleteNode(owner, nodeMatch[1]); return json({ ok: true }); }
  }

  const checkMatch = path.match(/^\/nodes\/([0-9a-f-]{36})\/check$/i);
  if (checkMatch && method === 'POST') {
    const denied = requireAdmin(); if (denied) return denied;
    const node = await store.findNode(owner, checkMatch[1]);
    if (!node) return error(404, 'Node not found');
    if (!node.monitor || node.monitor.type === 'manual') return error(400, 'This node has no automated check to run');
    return json({ node: await performCheck(config, store, node) });
  }

  const manualMatch = path.match(/^\/nodes\/([0-9a-f-]{36})\/manual-status$/i);
  if (manualMatch && method === 'POST') {
    const denied = requireAdmin(); if (denied) return denied;
    if (!['up', 'warn', 'crit', 'down'].includes(body.status)) return error(400, 'status must be up, warn, crit or down');
    const node = await store.findNode(owner, manualMatch[1]);
    if (!node) return error(404, 'Node not found');
    await store.updateNode(owner, node.id, { manualStatus: body.status });
    const outcome = await store.recordCheck(node.id, { status: body.status, latencyMs: null, detail: 'Set manually by ' + sessionUser.username });
    if (outcome && outcome.prevStatus !== 'unknown' && outcome.prevStatus !== body.status) {
      await store.addEvent({
        ownerId: owner, nodeId: node.id, siteId: node.siteId,
        severity: body.status === 'up' ? 'recovered' : body.status,
        message: node.name + ' set to ' + body.status + ' by ' + sessionUser.username,
        detail: 'Manual status change'
      });
    }
    return json({ node: outcome ? outcome.node : await store.findNode(owner, node.id) });
  }

  const ackMatch = path.match(/^\/events\/([0-9a-f-]{36})\/ack$/i);
  if (ackMatch && method === 'POST') {
    const denied = requireAdmin(); if (denied) return denied;
    const evt = await store.ackEvent(owner, ackMatch[1], sessionUser.username);
    return evt ? json({ event: evt }) : error(404, 'Event not found');
  }

  // ---- settings ----
  if (path === '/settings') {
    const denied = requireAdmin(); if (denied) return denied;
    if (method === 'GET') {
      const settings = safeSettings(await store.loadSettings(owner));
      if (!settings.notifications.email.address) settings.notifications.emailDefault = sessionUser.email || null;
      return json({ settings, telegramAvailable: telegram.isConfigured(config), emailAvailable: email.isConfigured(config) });
    }
    if (method === 'PUT') {
      if (body.warnMs !== undefined && body.critMs !== undefined && !(body.critMs > body.warnMs)) {
        return error(400, 'Critical threshold must be greater than the warning threshold');
      }
      if (body.checkIntervalSec !== undefined && body.checkIntervalSec < 60) {
        return error(400, 'On this host the check interval is fixed at 60 seconds');
      }
      if (body.notifications) {
        delete body.notifications.telegramChatId;
        delete body.notifications.telegramLinkCode;
        const hour = body.notifications.dailyReport && body.notifications.dailyReport.hour;
        if (hour !== undefined && (!(hour >= 0) || hour > 23)) return error(400, 'Daily report hour must be between 0 and 23');
      }
      return json({ settings: safeSettings(await store.updateSettings(owner, body)) });
    }
  }

  // ---- Telegram linking ----
  if (path === '/telegram/link' && method === 'POST') {
    const denied = requireAdmin(); if (denied) return denied;
    if (!telegram.isConfigured(config)) return error(503, 'Telegram is not configured on this server yet');
    const code = randomBase64Url(9);
    await store.updateSettings(owner, { notifications: { telegramLinkCode: code } });
    const username = await telegram.getBotUsername(config);
    return json({ code, botUsername: username, url: username ? 'https://t.me/' + username + '?start=' + code : null });
  }
  if (path === '/telegram/test' && method === 'POST') {
    const denied = requireAdmin(); if (denied) return denied;
    const settings = await store.loadSettings(owner);
    const chatId = settings.notifications && settings.notifications.telegramChatId;
    if (!chatId) return error(400, 'Telegram is not connected yet');
    const ok = await telegram.send(config, chatId, '🔔 Test alert from <b>MonSys</b>. Notifications are working.');
    if (!ok) return error(502, 'Telegram rejected the message');
    return json({ ok: true });
  }
  if (path === '/telegram/unlink' && method === 'POST') {
    const denied = requireAdmin(); if (denied) return denied;
    await store.updateSettings(owner, { notifications: { telegramChatId: '', telegramLinkCode: '' } });
    return json({ ok: true });
  }

  // ---- AI assistant ----
  if (path === '/agent/status') {
    if (!agentModule.isConfigured(config)) return json({ available: false });
    const settings = await store.loadSettings(owner);
    const usage = await store.getUsage(owner);
    return json({ available: true, plan: settings.plan, tokensUsed: usage.tokensUsed, monthlyLimit: agentModule.monthlyLimitFor(config, settings), period: usage.period });
  }
  if (path === '/agent/conversations' && method === 'GET') {
    if (!agentModule.isConfigured(config)) return json({ conversations: [] });
    return json({ conversations: await store.listConversations(owner) });
  }
  const convMatch = path.match(/^\/agent\/conversations\/([0-9a-f-]{36})$/i);
  if (convMatch && method === 'PATCH') {
    const title = String(body.title || '').trim();
    if (!title) return error(400, 'title is required');
    const conv = await store.renameConversation(owner, convMatch[1], title);
    return conv ? json({ conversation: conv }) : error(404, 'Conversation not found');
  }
  if (convMatch && method === 'DELETE') {
    await store.deleteConversation(owner, convMatch[1]);
    return json({ ok: true });
  }
  if (path === '/agent/history' && method === 'GET') {
    if (!agentModule.isConfigured(config)) return json({ messages: [] });
    const conversationId = String(url.searchParams.get('conversationId') || '');
    if (!conversationId) return json({ messages: [] });
    return json({ messages: await store.recentAgentMessages(owner, conversationId, 100) });
  }
  if (path === '/agent/chat' && method === 'POST') {
    if (!agentModule.isConfigured(config)) return error(503, 'The AI assistant is not set up on this server yet.');
    if (!auth.checkRateLimit(ip, 'agent', 30)) return error(429, 'Too many messages — slow down a little');
    const text = String(body.message || '').trim();
    if (!text) return error(400, 'message is required');
    if (text.length > 4000) return error(400, 'Message is too long');
    try {
      let conversationId = body.conversationId ? String(body.conversationId) : null;
      let conversationTitle = null;
      if (!conversationId) {
        const title = text.length > 60 ? text.slice(0, 57) + '…' : text;
        const conv = await store.createConversation(owner, title);
        conversationId = conv.id;
        conversationTitle = conv.title;
      }
      const history = await store.recentAgentMessages(owner, conversationId, 12);
      const checkerFacade = {
        performCheck: (s, node) => performCheck(config, s, node),
        buildDailyReport: (s, o, date) => buildDailyReport(s, o, date),
        monthlyLimitFor: settings => agentModule.monthlyLimitFor(config, settings)
      };
      const result = await agentModule.chat(config, store, checkerFacade, owner, conversationId, text, history);
      return json(Object.assign({ conversationId, conversationTitle }, result));
    } catch (err) {
      if (err.code === 'NOT_CONFIGURED') return error(503, err.message);
      if (err.code === 'BUDGET_EXCEEDED') return error(402, err.message, { usage: err.usage, limit: err.limit });
      throw err;
    }
  }

  // ---- team members ----
  if (path === '/users' && method === 'GET') {
    const denied = requireAdmin(); if (denied) return denied;
    const users = await store.listUsers(owner);
    return json({ users: users.map(publicUser) });
  }
  if (path === '/users' && method === 'POST') {
    const denied = requireAdmin(); if (denied) return denied;
    const { username, password, role } = body;
    const emailAddr = String(body.email || '').trim().toLowerCase();
    if (!username || !password || !emailAddr) return error(400, 'Name, email and password are required');
    if (!EMAIL_RE.test(emailAddr)) return error(400, 'Enter a valid email address');
    if (String(password).length < 8) return error(400, 'Password must be at least 8 characters');
    if (await store.findUserByEmail(emailAddr)) return error(409, 'A user with that email already exists');
    if (await store.findUserByUsername(username)) return error(409, 'Username already exists');
    const { salt, hash } = await auth.hashPassword(password);
    const user = await store.addUser({
      username: String(username).trim(), email: emailAddr, ownerId: owner, salt, hash,
      role: role === 'admin' ? 'admin' : 'member', mustChangePassword: true
    });
    return json({ user: publicUser(user) });
  }
  const userMatch = path.match(/^\/users\/([0-9a-f-]{36})$/i);
  if (userMatch && method === 'DELETE') {
    const denied = requireAdmin(); if (denied) return denied;
    if (userMatch[1] === sessionUser.id) return error(400, "You can't delete your own account");
    const target = await store.findUserById(userMatch[1]);
    if (!target || target.ownerId !== owner) return error(404, 'User not found');
    if (target.role === 'admin') {
      const admins = (await store.listUsers(owner)).filter(u => u.role === 'admin');
      if (admins.length <= 1) return error(400, 'At least one admin account must remain');
    }
    await store.deleteUser(userMatch[1]);
    return json({ ok: true });
  }

  return error(404, 'Unknown endpoint');
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const config = buildConfig(env);
    const store = createStore(env);

    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      try {
        return await handleApi(request, env, ctx, url, store, config);
      } catch (err) {
        console.error('API error:', err.stack || err.message);
        return error(500, 'Something went wrong on the server');
      }
    }

    return env.ASSETS.fetch(request);
  },

  async scheduled(controller, env, ctx) {
    const config = buildConfig(env);
    const store = createStore(env);
    try {
      const nodes = await store.listAllNodes();
      const settingsByOwner = new Map();
      for (const ownerId of new Set(nodes.map(n => n.ownerId))) {
        try { settingsByOwner.set(ownerId, await store.loadSettings(ownerId)); }
        catch (err) { console.error('settings load failed for', ownerId, err.message); }
      }
      await Promise.all(nodes.map(async node => {
        if (!node.monitor || node.monitor.type === 'manual') return;
        const settings = settingsByOwner.get(node.ownerId);
        if (!settings) return;
        try { await performCheck(config, store, node, settings); }
        catch (err) { console.error('check failed for', node.name, err.message); }
      }));
      console.log('checked', nodes.length, 'node(s)');
    } catch (err) {
      console.error('check cycle failed:', err.stack || err.message);
    }
    try {
      await runAccountMaintenance(config, store);
    } catch (err) {
      console.error('account maintenance failed:', err.message);
    }
    if (new Date().getUTCMinutes() === 7) {
      try { await store.trimChecks(config.checkRetentionHours); }
      catch (err) { console.error('trim failed:', err.message); }
    }
  }
};
