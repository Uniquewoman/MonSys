'use strict';
const net = require('net');
const os = require('os');
const { execFile } = require('child_process');
const telegram = require('./telegram');
const email = require('./email');

// A header value of "{{ENV_NAME}}" is replaced with that environment variable
// at check time. This keeps API keys and tokens in .env rather than saved into
// the nodes table, so a database dump never leaks the credentials a check uses.
function resolveHeaders(headers) {
  if (!headers || typeof headers !== 'object') return undefined;
  const out = {};
  for (const [key, rawValue] of Object.entries(headers)) {
    const value = String(rawValue);
    const match = /^\{\{\s*([A-Z0-9_]+)\s*\}\}$/.exec(value.trim());
    out[key] = match ? (process.env[match[1]] || '') : value;
  }
  return out;
}

// `expectStatus` lets a node declare what "healthy" actually looks like for
// it. Plenty of real endpoints answer 401/403 when reached without credentials
// yet are perfectly up — without this they would raise a false alarm on every
// single check, which is worse than no monitoring at all.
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

// Walks a dotted path like "nodes.supabase_db.status" through a parsed body.
function readJsonPath(body, jsonPath) {
  let cursor = body;
  for (const key of String(jsonPath).split('.')) {
    if (cursor == null || typeof cursor !== 'object') return undefined;
    cursor = cursor[key];
  }
  return cursor;
}

function checkHttp(url, timeoutMs, headers, jsonPath) {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, {
    signal: controller.signal,
    redirect: 'follow',
    headers: resolveHeaders(headers)
  })
    .then(async res => {
      const latencyMs = Date.now() - start;
      // Only read the body when a node actually asks us to inspect it —
      // otherwise discard it so large pages don't get pulled every minute.
      if (!jsonPath) {
        if (res.body && typeof res.body.cancel === 'function') {
          res.body.cancel().catch(() => {});
        }
        return { httpStatus: res.status, latencyMs, detail: 'HTTP ' + res.status };
      }
      let jsonValue, parseError = null;
      try {
        jsonValue = readJsonPath(await res.json(), jsonPath);
      } catch (err) {
        parseError = 'response was not valid JSON';
      }
      return {
        httpStatus: res.status,
        latencyMs,
        jsonValue,
        parseError,
        detail: 'HTTP ' + res.status
      };
    })
    .catch(err => {
      const latencyMs = Date.now() - start;
      const causeMsg = err.cause && (err.cause.code || err.cause.message);
      const detail = err.name === 'AbortError'
        ? 'Timed out after ' + timeoutMs + 'ms'
        : (causeMsg || err.message || 'Request failed');
      return { httpStatus: 0, latencyMs, detail };
    })
    .finally(() => clearTimeout(timer));
}

function checkTcp(host, port, timeoutMs) {
  return new Promise(resolve => {
    const start = Date.now();
    const socket = new net.Socket();
    let done = false;
    function finish(ok, detail) {
      if (done) return;
      done = true;
      socket.destroy();
      resolve({ ok, latencyMs: Date.now() - start, detail });
    }
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true, 'Connected'));
    socket.once('timeout', () => finish(false, 'Timed out after ' + timeoutMs + 'ms'));
    socket.once('error', err => finish(false, err.message || 'Connection failed'));
    socket.connect(port, host);
  });
}

function checkPing(host, timeoutMs) {
  const isWin = os.platform() === 'win32';
  const timeoutSec = Math.max(1, Math.round(timeoutMs / 1000));
  const args = isWin
    ? ['-n', '1', '-w', String(timeoutMs), host]
    : ['-c', '1', '-W', String(timeoutSec), host];
  const start = Date.now();
  return new Promise(resolve => {
    execFile('ping', args, { timeout: timeoutMs + 2000 }, (error, stdout) => {
      const latencyMs = Date.now() - start;
      const out = String(stdout || '');

      // Windows prints "Reply from x.x.x.x: Destination host unreachable" and
      // still exits 0, so trusting the exit code alone would report a dead
      // host as healthy. Demand positive proof of a round trip instead: an
      // explicit failure phrase loses, and only a measured time wins.
      const failure = /destination (host|net) unreachable|request timed out|100% (packet )?loss|general failure|could not find host|unknown host|name or service not known/i.exec(out);
      if (failure) {
        resolve({ ok: false, latencyMs, detail: failure[0].replace(/\s+/g, ' ').trim() });
        return;
      }
      if (error) {
        resolve({ ok: false, latencyMs, detail: 'No reply from host' });
        return;
      }
      const match = /time[=<]\s*([\d.]+)\s*ms/i.exec(out);
      if (!match) {
        resolve({ ok: false, latencyMs, detail: 'No reply from host' });
        return;
      }
      const measured = Math.round(parseFloat(match[1]));
      resolve({ ok: true, latencyMs: measured, detail: 'Replied in ' + measured + 'ms' });
    });
  });
}

