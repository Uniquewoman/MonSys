'use strict';
const { db } = require('./supabase');
const { config } = require('./config');

// Every account gets its own copy of these the first time it is touched.
const DEFAULT_SETTINGS = {
  checkIntervalSec: 60,
  timeoutMs: 10000,
  warnMs: 500,
  critMs: 2000,
  // 'free' or 'pro' — decides the monthly AI agent token allowance.
  plan: 'free',
  notifications: {
    webhookUrl: '',
    telegramChatId: '',
    // Defaults to the account owner's own login email at send time if left
    // blank — see resolveEmailAddress() in checker.js.
    email: { enabled: true, address: '' },
    // Which transitions are worth interrupting someone for. Warnings are off
    // by default — a slow response is rarely worth a phone buzz at 3am.
    notifyOn: { down: true, crit: true, warn: false, recovered: true },
    dailyReport: { enabled: false, hour: 21 },
    timezone: 'Asia/Riyadh'
  }
};

// Settings are read on every check cycle and every page poll but change very
// rarely, so each account's copy is cached in memory and refreshed on write.
const settingsCache = new Map();

function toMs(ts) {
  return ts ? new Date(ts).getTime() : null;
}

function eq(value) {
  return 'eq.' + encodeURIComponent(String(value == null ? '' : value));
}

// Guards against a caller reaching the database with an undefined ownerId,
// which PostgREST would happily turn into "match every row in the table".
function ownerFilter(ownerId) {
  if (!ownerId) throw new Error('MonSys: an ownerId is required for this query');
  return 'owner_id=' + eq(ownerId);
}

function mapNode(row) {
  return {
    id: row.id,
    ownerId: row.owner_id,
    siteId: row.site_id,
    name: row.name,
    kind: row.kind,
    monitor: row.monitor,
    thresholds: row.thresholds || {},
    status: row.status,
    manualStatus: row.manual_status,
    lastLatencyMs: row.last_latency_ms,
    lastCheckAt: toMs(row.last_check_at),
    lastChangeAt: toMs(row.last_change_at),
    lastError: row.last_error,
    createdAt: toMs(row.created_at)
  };
}

function mapSite(row) {
  return { id: row.id, ownerId: row.owner_id, name: row.name, createdAt: toMs(row.created_at) };
}

function mapUser(row) {
  return {
    id: row.id,
    ownerId: row.owner_id || row.id,
    username: row.username,
    email: row.email,
    salt: row.salt,
    hash: row.hash,
    role: row.role,
    mustChangePassword: row.must_change_password,
    emailVerified: row.email_verified === true,
    createdAt: toMs(row.created_at)
  };
}

function mapEvent(row) {
  return {
    id: row.id,
    ownerId: row.owner_id,
    nodeId: row.node_id,
    siteId: row.site_id,
    severity: row.severity,
    message: row.message,
    detail: row.detail,
    ack: row.ack,
    ackedBy: row.acked_by,
    at: toMs(row.at)
  };
}

function mapReport(row) {
  return {
    date: row.day,
    ownerId: row.owner_id,
    generatedAt: toMs(row.generated_at),
    kpis: row.kpis,
    perNode: row.per_node,
    summary: row.summary
  };
}

// The schema migration is the one thing the app cannot do for itself, so fail
// loudly and specifically rather than letting every query 400 later on.
async function init() {
  try {
    await db.select('sites', 'select=owner_id&limit=1');
  } catch (err) {
    throw new Error(
      '\nMonSys database is not migrated yet.\n\n' +
      'Open the Supabase dashboard > SQL Editor and run the contents of:\n' +
      '  migrations/001_multi_tenant.sql\n\n' +
      'Underlying error: ' + err.message + '\n'
    );
  }
}

