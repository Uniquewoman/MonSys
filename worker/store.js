// Multi-tenant data access for the Workers runtime — a port of src/store.js
// (the Node version) to a per-request factory, since a Worker has no
// process-wide module state to cache a Supabase client or the settings
// cache in the way the Node server does.
import { createDb } from './supabase.js';

const DEFAULT_SETTINGS = {
  checkIntervalSec: 60,
  timeoutMs: 10000,
  warnMs: 500,
  critMs: 2000,
  plan: 'free',
  notifications: {
    webhookUrl: '',
    telegramChatId: '',
    email: { enabled: true, address: '' },
    notifyOn: { down: true, crit: true, warn: false, recovered: true },
    dailyReport: { enabled: false, hour: 21 },
    timezone: 'Asia/Riyadh'
  }
};

const toMs = ts => (ts ? new Date(ts).getTime() : null);
const eq = value => 'eq.' + encodeURIComponent(String(value == null ? '' : value));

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

function mergeSettings(stored) {
  const data = stored || {};
  const merged = Object.assign({}, DEFAULT_SETTINGS, data);
  const n = data.notifications || {};
  merged.notifications = Object.assign({}, DEFAULT_SETTINGS.notifications, n);
  merged.notifications.notifyOn = Object.assign(
    {},
    DEFAULT_SETTINGS.notifications.notifyOn,
    n.notifyOnDown === undefined ? {} : { down: !!n.notifyOnDown },
    n.notifyOnWarn === undefined ? {} : { warn: !!n.notifyOnWarn },
    n.notifyOnRecovered === undefined ? {} : { recovered: !!n.notifyOnRecovered },
    n.notifyOn || {}
  );
  merged.notifications.dailyReport = Object.assign({}, DEFAULT_SETTINGS.notifications.dailyReport, n.dailyReport || {});
  merged.notifications.email = Object.assign({}, DEFAULT_SETTINGS.notifications.email, n.email || {});
  return merged;
}

function currentPeriod() {
  const d = new Date();
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0');
}

