// The check engine — a port of src/checker.js for the Workers runtime.
// HTTP checks are identical (fetch). TCP uses cloudflare:sockets instead of
// Node's net module. ICMP ping cannot run in a Worker at all (no raw
// sockets) — a ping node reports 'unknown' with an explanation rather than
// silently claiming to be healthy.
import { connect } from 'cloudflare:sockets';
import * as telegram from './telegram.js';
import * as email from './email.js';

function resolveHeaders(headers, config) {
  if (!headers || typeof headers !== 'object') return undefined;
  const out = {};
  for (const [key, rawValue] of Object.entries(headers)) {
    const value = String(rawValue);
    const match = /^\{\{\s*([A-Z0-9_]+)\s*\}\}$/.exec(value.trim());
    out[key] = match ? String((config.raw && config.raw[match[1]]) || '') : value;
  }
  return out;
}

function statusIsExpected(httpStatus, expectStatus) {
  if (expectStatus === undefined || expectStatus === null) return null;
  const list = Array.isArray(expectStatus) ? expectStatus : [expectStatus];
  if (!list.length) return null;
  return list.map(Number).includes(httpStatus);
}

function classifyHttp(httpStatus, latencyMs, warnMs, critMs, expectStatus) {
  const expected = statusIsExpected(httpStatus, expectStatus);
  if (expected === false) return httpStatus === 0 || httpStatus >= 500 ? 'down' : 'crit';
  if (expected !== true) {
    if (httpStatus === 0 || httpStatus >= 500) return 'down';
    if (httpStatus >= 400) return 'crit';
  }
  if (latencyMs != null && latencyMs > critMs) return 'crit';
  if (latencyMs != null && latencyMs > warnMs) return 'warn';
  return 'up';
}

function classifyReachable(ok, latencyMs, warnMs, critMs) {
  if (!ok) return 'down';
  if (latencyMs != null && latencyMs > critMs) return 'crit';
  if (latencyMs != null && latencyMs > warnMs) return 'warn';
  return 'up';
}

function readJsonPath(body, jsonPath) {
  let cursor = body;
  for (const key of String(jsonPath).split('.')) {
    if (cursor == null || typeof cursor !== 'object') return undefined;
    cursor = cursor[key];
  }
  return cursor;
}

async function checkHttp(url, timeoutMs, headers, jsonPath, config) {
  const start = Date.now();
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      headers: resolveHeaders(headers, config),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const latencyMs = Date.now() - start;
    if (!jsonPath) {
      res.body?.cancel().catch(() => {});
      return { httpStatus: res.status, latencyMs, detail: 'HTTP ' + res.status };
    }
    let jsonValue, parseError = null;
    try { jsonValue = readJsonPath(await res.json(), jsonPath); }
    catch (err) { parseError = 'response was not valid JSON'; }
    return { httpStatus: res.status, latencyMs, jsonValue, parseError, detail: 'HTTP ' + res.status };
  } catch (err) {
    const latencyMs = Date.now() - start;
    const isTimeout = err.name === 'TimeoutError' || err.name === 'AbortError';
    return { httpStatus: 0, latencyMs, detail: isTimeout ? 'Timed out after ' + timeoutMs + 'ms' : (err.message || 'Request failed') };
  }
}

async function checkTcp(host, port, timeoutMs) {
  const start = Date.now();
  let socket;
  try {
    socket = connect({ hostname: host, port: Number(port) });
    await Promise.race([
      socket.opened,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out after ' + timeoutMs + 'ms')), timeoutMs))
    ]);
    const latencyMs = Date.now() - start;
    await socket.close().catch(() => {});
    return { ok: true, latencyMs, detail: 'Connected' };
  } catch (err) {
    if (socket) await socket.close().catch(() => {});
    return { ok: false, latencyMs: Date.now() - start, detail: err.message || 'Connection failed' };
  }
}