// --- Users ---
// Login is global; everything a user owns hangs off owner_id.
async function listUsers(ownerId) {
  const rows = await db.select('app_users', 'select=*&' + ownerFilter(ownerId) + '&order=created_at.asc');
  return rows.map(mapUser);
}
async function countUsers() {
  const rows = await db.select('app_users', 'select=id');
  return rows.length;
}
async function findUserByUsername(username) {
  const row = await db.selectOne('app_users', 'select=*&username=' + eq(username));
  return row ? mapUser(row) : null;
}
async function findUserByEmail(email) {
  const row = await db.selectOne('app_users', 'select=*&email=' + eq(String(email || '').toLowerCase()));
  return row ? mapUser(row) : null;
}
async function findUserById(id) {
  const row = await db.selectOne('app_users', 'select=*&id=' + eq(id));
  return row ? mapUser(row) : null;
}
async function addUser(user) {
  const row = await db.insert('app_users', {
    username: user.username,
    email: user.email ? String(user.email).toLowerCase() : null,
    salt: user.salt,
    hash: user.hash,
    role: user.role,
    must_change_password: user.mustChangePassword === true
  });
  // An account owner owns itself; an invited teammate gets the inviter's id.
  const ownerId = user.ownerId || row.id;
  const withOwner = await db.update('app_users', 'id=' + eq(row.id), { owner_id: ownerId });
  return mapUser(withOwner || Object.assign({}, row, { owner_id: ownerId }));
}
async function updateUser(id, patch) {
  const payload = {};
  if (patch.username !== undefined) payload.username = patch.username;
  if (patch.salt !== undefined) payload.salt = patch.salt;
  if (patch.hash !== undefined) payload.hash = patch.hash;
  if (patch.role !== undefined) payload.role = patch.role;
  if (patch.email !== undefined) payload.email = patch.email ? String(patch.email).toLowerCase() : null;
  if (patch.mustChangePassword !== undefined) payload.must_change_password = patch.mustChangePassword;
  if (patch.emailVerified !== undefined) payload.email_verified = patch.emailVerified;
  const row = await db.update('app_users', 'id=' + eq(id), payload);
  return row ? mapUser(row) : null;
}
async function deleteUser(id) {
  await db.remove('app_users', 'id=' + eq(id));
}
// Every distinct account, for the checker to walk once per cycle.
async function listOwnerIds() {
  const rows = await db.select('app_users', 'select=owner_id');
  return [...new Set(rows.map(r => r.owner_id).filter(Boolean))];
}

// --- Sites ---
async function listSites(ownerId) {
  const rows = await db.select('sites', 'select=*&' + ownerFilter(ownerId) + '&order=created_at.asc');
  return rows.map(mapSite);
}
async function addSite(ownerId, name) {
  if (!ownerId) throw new Error('MonSys: addSite requires an ownerId');
  return mapSite(await db.insert('sites', { name, owner_id: ownerId }));
}
async function updateSite(ownerId, id, patch) {
  const row = await db.update('sites', 'id=' + eq(id) + '&' + ownerFilter(ownerId), { name: patch.name });
  return row ? mapSite(row) : null;
}
async function deleteSite(ownerId, id) {
  await db.remove('sites', 'id=' + eq(id) + '&' + ownerFilter(ownerId));
}
async function findSite(ownerId, id) {
  const row = await db.selectOne('sites', 'select=*&id=' + eq(id) + '&' + ownerFilter(ownerId));
  return row ? mapSite(row) : null;
}

// --- Nodes ---
async function listNodes(ownerId) {
  const rows = await db.select('nodes', 'select=*&' + ownerFilter(ownerId) + '&order=created_at.asc');
  return rows.map(mapNode);
}
// Used by the checker, which legitimately spans every account.
async function listAllNodes() {
  const rows = await db.select('nodes', 'select=*&order=created_at.asc');
  return rows.map(mapNode);
}
async function findNode(ownerId, id) {
  const row = await db.selectOne('nodes', 'select=*&id=' + eq(id) + '&' + ownerFilter(ownerId));
  return row ? mapNode(row) : null;
}
// The checker already holds a node it fetched itself; it looks up by id alone.
async function findNodeById(id) {
  const row = await db.selectOne('nodes', 'select=*&id=' + eq(id));
  return row ? mapNode(row) : null;
}
async function addNode(ownerId, data) {
  if (!ownerId) throw new Error('MonSys: addNode requires an ownerId');
  const row = await db.insert('nodes', {
    owner_id: ownerId,
    site_id: data.siteId,
    name: data.name,
    kind: data.kind,
    monitor: data.monitor,
    thresholds: data.thresholds || {},
    status: 'unknown',
    manual_status: data.monitor && data.monitor.type === 'manual' ? 'up' : null
  });
  return mapNode(row);
}
async function updateNode(ownerId, id, patch) {
  const payload = {};
  if (patch.name !== undefined) payload.name = patch.name;
  if (patch.kind !== undefined) payload.kind = patch.kind;
  if (patch.siteId !== undefined) payload.site_id = patch.siteId;
  if (patch.monitor !== undefined) payload.monitor = patch.monitor;
  if (patch.thresholds !== undefined) payload.thresholds = patch.thresholds;
  if (patch.manualStatus !== undefined) payload.manual_status = patch.manualStatus;
  if (!Object.keys(payload).length) return findNode(ownerId, id);
  const row = await db.update('nodes', 'id=' + eq(id) + '&' + ownerFilter(ownerId), payload);
  return row ? mapNode(row) : null;
}
async function deleteNode(ownerId, id) {
  await db.remove('nodes', 'id=' + eq(id) + '&' + ownerFilter(ownerId));
}