async function checkNode(node, settings) {
  const timeoutMs = settings.timeoutMs || 10000;
  const warnMs = (node.thresholds && node.thresholds.warnMs) || settings.warnMs || 500;
  const critMs = (node.thresholds && node.thresholds.critMs) || settings.critMs || 2000;
  const monitor = node.monitor || { type: 'manual' };

  if (monitor.type === 'http') {
    const r = await checkHttp(monitor.url, timeoutMs, monitor.headers, monitor.jsonPath);
    let status = classifyHttp(r.httpStatus, r.latencyMs, warnMs, critMs, monitor.expectStatus);
    let detail = r.detail;

    // A node can assert on a value inside the JSON body, which is how deep
    // health endpoints get monitored: a service can answer HTTP 200 while
    // reporting internally that one of its own dependencies is broken.
    if (monitor.jsonPath && status !== 'down') {
      if (r.parseError) {
        status = 'crit';
        detail = r.parseError;
      } else if (r.jsonValue === undefined) {
        status = 'crit';
        detail = monitor.jsonPath + ' missing from response';
      } else if (monitor.compare) {
        // Numeric rule: disk usage, queue depth, free space, a credit balance
        // — anything where the number itself decides how bad things are.
        const num = Number(r.jsonValue);
        if (!Number.isFinite(num)) {
          status = 'crit';
          detail = monitor.jsonPath + ' = ' + String(r.jsonValue) + ' (not a number)';
        } else {
          const c = monitor.compare;
          const hit = (limit, dir) =>
            limit !== undefined && limit !== null &&
            (dir === 'above' ? num > Number(limit) : num < Number(limit));
          const unit = monitor.unit ? ' ' + monitor.unit : '';
          if (hit(c.critAbove, 'above')) {
            status = 'crit';
            detail = monitor.jsonPath + ' = ' + num + unit + ' (critical above ' + c.critAbove + unit + ')';
          } else if (hit(c.critBelow, 'below')) {
            status = 'crit';
            detail = monitor.jsonPath + ' = ' + num + unit + ' (critical below ' + c.critBelow + unit + ')';
          } else if (hit(c.warnAbove, 'above')) {
            status = status === 'up' ? 'warn' : status;
            detail = monitor.jsonPath + ' = ' + num + unit + ' (warning above ' + c.warnAbove + unit + ')';
          } else if (hit(c.warnBelow, 'below')) {
            status = status === 'up' ? 'warn' : status;
            detail = monitor.jsonPath + ' = ' + num + unit + ' (warning below ' + c.warnBelow + unit + ')';
          } else {
            detail = monitor.jsonPath + ' = ' + num + unit;
          }
        }
      } else {
        const actual = String(r.jsonValue);
        detail = monitor.jsonPath + ' = ' + actual;
        if (monitor.expectValue !== undefined && monitor.expectValue !== null) {
          const accepted = (Array.isArray(monitor.expectValue) ? monitor.expectValue : [monitor.expectValue])
            .map(String);
          if (!accepted.includes(actual)) {
            status = monitor.degradedValues && monitor.degradedValues.map(String).includes(actual)
              ? 'warn'
              : 'crit';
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
    const r = await checkPing(monitor.host, timeoutMs);
    return { status: classifyReachable(r.ok, r.latencyMs, warnMs, critMs), latencyMs: r.ok ? r.latencyMs : null, detail: r.detail };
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
  if (result.status === 'up' && prevStatus !== 'up') {
    return node.name + ' recovered — ' + result.detail;
  }
  return node.name + ' — ' + result.detail;
}

async function notifyWebhook(settings, payload) {
  const url = settings.notifications && settings.notifications.webhookUrl;
  if (!url) return;
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch (err) {
    console.warn('MonSys: webhook notification failed -', err.message);
  }
}

const SEVERITY_ICON = { down: '🔴', crit: '🟠', warn: '🟡', recovered: '🟢', info: 'ℹ️' };

// The account owner picked which transitions are worth a notification; an
// unknown severity is never pushed, so adding a new one stays opt-in.
function wantsNotification(settings, severity) {
  const on = (settings.notifications && settings.notifications.notifyOn) || {};
  return on[severity] === true;
}

async function notifyTelegram(settings, severity, node, siteName, detail) {
  const chatId = settings.notifications && settings.notifications.telegramChatId;
  if (!chatId || !telegram.isConfigured()) return;
  const icon = SEVERITY_ICON[severity] || 'ℹ️';
  const headline = {
    down: 'is DOWN',
    crit: 'is CRITICAL',
    warn: 'is degraded',
    recovered: 'recovered'
  }[severity] || 'changed';
  const lines = [
    icon + ' <b>' + telegram.esc(node.name) + '</b> ' + headline,
    'Site: ' + telegram.esc(siteName || 'Unknown'),
    detail ? telegram.esc(detail) : null
  ].filter(Boolean);
  await telegram.send(chatId, lines.join('\n'));
}

// What a developer actually wants to see in an alert: the address being
// checked, not just the node's display name.
function targetOf(node) {
  const m = node.monitor;
  if (!m) return null;
  if (m.type === 'http') return m.url;
  if (m.type === 'tcp' || m.type === 'ping') return m.host + (m.port ? ':' + m.port : '');
  return null;
}

// An explicit address always wins; otherwise this falls back to the email
// the account owner signed up with, so email alerts work with zero setup.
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

async function notifyEmail(store, ownerId, settings, severity, node, siteName, detail, at) {
  const emailPrefs = settings.notifications && settings.notifications.email;
  if (!emailPrefs || emailPrefs.enabled === false || !email.isConfigured()) return;
  const to = await resolveEmailAddress(store, ownerId, settings);
  if (!to) return;
  await email.sendAlert(to, severity, node, siteName, targetOf(node), detail, at);
}

// Fans one alert out to every channel the account has configured. Failures
// are contained per channel so a dead webhook cannot suppress the other
// channels (or the check cycle behind it).
async function dispatchAlert(store, ownerId, settings, severity, evt, node) {
  if (!wantsNotification(settings, severity)) return;
  let siteName = null;
  try {
    const site = await store.findSite(ownerId, node.siteId);
    siteName = site ? site.name : null;
  } catch (err) {
    // A missing site name is not worth losing the alert over.
  }
  await Promise.all([
    notifyWebhook(settings, {
      event: evt,
      node: { id: node.id, name: node.name, kind: node.kind },
      site: siteName
    }).catch(err => console.warn('MonSys: webhook failed -', err.message)),
    notifyTelegram(settings, severity, node, siteName, evt.detail)
      .catch(err => console.warn('MonSys: telegram failed -', err.message)),
    notifyEmail(store, ownerId, settings, severity, node, siteName, evt.detail, evt.at)
      .catch(err => console.warn('MonSys: email failed -', err.message))
  ]);
}

// Runs one check for a single node: performs the probe, records the result,
// and — if this crossed a real status boundary — logs an event and notifies
// the account that owns it. Shared by the automatic loop and the "Run check
// now" API so both produce the same alerts, not just the automatic one.
async function performCheck(store, node, settings) {
  settings = settings || (await store.loadSettings(node.ownerId));
  let result;
  try {
    result = await checkNode(node, settings);
  } catch (err) {
    result = { status: 'down', latencyMs: null, detail: err.message || 'Check failed' };
  }
  const outcome = await store.recordCheck(node.id, result);
  if (!outcome) return null;
  const { prevStatus } = outcome;
  if (prevStatus !== 'unknown' && prevStatus !== result.status) {
    const severity = severityForTransition(prevStatus, result.status);
    const evt = await store.addEvent({
      ownerId: node.ownerId,
      nodeId: node.id,
      siteId: node.siteId,
      severity,
      message: messageFor(node, prevStatus, result),
      detail: result.detail
    });
    await dispatchAlert(store, node.ownerId, settings, severity, evt, node);
  }
  return outcome.node;
}

// One pass over every account's nodes. Settings are loaded once per account
// rather than once per node, so an account with 50 nodes still costs one read.
async function runOnce(store) {
  const nodes = await store.listAllNodes();
  const settingsByOwner = new Map();
  for (const ownerId of new Set(nodes.map(n => n.ownerId))) {
    try {
      settingsByOwner.set(ownerId, await store.loadSettings(ownerId));
    } catch (err) {
      console.error('MonSys: could not load settings for account ' + ownerId + ' -', err.message);
    }
  }
  await Promise.all(nodes.map(async node => {
    if (!node.monitor || node.monitor.type === 'manual') return;
    const settings = settingsByOwner.get(node.ownerId);
    if (!settings) return;
    try {
      await performCheck(store, node, settings);
    } catch (err) {
      // One node failing to record must not abort the whole cycle.
      console.error('MonSys: check failed for ' + node.name + ' -', err.message);
    }
  }));
}

function isoDate(d) { return d.toISOString().slice(0, 10); }

async function buildDailyReport(store, ownerId, date) {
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
    totalChecks += checks;
    totalUp += upChecks;
    totalIncidents += incidents;
    return {
      nodeId: n.id,
      name: n.name,
      siteId: n.siteId,
      uptimePct: checks ? Number(((upChecks / checks) * 100).toFixed(2)) : null,
      incidents,
      avgLatency,
      checks
    };
  });
  const avgUptime = totalChecks ? Number(((totalUp / totalChecks) * 100).toFixed(2)) : null;
  const downEvents = events.filter(e => e.severity === 'down');
  const worst = perNode
    .filter(p => p.checks > 0)
    .sort((a, b) => (a.uptimePct ?? 100) - (b.uptimePct ?? 100))
    .slice(0, 3);

  const summaryParts = [];
  if (avgUptime != null) {
    summaryParts.push('Average availability across ' + nodes.length + ' node(s) was ' + avgUptime + '%.');
  } else {
    summaryParts.push('No checks were recorded today.');
  }
  // Count outages from the daily aggregate rather than from alert events: a
  // node that is already down the first time it is ever checked records an
  // incident but no transition alert, and the summary must still mention it.
  if (totalIncidents > 0) {
    const nameById = new Map(nodes.map(n => [n.id, n.name]));
    const affected = perNode.filter(p => p.incidents > 0).map(p => p.name);
    for (const e of downEvents) {
      const nm = nameById.get(e.nodeId);
      if (nm && !affected.includes(nm)) affected.push(nm);
    }
    summaryParts.push(
      totalIncidents + ' outage' + (totalIncidents === 1 ? '' : 's') +
      (affected.length ? ' recorded, affecting: ' + affected.join(', ') + '.' : ' recorded.')
    );
  } else {
    summaryParts.push('No outages recorded today.');
  }
  if (worst.length && worst[0].uptimePct != null && worst[0].uptimePct < 100) {
    summaryParts.push('Lowest availability today: ' + worst.map(w => w.name + ' (' + w.uptimePct + '%)').join(', ') + '.');
  }

  return {
    date,
    generatedAt: Date.now(),
    kpis: {
      avgUptime,
      totalIncidents,
      eventsLogged: events.length,
      nodesMonitored: nodes.length
    },
    perNode,
    summary: summaryParts.join(' ')
  };
}

// Closes the books on any day that has ended without a report yet. Looping
// back over recent days (rather than only yesterday) means a server that was
// switched off for a while still fills in the reports it missed.
async function finalizeFinishedDays(store, ownerId) {
  const today = isoDate(new Date());
  if ((await store.listNodes(ownerId)).length === 0) return;
  for (let back = 1; back <= 7; back++) {
    const date = isoDate(new Date(Date.now() - back * 24 * 60 * 60 * 1000));
    if (date === today) continue;
    if (await store.findReport(ownerId, date)) continue;
    const report = await buildDailyReport(store, ownerId, date);
    if (report.kpis.avgUptime === null && report.kpis.eventsLogged === 0) continue; // nothing happened
    await store.addReport(ownerId, report);
    console.log('MonSys: generated daily report for ' + date + ' (account ' + ownerId + ')');
  }
}

// The hour where the account owner lives, not where the server happens to be
// hosted — a report headed "end of day" should arrive at the end of *their*
// day. An unrecognised timezone falls back to the server clock.
function localHourFor(timezone) {
  try {
    return Number(
      new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hour12: false, timeZone: timezone })
        .format(new Date())
    );
  } catch (err) {
    return new Date().getHours();
  }
}

function localDateFor(timezone) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(new Date());
  } catch (err) {
    return isoDate(new Date());
  }
}