async function checkNode(node, settings, config) {
  const timeoutMs = settings.timeoutMs || 10000;
  const warnMs = (node.thresholds && node.thresholds.warnMs) || settings.warnMs || 500;
  const critMs = (node.thresholds && node.thresholds.critMs) || settings.critMs || 2000;
  const monitor = node.monitor || { type: 'manual' };

  if (monitor.type === 'http') {
    const r = await checkHttp(monitor.url, timeoutMs, monitor.headers, monitor.jsonPath, config);
    let status = classifyHttp(r.httpStatus, r.latencyMs, warnMs, critMs, monitor.expectStatus);
    let detail = r.detail;

    if (monitor.jsonPath && status !== 'down') {
      if (r.parseError) {
        status = 'crit'; detail = r.parseError;
      } else if (r.jsonValue === undefined) {
        status = 'crit'; detail = monitor.jsonPath + ' missing from response';
      } else if (monitor.compare) {
        const num = Number(r.jsonValue);
        if (!Number.isFinite(num)) {
          status = 'crit';
          detail = monitor.jsonPath + ' = ' + String(r.jsonValue) + ' (not a number)';
        } else {
          const c = monitor.compare;
          const hit = (limit, dir) => limit !== undefined && limit !== null && (dir === 'above' ? num > Number(limit) : num < Number(limit));
          const unit = monitor.unit ? ' ' + monitor.unit : '';
          if (hit(c.critAbove, 'above')) { status = 'crit'; detail = monitor.jsonPath + ' = ' + num + unit + ' (critical above ' + c.critAbove + unit + ')'; }
          else if (hit(c.critBelow, 'below')) { status = 'crit'; detail = monitor.jsonPath + ' = ' + num + unit + ' (critical below ' + c.critBelow + unit + ')'; }
          else if (hit(c.warnAbove, 'above')) { status = status === 'up' ? 'warn' : status; detail = monitor.jsonPath + ' = ' + num + unit + ' (warning above ' + c.warnAbove + unit + ')'; }
          else if (hit(c.warnBelow, 'below')) { status = status === 'up' ? 'warn' : status; detail = monitor.jsonPath + ' = ' + num + unit + ' (warning below ' + c.warnBelow + unit + ')'; }
          else { detail = monitor.jsonPath + ' = ' + num + unit; }
        }
      } else {
        const actual = String(r.jsonValue);
        detail = monitor.jsonPath + ' = ' + actual;
        if (monitor.expectValue !== undefined && monitor.expectValue !== null) {
          const accepted = (Array.isArray(monitor.expectValue) ? monitor.expectValue : [monitor.expectValue]).map(String);
          if (!accepted.includes(actual)) {
            status = monitor.degradedValues && monitor.degradedValues.map(String).includes(actual) ? 'warn' : 'crit';
            detail = monitor.jsonPath + ' = ' + actual + ' (expected ' + accepted.join(' or ') + ')';
          }
        }
      }
    }
    return { status, latencyMs: r.latencyMs, detail };
  }

  if (monitor.type === 'tcp') {
    const r = await checkTcp(monitor.host, monitor.port, timeoutMs);
    return { status: classifyReachable(r.ok, r.latencyMs, warnMs, critMs), latencyMs: r.ok ? r.latencyMs : null, detail: r.detail };
  }

  if (monitor.type === 'ping') {
    return { status: 'unknown', latencyMs: null, detail: 'ICMP ping is not supported on this host — use a TCP port check instead' };
  }

  return { status: node.manualStatus || 'unknown', latencyMs: null, detail: 'Set manually' };
}

function severityForTransition(prevStatus, newStatus) {
  if (newStatus === 'down') return 'down';
  if (newStatus === 'crit') return 'crit';
  if (newStatus === 'warn') return 'warn';
  if (newStatus === 'up' && prevStatus !== 'up') return 'recovered';
  return 'info';
}