// Delegates to the record_check() Postgres function so the raw check, the
// daily aggregate and the node's current status all move together.
async function recordCheck(nodeId, result) {
  const prevStatus = await db.rpc('record_check', {
    p_node_id: nodeId,
    p_status: result.status,
    p_latency_ms: typeof result.latencyMs === 'number' ? Math.round(result.latencyMs) : null,
    p_detail: result.detail || null
  });
  if (prevStatus === null) return null;
  return { prevStatus, node: await findNodeById(nodeId) };
}

async function nodeHistory(nodeId, limit) {
  const rows = await db.select(
    'checks',
    'select=checked_at,status,latency_ms&node_id=' + eq(nodeId) +
      '&order=checked_at.desc&limit=' + (limit || 240)
  );
  return rows
    .map(r => ({ t: toMs(r.checked_at), status: r.status, latencyMs: r.latency_ms }))
    .reverse();
}

// node_uptime spans every account, but callers only ever read the ids they
// already own out of the returned map, so nothing crosses an account boundary.
async function uptimeMap(days) {
  const rows = await db.rpc('node_uptime', { p_days: days });
  const out = {};
  for (const r of rows || []) {
    out[r.node_id] = r.uptime_pct === null ? null : Number(r.uptime_pct);
  }
  return out;
}

async function dailyStatsFor(day) {
  const rows = await db.select('daily_stats', 'select=*&day=' + eq(day));
  const out = {};
  for (const r of rows) {
    out[r.node_id] = {
      checks: r.total_checks,
      upChecks: r.up_checks,
      incidents: r.incidents,
      latencySum: Number(r.latency_sum),
      latencyCount: r.latency_count
    };
  }
  return out;
}

async function trimChecks() {
  try {
    await db.rpc('trim_checks', { p_keep_hours: config.checkRetentionHours });
  } catch (err) {
    console.warn('MonSys: trimming old checks failed -', err.message);
  }
}

// --- Events ---
async function addEvent(evt) {
  if (!evt.ownerId) throw new Error('MonSys: addEvent requires an ownerId');
  const row = await db.insert('events', {
    owner_id: evt.ownerId,
    node_id: evt.nodeId,
    site_id: evt.siteId,
    severity: evt.severity,
    message: evt.message,
    detail: evt.detail || null
  });
  return mapEvent(row);
}
async function listEvents(ownerId, limit) {
  const rows = await db.select(
    'events',
    'select=*&' + ownerFilter(ownerId) + '&order=at.desc&limit=' + (limit || 500)
  );
  return rows.map(mapEvent);
}
async function listEventsForNode(ownerId, nodeId, limit) {
  const rows = await db.select(
    'events',
    'select=*&' + ownerFilter(ownerId) + '&node_id=' + eq(nodeId) +
      '&order=at.desc&limit=' + (limit || 100)
  );
  return rows.map(mapEvent);
}
async function eventsBetween(ownerId, fromIso, toIso) {
  const rows = await db.select(
    'events',
    'select=*&' + ownerFilter(ownerId) + '&at=gte.' + encodeURIComponent(fromIso) +
      '&at=lt.' + encodeURIComponent(toIso) + '&order=at.desc'
  );
  return rows.map(mapEvent);
}
async function ackEvent(ownerId, id, username) {
  const row = await db.update('events', 'id=' + eq(id) + '&' + ownerFilter(ownerId), {
    ack: true,
    acked_by: username || null,
    acked_at: new Date().toISOString()
  });
  return row ? mapEvent(row) : null;
}

// --- Reports ---
async function addReport(ownerId, report) {
  const row = await db.upsert('reports', {
    owner_id: ownerId,
    day: report.date,
    generated_at: new Date(report.generatedAt || Date.now()).toISOString(),
    kpis: report.kpis,
    per_node: report.perNode,
    summary: report.summary
  });
  return mapReport(row);
}
async function listReports(ownerId, limit) {
  const rows = await db.select(
    'reports',
    'select=*&' + ownerFilter(ownerId) + '&order=day.desc&limit=' + (limit || 90)
  );
  return rows.map(mapReport);
}
async function findReport(ownerId, day) {
  const row = await db.selectOne('reports', 'select=*&' + ownerFilter(ownerId) + '&day=' + eq(day));
  return row ? mapReport(row) : null;
}