function formatReportForTelegram(report, dateLabel) {
  const k = report.kpis || {};
  const lines = [
    '📊 <b>MonSys daily report</b> — ' + telegram.esc(dateLabel),
    '',
    'Availability: <b>' + (k.avgUptime == null ? 'n/a' : k.avgUptime + '%') + '</b>',
    'Outages: <b>' + (k.totalIncidents || 0) + '</b>',
    'Nodes monitored: <b>' + (k.nodesMonitored || 0) + '</b>'
  ];
  const troubled = (report.perNode || [])
    .filter(p => p.uptimePct != null && p.uptimePct < 100)
    .sort((a, b) => a.uptimePct - b.uptimePct)
    .slice(0, 5);
  if (troubled.length) {
    lines.push('', '<b>Lowest availability</b>');
    for (const p of troubled) {
      lines.push('• ' + telegram.esc(p.name) + ' — ' + p.uptimePct + '%');
    }
  } else {
    lines.push('', 'Everything stayed up all day. ✅');
  }
  return lines.join('\n');
}

// Sends the end-of-day summary once per account per local day, at the hour
// that account chose. The "already sent" marker lives in the account's stored
// settings, so a restart cannot cause a second copy to go out.
async function sendDueDailyReports(store, ownerId, settings) {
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
  if (chatId) await notifyTelegramReport(settings, report, today);
  if (webhookUrl) {
    await notifyWebhook(settings, { dailyReport: report }).catch(() => {});
  }
  await store.updateSettings(ownerId, {
    notifications: { dailyReport: Object.assign({}, prefs, { lastSentFor: today }) }
  });
  console.log('MonSys: sent the daily report for ' + today + ' (account ' + ownerId + ')');
}