function messageFor(node, prevStatus, result) {
  if (result.status === 'down') return node.name + ' is down — ' + result.detail;
  if (result.status === 'crit') return node.name + ' is critical — ' + result.detail;
  if (result.status === 'warn') return node.name + ' is degraded — ' + result.detail;
  if (result.status === 'up' && prevStatus !== 'up') return node.name + ' recovered — ' + result.detail;
  return node.name + ' — ' + result.detail;
}

async function notifyWebhook(settings, payload) {
  const url = settings.notifications && settings.notifications.webhookUrl;
  if (!url) return;
  try {
    await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(5000) });
  } catch (err) {
    console.warn('webhook failed:', err.message);
  }
}

const SEVERITY_ICON = { down: '🔴', crit: '🟠', warn: '🟡', recovered: '🟢', info: 'ℹ️' };

function wantsNotification(settings, severity) {
  const on = (settings.notifications && settings.notifications.notifyOn) || {};
  return on[severity] === true;
}

async function notifyTelegram(config, settings, severity, node, siteName, detail) {
  const chatId = settings.notifications && settings.notifications.telegramChatId;
  if (!chatId || !telegram.isConfigured(config)) return;
  const icon = SEVERITY_ICON[severity] || 'ℹ️';
  const headline = { down: 'is DOWN', crit: 'is CRITICAL', warn: 'is degraded', recovered: 'recovered' }[severity] || 'changed';
  const lines = [
    icon + ' <b>' + telegram.esc(node.name) + '</b> ' + headline,
    'Site: ' + telegram.esc(siteName || 'Unknown'),
    detail ? telegram.esc(detail) : null
  ].filter(Boolean);
  await telegram.send(config, chatId, lines.join('\n'));
}

function targetOf(node) {
  const m = node.monitor;
  if (!m) return null;
  if (m.type === 'http') return m.url;
  if (m.type === 'tcp' || m.type === 'ping') return m.host + (m.port ? ':' + m.port : '');
  return null;
}

async function resolveEmailAddress(store, ownerId, settings) {
  const explicit = settings.notifications && settings.notifications.email && settings.notifications.email.address;
  if (explicit) return explicit;
  try {
    const owner = await store.findUserById(ownerId);
    return owner ? owner.email : null;
  } catch (err) {
    return null;
  }
}

async function notifyEmail(config, store, ownerId, settings, severity, node, siteName, detail, at) {
  const emailPrefs = settings.notifications && settings.notifications.email;
  if (!emailPrefs || emailPrefs.enabled === false || !email.isConfigured(config)) return;
  const to = await resolveEmailAddress(store, ownerId, settings);
  if (!to) return;
  await email.sendAlert(config, to, severity, node, siteName, targetOf(node), detail, at);
}

async function dispatchAlert(config, store, ownerId, settings, severity, evt, node) {
  if (!wantsNotification(settings, severity)) return;
  let siteName = null;
  try {
    const site = await store.findSite(ownerId, node.siteId);
    siteName = site ? site.name : null;
  } catch (err) { /* a missing site name is not worth losing the alert over */ }
  await Promise.all([
    notifyWebhook(settings, { event: evt, node: { id: node.id, name: node.name, kind: node.kind }, site: siteName })
      .catch(err => console.warn('webhook failed:', err.message)),
    notifyTelegram(config, settings, severity, node, siteName, evt.detail).catch(err => console.warn('telegram failed:', err.message)),
    notifyEmail(config, store, ownerId, settings, severity, node, siteName, evt.detail, evt.at).catch(err => console.warn('email failed:', err.message))
  ]);
}