// --- Settings ---
function mergeSettings(stored) {
  const data = stored || {};
  const merged = Object.assign({}, DEFAULT_SETTINGS, data);
  const n = data.notifications || {};
  merged.notifications = Object.assign({}, DEFAULT_SETTINGS.notifications, n);
  merged.notifications.notifyOn = Object.assign(
    {},
    DEFAULT_SETTINGS.notifications.notifyOn,
    // Accept the old flat flags too, so an account configured before this
    // change keeps the preferences its owner actually chose.
    n.notifyOnDown === undefined ? {} : { down: !!n.notifyOnDown },
    n.notifyOnWarn === undefined ? {} : { warn: !!n.notifyOnWarn },
    n.notifyOnRecovered === undefined ? {} : { recovered: !!n.notifyOnRecovered },
    n.notifyOn || {}
  );
  merged.notifications.dailyReport = Object.assign(
    {},
    DEFAULT_SETTINGS.notifications.dailyReport,
    n.dailyReport || {}
  );
  merged.notifications.email = Object.assign(
    {},
    DEFAULT_SETTINGS.notifications.email,
    n.email || {}
  );
  return merged;
}

async function loadSettings(ownerId) {
  if (settingsCache.has(ownerId)) return settingsCache.get(ownerId);
  const row = await db.selectOne('settings', 'select=*&' + ownerFilter(ownerId));
  const merged = mergeSettings(row ? row.data : null);
  if (!row) await db.upsert('settings', { owner_id: ownerId, data: merged });
  settingsCache.set(ownerId, merged);
  return merged;
}

// Synchronous read for code paths that already warmed the cache through
// loadSettings(); falls back to the defaults rather than throwing.
function getCachedSettings(ownerId) {
  return settingsCache.get(ownerId) || DEFAULT_SETTINGS;
}

async function updateSettings(ownerId, patch) {
  const current = await loadSettings(ownerId);
  const merged = Object.assign({}, current, patch);
  if (patch.notifications) {
    merged.notifications = Object.assign({}, current.notifications, patch.notifications);
    if (patch.notifications.notifyOn) {
      merged.notifications.notifyOn = Object.assign(
        {}, current.notifications.notifyOn, patch.notifications.notifyOn
      );
    }
    if (patch.notifications.dailyReport) {
      merged.notifications.dailyReport = Object.assign(
        {}, current.notifications.dailyReport, patch.notifications.dailyReport
      );
    }
    if (patch.notifications.email) {
      merged.notifications.email = Object.assign(
        {}, current.notifications.email, patch.notifications.email
      );
    }
  }
  await db.upsert('settings', { owner_id: ownerId, data: merged });
  settingsCache.set(ownerId, merged);
  return merged;
}

// Turns the one-time code from a Telegram "/start <code>" back into an account.
async function findOwnerByTelegramCode(code) {
  if (!code) return null;
  const rows = await db.select('settings', 'select=owner_id,data');
  for (const row of rows) {
    const stored = row.data && row.data.notifications;
    if (stored && stored.telegramLinkCode && stored.telegramLinkCode === code) return row.owner_id;
  }
  return null;
}

// --- AI agent: usage, transcript, reminders --------------------------------

// UTC-keyed so "this month" means the same thing regardless of where the
// server or the account owner physically are.
function currentPeriod() {
  const d = new Date();
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0');
}

async function getUsage(ownerId, period) {
  period = period || currentPeriod();
  const row = await db.selectOne(
    'usage_periods',
    'select=*&' + ownerFilter(ownerId) + '&period=' + eq(period)
  );
  return { period, tokensUsed: row ? Number(row.tokens_used) : 0, requestsUsed: row ? row.requests_used : 0 };
}

// Adds to the current month's counters via a Postgres function so two
// concurrent agent replies can never race and drop one one's tokens.
async function addUsage(ownerId, tokens) {
  await db.rpc('increment_usage', { p_owner_id: ownerId, p_period: currentPeriod(), p_tokens: Math.round(tokens) });
}

async function addAgentMessage(ownerId, conversationId, role, content, tokensIn, tokensOut) {
  await db.insert('agent_messages', {
    owner_id: ownerId,
    conversation_id: conversationId,
    role,
    content,
    tokens_in: tokensIn ?? null,
    tokens_out: tokensOut ?? null
  });
}