async function notifyTelegramReport(settings, report, dateLabel) {
  const chatId = settings.notifications && settings.notifications.telegramChatId;
  if (!chatId || !telegram.isConfigured()) return;
  await telegram.send(chatId, formatReportForTelegram(report, dateLabel));
}

// Housekeeping that runs once per account per cycle, kept off the hot check
// path so a slow report cannot delay the next round of probes.
// Delivers any reminder the agent's set_reminder tool scheduled that has now
// come due. Reused the same delivery path as an alert (Telegram) rather than
// inventing a second one.
let warnedRemindersUnavailable = false;
async function deliverDueReminders(store) {
  let due;
  try {
    due = await store.dueReminders();
  } catch (err) {
    // Before migrations/002_agent_usage.sql is applied this table does not
    // exist yet; the assistant is an opt-in feature, so stay quiet after the
    // first warning instead of logging every 60s tick until it is run.
    if (!warnedRemindersUnavailable) {
      console.warn('MonSys: reminders are unavailable (' + err.message + ') - run migrations/002_agent_usage.sql to enable the assistant');
      warnedRemindersUnavailable = true;
    }
    return;
  }
  for (const reminder of due) {
    try {
      const settings = await store.loadSettings(reminder.ownerId);
      const chatId = settings.notifications && settings.notifications.telegramChatId;
      if (chatId && telegram.isConfigured()) {
        await telegram.send(chatId, '⏰ <b>Reminder</b>\n' + telegram.esc(reminder.message));
      }
      await store.markReminderFired(reminder.id);
    } catch (err) {
      console.error('MonSys: failed to deliver reminder ' + reminder.id + ' -', err.message);
    }
  }
}