// Runs one check for a single node, records it, and alerts on a real status
// transition. Shared by the "Run check now" API and the scheduled cron.
export async function performCheck(config, store, node, settings) {
  settings = settings || (await store.loadSettings(node.ownerId));
  let result;
  try { result = await checkNode(node, settings, config); }
  catch (err) { result = { status: 'down', latencyMs: null, detail: err.message || 'Check failed' }; }

  const outcome = await store.recordCheck(node.id, result);
  if (!outcome) return null;
  const { prevStatus } = outcome;
  if (prevStatus !== 'unknown' && prevStatus !== result.status) {
    const severity = severityForTransition(prevStatus, result.status);
    const evt = await store.addEvent({
      ownerId: node.ownerId, nodeId: node.id, siteId: node.siteId, severity,
      message: messageFor(node, prevStatus, result), detail: result.detail
    });
    await dispatchAlert(config, store, node.ownerId, settings, severity, evt, node);
  }
  return outcome.node;
}

function isoDate(d) { return d.toISOString().slice(0, 10); }

export async function buildDailyReport(store, ownerId, date) {
  const nodes = await store.listNodes(ownerId);
  const stats = await store.dailyStatsFor(date);
  const events = await store.eventsBetween(ownerId, date + 'T00:00:00Z', date + 'T23:59:59.999Z');
  let totalChecks = 0, totalUp = 0, totalIncidents = 0;
  const perNode = nodes.map(n => {
    const ds = stats[n.id];
    const checks = ds ? ds.checks : 0;
    const upChecks = ds ? ds.upChecks : 0;
    const incidents = ds ? ds.incidents : 0;
    const avgLatency = ds && ds.latencyCount ? Math.round(ds.latencySum / ds.latencyCount) : null;
    totalChecks += checks; totalUp += upChecks; totalIncidents += incidents;
    return { nodeId: n.id, name: n.name, siteId: n.siteId, uptimePct: checks ? Number(((upChecks / checks) * 100).toFixed(2)) : null, incidents, avgLatency, checks };
  });
  const avgUptime = totalChecks ? Number(((totalUp / totalChecks) * 100).toFixed(2)) : null;
  const downEvents = events.filter(e => e.severity === 'down');
  const worst = perNode.filter(p => p.checks > 0).sort((a, b) => (a.uptimePct ?? 100) - (b.uptimePct ?? 100)).slice(0, 3);

  const summaryParts = [];
  summaryParts.push(avgUptime != null ? 'Average availability across ' + nodes.length + ' node(s) was ' + avgUptime + '%.' : 'No checks were recorded today.');
  if (totalIncidents > 0) {
    const nameById = new Map(nodes.map(n => [n.id, n.name]));
    const affected = perNode.filter(p => p.incidents > 0).map(p => p.name);
    for (const e of downEvents) {
      const nm = nameById.get(e.nodeId);
      if (nm && !affected.includes(nm)) affected.push(nm);
    }
    summaryParts.push(totalIncidents + ' outage' + (totalIncidents === 1 ? '' : 's') + (affected.length ? ' recorded, affecting: ' + affected.join(', ') + '.' : ' recorded.'));
  } else {
    summaryParts.push('No outages recorded today.');
  }
  if (worst.length && worst[0].uptimePct != null && worst[0].uptimePct < 100) {
    summaryParts.push('Lowest availability today: ' + worst.map(w => w.name + ' (' + w.uptimePct + '%)').join(', ') + '.');
  }

  return {
    date, generatedAt: Date.now(),
    kpis: { avgUptime, totalIncidents, eventsLogged: events.length, nodesMonitored: nodes.length },
    perNode, summary: summaryParts.join(' ')
  };
}

async function finalizeFinishedDays(store, ownerId) {
  const today = isoDate(new Date());
  if ((await store.listNodes(ownerId)).length === 0) return;
  for (let back = 1; back <= 7; back++) {
    const date = isoDate(new Date(Date.now() - back * 24 * 60 * 60 * 1000));
    if (date === today) continue;
    if (await store.findReport(ownerId, date)) continue;
    const report = await buildDailyReport(store, ownerId, date);
    if (report.kpis.avgUptime === null && report.kpis.eventsLogged === 0) continue;
    await store.addReport(ownerId, report);
  }
}