async function recentAgentMessages(ownerId, conversationId, limit) {
  const rows = await db.select(
    'agent_messages',
    'select=role,content,at&' + ownerFilter(ownerId) +
      '&conversation_id=' + eq(conversationId) + '&order=at.desc&limit=' + (limit || 20)
  );
  return rows.reverse().map(r => ({ role: r.role, content: r.content, at: toMs(r.at) }));
}

// Sidebar list — newest touched conversation first, same as any chat app.
async function listConversations(ownerId, limit) {
  const rows = await db.select(
    'agent_conversations',
    'select=id,title,updated_at&' + ownerFilter(ownerId) + '&order=updated_at.desc&limit=' + (limit || 50)
  );
  return rows.map(r => ({ id: r.id, title: r.title, updatedAt: toMs(r.updated_at) }));
}

// Titled from the opening message so the list reads like a table of
// contents instead of a row of timestamps.
async function createConversation(ownerId, title) {
  const row = await db.insert('agent_conversations', {
    owner_id: ownerId,
    title: String(title || 'New chat').slice(0, 60)
  });
  return { id: row.id, title: row.title, updatedAt: toMs(row.updated_at) };
}

async function renameConversation(ownerId, conversationId, title) {
  const row = await db.update(
    'agent_conversations',
    ownerFilter(ownerId) + '&id=' + eq(conversationId),
    { title: String(title || 'New chat').slice(0, 60) }
  );
  return row ? { id: row.id, title: row.title, updatedAt: toMs(row.updated_at) } : null;
}

// Messages cascade with it (agent_messages.conversation_id references this
// table on delete cascade), so nothing extra to clean up here.
async function deleteConversation(ownerId, conversationId) {
  await db.remove('agent_conversations', ownerFilter(ownerId) + '&id=' + eq(conversationId));
}

// Bumps updated_at so a conversation that just got a reply floats back to
// the top of the sidebar, the same way it just came back to the top of mind.
async function touchConversation(ownerId, conversationId) {
  await db.update(
    'agent_conversations',
    ownerFilter(ownerId) + '&id=' + eq(conversationId),
    { updated_at: new Date().toISOString() }
  );
}

async function addReminder(ownerId, message, dueAt) {
  const row = await db.insert('agent_reminders', {
    owner_id: ownerId,
    message,
    due_at: new Date(dueAt).toISOString()
  });
  return { id: row.id, message: row.message, dueAt: toMs(row.due_at) };
}

// Every unfired reminder whose time has come, across every account — the
// checker's tick loop delivers these the same way it delivers alerts.
async function dueReminders() {
  const rows = await db.select(
    'agent_reminders',
    'select=*&fired=eq.false&due_at=lte.' + encodeURIComponent(new Date().toISOString())
  );
  return rows.map(r => ({ id: r.id, ownerId: r.owner_id, message: r.message, dueAt: toMs(r.due_at) }));
}

async function markReminderFired(id) {
  await db.update('agent_reminders', 'id=' + eq(id), { fired: true });
}

// Login sessions — persisted so a server restart (a deploy, a crash, this
// process being brought back up) no longer signs everyone out. The token
// itself is already an unguessable random string (see auth.js), so looking
// one up needs no owner scoping the way the rest of this file's queries do.
async function createDbSession(token, userId, expiresAt) {
  await db.insert('app_sessions', {
    token,
    user_id: userId,
    expires_at: new Date(expiresAt).toISOString()
  });
}

async function getDbSession(token) {
  const row = await db.selectOne('app_sessions', 'select=user_id,expires_at&token=' + eq(token));
  if (!row) return null;
  return { userId: row.user_id, expiresAt: toMs(row.expires_at) };
}

async function deleteDbSession(token) {
  await db.remove('app_sessions', 'token=' + eq(token));
}

module.exports = {
  init, DEFAULT_SETTINGS,
  listUsers, countUsers, findUserByUsername, findUserByEmail,
  findUserById, addUser, updateUser, deleteUser, listOwnerIds,
  listSites, addSite, updateSite, deleteSite, findSite,
  listNodes, listAllNodes, findNode, findNodeById, addNode, updateNode, deleteNode,
  recordCheck, nodeHistory, uptimeMap, dailyStatsFor, trimChecks,
  addEvent, listEvents, listEventsForNode, eventsBetween, ackEvent,
  addReport, listReports, findReport,
  loadSettings, getCachedSettings, updateSettings, findOwnerByTelegramCode,
  getUsage, addUsage, addAgentMessage, recentAgentMessages,
  listConversations, createConversation, touchConversation,
  renameConversation, deleteConversation,
  addReminder, dueReminders, markReminderFired,
  createDbSession, getDbSession, deleteDbSession
};