async function runAccountMaintenance(store) {
  let ownerIds;
  try {
    ownerIds = await store.listOwnerIds();
  } catch (err) {
    console.error('MonSys: could not list accounts -', err.message);
    return;
  }
  for (const ownerId of ownerIds) {
    try {
      const settings = await store.loadSettings(ownerId);
      await finalizeFinishedDays(store, ownerId);
      await sendDueDailyReports(store, ownerId, settings);
    } catch (err) {
      console.error('MonSys: maintenance failed for account ' + ownerId + ' -', err.message);
    }
  }
  await deliverDueReminders(store);
}

function startChecker(store) {
  let stopped = false;
  let timer = null;
  async function tick() {
    if (stopped) return;
    try {
      await runOnce(store);
    } catch (err) {
      console.error('MonSys checker error:', err.message);
    }
    try {
      await runAccountMaintenance(store);
    } catch (err) {
      console.error('MonSys maintenance error:', err.message);
    }
    try {
      await store.trimChecks();
    } catch (err) {
      console.error('MonSys trim error:', err.message);
    }
    if (stopped) return;
    // Accounts can each pick their own interval, so the loop ticks at the
    // shortest one and every node is simply checked on the next tick.
    let intervalSec = 60;
    try {
      const all = (await store.listOwnerIds()).map(id => store.getCachedSettings(id).checkIntervalSec || 60);
      if (all.length) intervalSec = Math.min(...all);
    } catch (err) {
      // Keep the default rather than stopping the loop.
    }
    timer = setTimeout(tick, Math.max(15, intervalSec) * 1000);
  }
  tick();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

module.exports = {
  startChecker,
  runOnce,
  checkNode,
  performCheck,
  buildDailyReport,
  // Pure helpers, exported for the unit tests.
  statusIsExpected,
  classifyHttp,
  classifyReachable,
  readJsonPath,
  severityForTransition
};