function localHourFor(timezone) {
  try { return Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hour12: false, timeZone: timezone }).format(new Date())); }
  catch (err) { return new Date().getUTCHours(); }
}
function localDateFor(timezone) {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(new Date()); }
  catch (err) { return isoDate(new Date()); }
}

function formatReportForTelegram(report, dateLabel) {
  const k = report.kpis || {};
  const lines = [
    '📊 <b>MonSys daily report</b> — ' + telegram.esc(dateLabel), '',
    'Availability: <b>' + (k.avgUptime == null ? 'n/a' : k.avgUptime + '%') + '</b>',
    'Outages: <b>' + (k.totalIncidents || 0) + '</b>',
    'Nodes monitored: <b>' + (k.nodesMonitored || 0) + '</b>'
  ];
  const troubled = (report.perNode || []).filter(p => p.uptimePct != null && p.uptimePct < 100).sort((a, b) => a.uptimePct - b.uptimePct).slice(0, 5);
  if (troubled.length) {
    lines.push('', '<b>Lowest availability</b>');
    for (const p of troubled) lines.push('• ' + telegram.esc(p.name) + ' — ' + p.uptimePct + '%');
  } else {
    lines.push('', 'Everything stayed up all day. ✅');
  }
  return lines.join('\n');
}

async function sendDueDailyReports(config, store, ownerId, settings) {
  const prefs = (settings.notifications && settings.notifications.dailyReport) || {};
  if (!prefs.enabled) return;
  const chatId = settings.notifications && settings.notifications.telegramChatId;
  const webhookUrl = settings.notifications && settings.notifications.webhookUrl;
  if (!chatId && !webhookUrl) return;

  const timezone = (settings.notifications && settings.notifications.timezone) || 'UTC';
  const today = localDateFor(timezone);
  if (prefs.lastSentFor === today) return;
  if (localHourFor(timezone) < Number(prefs.hour == null ? 21 : prefs.hour)) return;

  const report = await buildDailyReport(store, ownerId, today);
  if (chatId && telegram.isConfigured(config)) await telegram.send(config, chatId, formatReportForTelegram(report, today));
  if (webhookUrl) await notifyWebhook(settings, { dailyReport: report }).catch(() => {});
  await store.updateSettings(ownerId, { notifications: { dailyReport: Object.assign({}, prefs, { lastSentFor: today }) } });
}

async function deliverDueReminders(config, store) {
  let due;
  try { due = await store.dueReminders(); }
  catch (err) { return; } // migrations/002 not run yet — the assistant is opt-in

  for (const reminder of due) {
    try {
      const settings = await store.loadSettings(reminder.ownerId);
      const chatId = settings.notifications && settings.notifications.telegramChatId;
      if (chatId && telegram.isConfigured(config)) {
        await telegram.send(config, chatId, '⏰ <b>Reminder</b>\n' + telegram.esc(reminder.message));
      }
      await store.markReminderFired(reminder.id);
    } catch (err) {
      console.error('failed to deliver reminder ' + reminder.id + ' -', err.message);
    }
  }
}

// Per-account housekeeping run once per scheduled cycle: finish any report
// that's due, send the end-of-day digest, deliver reminders the AI agent set.
export async function runAccountMaintenance(config, store) {
  let ownerIds;
  try { ownerIds = await store.listOwnerIds(); }
  catch (err) { console.error('could not list accounts -', err.message); return; }

  for (const ownerId of ownerIds) {
    try {
      const settings = await store.loadSettings(ownerId);
      await finalizeFinishedDays(store, ownerId);
      await sendDueDailyReports(config, store, ownerId, settings);
    } catch (err) {
      console.error('maintenance failed for account ' + ownerId + ' -', err.message);
    }
  }
  await deliverDueReminders(config, store);
}

export { checkNode };