export function createStore(env) {
  const db = createDb(env);
  // Per-request only — a fresh Worker invocation gets a fresh store, so this
  // just avoids reloading the same account's settings twice within one
  // request, not a persistent cache the way the Node server has.
  const settingsCache = new Map();

  return {
    // --- init / migration check ---
    async init() {
      try {
        await db.select('sites', 'select=owner_id&limit=1');
      } catch (err) {
        throw new Error('MonSys database is not migrated — run migrations/001_multi_tenant.sql. ' + err.message);
      }
    },
    DEFAULT_SETTINGS,

    // --- users ---
    async listUsers(ownerId) {
      return (await db.select('app_users', 'select=*&' + ownerFilter(ownerId) + '&order=created_at.asc')).map(mapUser);
    },
    async countUsers() {
      return (await db.select('app_users', 'select=id')).length;
    },
    async findUserByUsername(username) {
      const row = await db.selectOne('app_users', 'select=*&username=' + eq(username));
      return row ? mapUser(row) : null;
    },
    async findUserByEmail(email) {
      const row = await db.selectOne('app_users', 'select=*&email=' + eq(String(email || '').toLowerCase()));
      return row ? mapUser(row) : null;
    },
    async findUserById(id) {
      const row = await db.selectOne('app_users', 'select=*&id=' + eq(id));
      return row ? mapUser(row) : null;
    },
    async addUser(user) {
      const row = await db.insert('app_users', {
        username: user.username,
        email: user.email ? String(user.email).toLowerCase() : null,
        salt: user.salt,
        hash: user.hash,
        role: user.role,
        must_change_password: user.mustChangePassword === true
      });
      const ownerId = user.ownerId || row.id;
      const withOwner = await db.update('app_users', 'id=' + eq(row.id), { owner_id: ownerId });
      return mapUser(withOwner || Object.assign({}, row, { owner_id: ownerId }));
    },
    async updateUser(id, patch) {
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
    },
    async deleteUser(id) {
      await db.remove('app_users', 'id=' + eq(id));
    },

    // --- password reset / email verification (DB-backed — see migrations/006) ---
    async setResetCode(userId, code, expiresAt) {
      await db.update('app_users', 'id=' + eq(userId), { reset_code: code, reset_code_expires: new Date(expiresAt).toISOString() });
    },
    async findUserByResetCode(code) {
      const row = await db.selectOne('app_users', 'select=*&reset_code=' + eq(code));
      if (!row || !row.reset_code_expires || toMs(row.reset_code_expires) < Date.now()) return null;
      return mapUser(row);
    },
    async clearResetCode(userId) {
      await db.update('app_users', 'id=' + eq(userId), { reset_code: null, reset_code_expires: null });
    },
    async setVerifyToken(userId, token, expiresAt) {
      await db.update('app_users', 'id=' + eq(userId), { verify_token: token, verify_token_expires: new Date(expiresAt).toISOString() });
    },
    async findUserByVerifyToken(token) {
      const row = await db.selectOne('app_users', 'select=*&verify_token=' + eq(token));
      if (!row || !row.verify_token_expires || toMs(row.verify_token_expires) < Date.now()) return null;
      return mapUser(row);
    },
    async clearVerifyToken(userId) {
      await db.update('app_users', 'id=' + eq(userId), { verify_token: null, verify_token_expires: null });
    },

    async listOwnerIds() {
      const rows = await db.select('app_users', 'select=owner_id');
      return [...new Set(rows.map(r => r.owner_id).filter(Boolean))];
    },

    // --- sites ---
    async listSites(ownerId) {
      return (await db.select('sites', 'select=*&' + ownerFilter(ownerId) + '&order=created_at.asc')).map(mapSite);
    },
    async addSite(ownerId, name) {
      if (!ownerId) throw new Error('MonSys: addSite requires an ownerId');
      return mapSite(await db.insert('sites', { name, owner_id: ownerId }));
    },
    async updateSite(ownerId, id, patch) {
      const row = await db.update('sites', 'id=' + eq(id) + '&' + ownerFilter(ownerId), { name: patch.name });
      return row ? mapSite(row) : null;
    },
    async deleteSite(ownerId, id) {
      await db.remove('sites', 'id=' + eq(id) + '&' + ownerFilter(ownerId));
    },
    async findSite(ownerId, id) {
      const row = await db.selectOne('sites', 'select=*&id=' + eq(id) + '&' + ownerFilter(ownerId));
      return row ? mapSite(row) : null;
    },

    // --- nodes ---
    async listNodes(ownerId) {
      return (await db.select('nodes', 'select=*&' + ownerFilter(ownerId) + '&order=created_at.asc')).map(mapNode);
    },
    async listAllNodes() {
      return (await db.select('nodes', 'select=*&order=created_at.asc')).map(mapNode);
    },
    async findNode(ownerId, id) {
      const row = await db.selectOne('nodes', 'select=*&id=' + eq(id) + '&' + ownerFilter(ownerId));
      return row ? mapNode(row) : null;
    },
    async findNodeById(id) {
      const row = await db.selectOne('nodes', 'select=*&id=' + eq(id));
      return row ? mapNode(row) : null;
    },
    async addNode(ownerId, data) {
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
    },
    async updateNode(ownerId, id, patch) {
      const payload = {};
      if (patch.name !== undefined) payload.name = patch.name;
      if (patch.kind !== undefined) payload.kind = patch.kind;
      if (patch.siteId !== undefined) payload.site_id = patch.siteId;
      if (patch.monitor !== undefined) payload.monitor = patch.monitor;
      if (patch.thresholds !== undefined) payload.thresholds = patch.thresholds;
      if (patch.manualStatus !== undefined) payload.manual_status = patch.manualStatus;
      if (!Object.keys(payload).length) return this.findNode(ownerId, id);
      const row = await db.update('nodes', 'id=' + eq(id) + '&' + ownerFilter(ownerId), payload);
      return row ? mapNode(row) : null;
    },
    async deleteNode(ownerId, id) {
      await db.remove('nodes', 'id=' + eq(id) + '&' + ownerFilter(ownerId));
    },

    async recordCheck(nodeId, result) {
      const prevStatus = await db.rpc('record_check', {
        p_node_id: nodeId,
        p_status: result.status,
        p_latency_ms: typeof result.latencyMs === 'number' ? Math.round(result.latencyMs) : null,
        p_detail: result.detail || null
      });
      if (prevStatus === null) return null;
      return { prevStatus, node: await this.findNodeById(nodeId) };
    },

    async nodeHistory(nodeId, limit) {
      const rows = await db.select(
        'checks',
        'select=checked_at,status,latency_ms&node_id=' + eq(nodeId) + '&order=checked_at.desc&limit=' + (limit || 240)
      );
      return rows.map(r => ({ t: toMs(r.checked_at), status: r.status, latencyMs: r.latency_ms })).reverse();
    },

    async uptimeMap(days) {
      const rows = await db.rpc('node_uptime', { p_days: days });
      const out = {};
      for (const r of rows || []) out[r.node_id] = r.uptime_pct === null ? null : Number(r.uptime_pct);
      return out;
    },

    async dailyStatsFor(day) {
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
    },

    async trimChecks(hours) {
      try {
        await db.rpc('trim_checks', { p_keep_hours: hours });
      } catch (err) {
        console.warn('MonSys: trimming old checks failed -', err.message);
      }
    },

    // --- events ---
    async addEvent(evt) {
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
    },
    async listEvents(ownerId, limit) {
      return (await db.select('events', 'select=*&' + ownerFilter(ownerId) + '&order=at.desc&limit=' + (limit || 500))).map(mapEvent);
    },
    async listEventsForNode(ownerId, nodeId, limit) {
      return (await db.select(
        'events',
        'select=*&' + ownerFilter(ownerId) + '&node_id=' + eq(nodeId) + '&order=at.desc&limit=' + (limit || 100)
      )).map(mapEvent);
    },
    async eventsBetween(ownerId, fromIso, toIso) {
      return (await db.select(
        'events',
        'select=*&' + ownerFilter(ownerId) + '&at=gte.' + encodeURIComponent(fromIso) + '&at=lt.' + encodeURIComponent(toIso) + '&order=at.desc'
      )).map(mapEvent);
    },
    async ackEvent(ownerId, id, username) {
      const row = await db.update('events', 'id=' + eq(id) + '&' + ownerFilter(ownerId), {
        ack: true,
        acked_by: username || null,
        acked_at: new Date().toISOString()
      });
      return row ? mapEvent(row) : null;
    },

    // --- reports ---
    async addReport(ownerId, report) {
      const row = await db.upsert('reports', {
        owner_id: ownerId,
        day: report.date,
        generated_at: new Date(report.generatedAt || Date.now()).toISOString(),
        kpis: report.kpis,
        per_node: report.perNode,
        summary: report.summary
      });
      return mapReport(row);
    },
    async listReports(ownerId, limit) {
      return (await db.select('reports', 'select=*&' + ownerFilter(ownerId) + '&order=day.desc&limit=' + (limit || 90))).map(mapReport);
    },
    async findReport(ownerId, day) {
      const row = await db.selectOne('reports', 'select=*&' + ownerFilter(ownerId) + '&day=' + eq(day));
      return row ? mapReport(row) : null;
    },

    // --- settings ---
    async loadSettings(ownerId) {
      if (settingsCache.has(ownerId)) return settingsCache.get(ownerId);
      const row = await db.selectOne('settings', 'select=*&' + ownerFilter(ownerId));
      const merged = mergeSettings(row ? row.data : null);
      if (!row) await db.upsert('settings', { owner_id: ownerId, data: merged });
      settingsCache.set(ownerId, merged);
      return merged;
    },
    getCachedSettings(ownerId) {
      return settingsCache.get(ownerId) || DEFAULT_SETTINGS;
    },
    async updateSettings(ownerId, patch) {
      const current = await this.loadSettings(ownerId);
      const merged = Object.assign({}, current, patch);
      if (patch.notifications) {
        merged.notifications = Object.assign({}, current.notifications, patch.notifications);
        if (patch.notifications.notifyOn) {
          merged.notifications.notifyOn = Object.assign({}, current.notifications.notifyOn, patch.notifications.notifyOn);
        }
        if (patch.notifications.dailyReport) {
          merged.notifications.dailyReport = Object.assign({}, current.notifications.dailyReport, patch.notifications.dailyReport);
        }
        if (patch.notifications.email) {
          merged.notifications.email = Object.assign({}, current.notifications.email, patch.notifications.email);
        }
      }
      await db.upsert('settings', { owner_id: ownerId, data: merged });
      settingsCache.set(ownerId, merged);
      return merged;
    },
    async findOwnerByTelegramCode(code) {
      if (!code) return null;
      const rows = await db.select('settings', 'select=owner_id,data');
      for (const row of rows) {
        const stored = row.data && row.data.notifications;
        if (stored && stored.telegramLinkCode && stored.telegramLinkCode === code) return row.owner_id;
      }
      return null;
    },

    // --- AI agent: usage, transcript, conversations, reminders ---
    async getUsage(ownerId, period) {
      period = period || currentPeriod();
      const row = await db.selectOne('usage_periods', 'select=*&' + ownerFilter(ownerId) + '&period=' + eq(period));
      return { period, tokensUsed: row ? Number(row.tokens_used) : 0, requestsUsed: row ? row.requests_used : 0 };
    },
    async addUsage(ownerId, tokens) {
      await db.rpc('increment_usage', { p_owner_id: ownerId, p_period: currentPeriod(), p_tokens: Math.round(tokens) });
    },
    async addAgentMessage(ownerId, conversationId, role, content, tokensIn, tokensOut) {
      await db.insert('agent_messages', {
        owner_id: ownerId,
        conversation_id: conversationId,
        role,
        content,
        tokens_in: tokensIn ?? null,
        tokens_out: tokensOut ?? null
      });
    },
    async recentAgentMessages(ownerId, conversationId, limit) {
      const rows = await db.select(
        'agent_messages',
        'select=role,content,at&' + ownerFilter(ownerId) + '&conversation_id=' + eq(conversationId) + '&order=at.desc&limit=' + (limit || 20)
      );
      return rows.reverse().map(r => ({ role: r.role, content: r.content, at: toMs(r.at) }));
    },
    async listConversations(ownerId, limit) {
      const rows = await db.select(
        'agent_conversations',
        'select=id,title,updated_at&' + ownerFilter(ownerId) + '&order=updated_at.desc&limit=' + (limit || 50)
      );
      return rows.map(r => ({ id: r.id, title: r.title, updatedAt: toMs(r.updated_at) }));
    },
    async createConversation(ownerId, title) {
      const row = await db.insert('agent_conversations', { owner_id: ownerId, title: String(title || 'New chat').slice(0, 60) });
      return { id: row.id, title: row.title, updatedAt: toMs(row.updated_at) };
    },
    async renameConversation(ownerId, conversationId, title) {
      const row = await db.update(
        'agent_conversations',
        ownerFilter(ownerId) + '&id=' + eq(conversationId),
        { title: String(title || 'New chat').slice(0, 60) }
      );
      return row ? { id: row.id, title: row.title, updatedAt: toMs(row.updated_at) } : null;
    },
    async deleteConversation(ownerId, conversationId) {
      await db.remove('agent_conversations', ownerFilter(ownerId) + '&id=' + eq(conversationId));
    },
    async touchConversation(ownerId, conversationId) {
      await db.update('agent_conversations', ownerFilter(ownerId) + '&id=' + eq(conversationId), { updated_at: new Date().toISOString() });
    },

    async addReminder(ownerId, message, dueAt) {
      const row = await db.insert('agent_reminders', { owner_id: ownerId, message, due_at: new Date(dueAt).toISOString() });
      return { id: row.id, message: row.message, dueAt: toMs(row.due_at) };
    },
    async dueReminders() {
      const rows = await db.select('agent_reminders', 'select=*&fired=eq.false&due_at=lte.' + encodeURIComponent(new Date().toISOString()));
      return rows.map(r => ({ id: r.id, ownerId: r.owner_id, message: r.message, dueAt: toMs(r.due_at) }));
    },
    async markReminderFired(id) {
      await db.update('agent_reminders', 'id=' + eq(id), { fired: true });
    },

    // --- login sessions ---
    async createDbSession(token, userId, expiresAt) {
      await db.insert('app_sessions', { token, user_id: userId, expires_at: new Date(expiresAt).toISOString() });
    },
    async getDbSession(token) {
      const row = await db.selectOne('app_sessions', 'select=user_id,expires_at&token=' + eq(token));
      if (!row) return null;
      return { userId: row.user_id, expiresAt: toMs(row.expires_at) };
    },
    async deleteDbSession(token) {
      await db.remove('app_sessions', 'token=' + eq(token));
    }
  };
}
