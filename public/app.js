'use strict';

const SEV = {
  up: { color: '#16A34A', label: 'Healthy' },
  warn: { color: '#D97706', label: 'Warning' },
  crit: { color: '#DC2626', label: 'Critical' },
  down: { color: '#7F1D1D', label: 'Down' },
  unknown: { color: '#9CA3AF', label: 'Unknown' }
};
const KIND_LABELS = {
  website: 'Website', api: 'API', database: 'Database', service: 'Service',
  llm: 'LLM', server: 'Server', device: 'Device', network: 'Network'
};
const MONITOR_LABELS = { http: 'HTTP check', tcp: 'TCP port check', ping: 'Ping (ICMP)', manual: 'Manual' };

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// The icon reflects the field's current state, not the action the button
// performs: a slashed eye means "hidden right now", an open eye means
// "visible right now" — matching how the rest of the app's status icons work.
const EYE_OFF_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 10 8 10 8a13.16 13.16 0 0 1-1.67 2.68M6.61 6.61A13.526 13.526 0 0 0 2 12s3 8 10 8a9.74 9.74 0 0 0 5.39-1.61M14.12 14.12a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
const EYE_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8Z"/><circle cx="12" cy="12" r="3"/></svg>';

// Wraps a password field's markup with a show/hide toggle button. Kept as one
// helper so every password field in the app (login, signup, change/reset
// password) behaves and looks identical instead of five separate copies.
function passwordFieldHtml(id, attrs) {
  return `<div class="password-field">
    <input id="${id}" type="password" ${attrs || ''}>
    <button type="button" class="password-toggle" onclick="togglePasswordVisibility(this)" aria-label="Show password" tabindex="-1">${EYE_OFF_SVG}</button>
  </div>`;
}

function togglePasswordVisibility(btn) {
  const input = btn.previousElementSibling;
  const willShow = input.type === 'password';
  input.type = willShow ? 'text' : 'password';
  btn.innerHTML = willShow ? EYE_SVG : EYE_OFF_SVG;
  btn.setAttribute('aria-label', willShow ? 'Hide password' : 'Show password');
}
function timeAgo(ts) {
  if (!ts) return 'never';
  const min = Math.max(0, Math.round((Date.now() - ts) / 60000));
  if (min < 1) return 'just now';
  if (min < 60) return min + 'm ago';
  const h = Math.floor(min / 60), m = min % 60;
  if (h < 24) return h + 'h ' + m + 'm ago';
  const d = Math.floor(h / 24);
  return d + 'd ago';
}
function fmtLatency(ms) {
  if (ms == null) return '—';
  return ms < 1000 ? ms + 'ms' : (ms / 1000).toFixed(1) + 's';
}
function fmtDate(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

async function api(path, opts) {
  const res = await fetch('/api' + path, Object.assign({ headers: { 'content-type': 'application/json' } }, opts));
  let data = null;
  try { data = await res.json(); } catch (e) { /* empty body */ }
  if (!res.ok) {
    const err = new Error((data && data.error) || ('Request failed (' + res.status + ')'));
    err.status = res.status;
    throw err;
  }
  return data;
}

const APP = {
  user: null,
  view: 'dash',
  selNodeId: null,
  filter: null,
  evFilter: 'all',
  q: '',
  live: true,
  sites: [],
  nodes: [],
  events: [],
  reports: [],
  todayReport: null,
  nodeDetail: null,
  checkIntervalSec: 60,
  usersList: [],
  pollTimer: null,
  toastTimer: null,
  // Set right before opening the node picker so whichever site the user was
  // just looking at (or just created) comes pre-selected instead of making
  // them find it again in a dropdown.
  pendingSiteId: null
};

// Builds a <option> list with the right one pre-selected: an explicit id
// first, then whatever's pending from "add a node here", then just the first
// site — so the field is never left on a blank, meaningless default.
function siteOptionsHtml(selectedId) {
  const want = selectedId || APP.pendingSiteId || (APP.sites[0] && APP.sites[0].id);
  return APP.sites.map(s => `<option value="${s.id}" ${s.id === want ? 'selected' : ''}>${esc(s.name)}</option>`).join('');
}

// ---------------- boot / auth ----------------

function showLogin() {
  document.getElementById('login-screen').classList.remove('hidden');
  document.getElementById('app-root').classList.add('hidden');
  if (APP.pollTimer) { clearInterval(APP.pollTimer); APP.pollTimer = null; }
  if (typeof AGENT !== 'undefined') { AGENT.open = false; AGENT.status = null; AGENT.messages = []; }
  const agentRoot = document.getElementById('agent-root');
  if (agentRoot) agentRoot.innerHTML = '';
}

async function boot() {
  document.getElementById('login-screen').classList.add('hidden');
  document.getElementById('app-root').classList.remove('hidden');
  await refreshAll();
  render();
  if (typeof renderAgentBubble === 'function') renderAgentBubble();
  handleVerifyRedirect();
  if (APP.pollTimer) clearInterval(APP.pollTimer);
  APP.pollTimer = setInterval(async () => {
    if (!APP.live) return;
    try {
      await refreshAll();
      // Settings has live-editable inputs (thresholds, webhook URL) with no
      // per-keystroke state binding — a full re-render on a background poll
      // would wipe out anything typed but not yet saved. Data still
      // refreshes underneath; the view just redraws next time it's entered.
      if (APP.view !== 'settings' && !document.getElementById('modal-root').innerHTML) {
        if (APP.view === 'node' && APP.selNodeId) {
          await loadNodeDetail(APP.selNodeId); // keeps the sparkline and event log live
        } else {
          render();
        }
      }
    } catch (err) {
      if (err.status === 401) {
        APP.user = null;
        showLogin();
      } // otherwise a transient network error — fine to ignore, next tick retries
    }
  }, 5000);
}

// The verification link lands here as a plain redirect (it's opened from an
// email client, not the SPA's own fetch calls) — pick up the result once,
// then scrub the query string so a page refresh doesn't re-show the toast.
function handleVerifyRedirect() {
  const params = new URLSearchParams(location.search);
  const verify = params.get('verify');
  if (!verify) return;
  if (verify === 'ok') {
    APP.user.emailVerified = true;
    showToast('Email confirmed');
    render();
  } else if (verify === 'expired') {
    showToast('That confirmation link expired — request a new one from Account');
  }
  history.replaceState(null, '', location.pathname);
}

async function refreshAll() {
  const [state, events, reports] = await Promise.all([
    api('/state'),
    api('/events'),
    api('/reports')
  ]);
  APP.sites = state.sites;
  APP.nodes = state.nodes;
  APP.checkIntervalSec = state.checkIntervalSec;
  APP.events = events.events;
  APP.reports = reports.reports;
  if (APP.view === 'reports') {
    try { APP.todayReport = (await api('/reports/today')).report; } catch (e) {}
  }
}

async function init() {
  try {
    const s = await api('/session');
    if (s.user) {
      APP.user = s.user;
      await boot();
      return;
    }
  } catch (e) { /* fall through to login */ }
  showLogin();
}

// Prefills the last email that signed in successfully on this browser — a
// per-viewer convenience, never the password, and never relied on for
// anything the server does; if storage is blocked (private window) the
// field is simply left blank, same as before this existed.
(function prefillLastEmail() {
  try {
    const last = localStorage.getItem('monsys_last_email');
    if (last) document.getElementById('login-username').value = last;
  } catch (err) { /* no persistent storage available — not worth surfacing */ }
})();

document.getElementById('login-form').addEventListener('submit', async e => {
  e.preventDefault();
  const email = document.getElementById('login-username').value.trim();
  const password = document.getElementById('login-password').value;
  const remember = document.getElementById('login-remember').checked;
  const errEl = document.getElementById('login-error');
  errEl.classList.add('hidden');
  try {
    const data = await api('/login', { method: 'POST', body: JSON.stringify({ email, password, remember }) });
    APP.user = data.user;
    document.getElementById('login-password').value = '';
    try { localStorage.setItem('monsys_last_email', email); } catch (err) { /* private window etc — fine to skip */ }
    await boot();
    if (data.user.mustChangePassword) {
      openChangePasswordModal(true);
    }
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

// Swaps the card between signing in and opening a new account. Both forms
// live in the page so neither needs a round trip to appear.
function toggleAuthMode(evt) {
  if (evt) evt.preventDefault();
  const signingUp = document.getElementById('register-form').classList.contains('hidden');
  document.getElementById('login-form').classList.toggle('hidden', signingUp);
  document.getElementById('register-form').classList.toggle('hidden', !signingUp);
  document.getElementById('auth-switch-text').textContent =
    signingUp ? 'Already have an account?' : "Don't have an account?";
  document.getElementById('auth-switch').textContent = signingUp ? 'Sign in' : 'Create one';
  document.getElementById('login-error').classList.add('hidden');
}

document.getElementById('register-form').addEventListener('submit', async e => {
  e.preventDefault();
  const errEl = document.getElementById('login-error');
  errEl.classList.add('hidden');
  const payload = {
    name: document.getElementById('reg-name').value.trim(),
    email: document.getElementById('reg-email').value.trim(),
    password: document.getElementById('reg-password').value
  };
  try {
    const data = await api('/register', { method: 'POST', body: JSON.stringify(payload) });
    APP.user = data.user;
    document.getElementById('reg-password').value = '';
    await boot();
    showToast('Welcome to MonSys — add your first site to get started');
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

async function logout() {
  try { await api('/logout', { method: 'POST' }); } catch (e) {}
  APP.user = null;
  showLogin();
}

// ---------------- forgot password — three separate steps ----------------
// 1) email -> tells you plainly whether an account exists
// 2) code alone -> confirmed correct before you ever type a new password
// 3) new password -> only reachable once the code above checked out

function openForgotPassword(evt) {
  if (evt) evt.preventDefault();
  openModal(`
    <h3>Reset your password</h3>
    <div class="field"><label>Email</label><input id="fp-email" type="email" placeholder="you@example.com"></div>
    <p class="form-error hidden" id="fp-error"></p>
    <div class="modal-actions">
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" style="width:auto" onclick="submitForgotPassword()">Continue</button>
    </div>
  `);
}

async function submitForgotPassword() {
  const email = document.getElementById('fp-email').value.trim();
  const errEl = document.getElementById('fp-error');
  errEl.classList.add('hidden');
  if (!email) { showToast('Enter your email'); return; }
  try {
    await api('/forgot-password', { method: 'POST', body: JSON.stringify({ email }) });
    openResetCodeForm(email);
  } catch (err) { errEl.textContent = err.message; errEl.classList.remove('hidden'); }
}

function openResetCodeForm(email) {
  openModal(`
    <h3>Check your email</h3>
    <p class="form-hint">Enter the code we just sent to <b>${esc(email)}</b>. It expires in 2 minutes — if nothing arrives, make sure you typed your email correctly.</p>
    <div class="field"><label>Code</label><input id="rp-code" type="text" inputmode="numeric" maxlength="6" placeholder="123456"></div>
    <p class="form-error hidden" id="rp-code-error"></p>
    <div class="modal-actions">
      <button class="btn btn-back" onclick="openForgotPassword()">Back</button>
      <button class="btn btn-primary" style="width:auto" onclick="submitResetCode('${esc(email).replace(/'/g, "\\'")}')">Continue</button>
    </div>
  `);
}

async function submitResetCode(email) {
  const code = document.getElementById('rp-code').value.trim();
  const errEl = document.getElementById('rp-code-error');
  errEl.classList.add('hidden');
  if (!code) { showToast('Enter the code'); return; }
  try {
    await api('/verify-reset-code', { method: 'POST', body: JSON.stringify({ code }) });
    openNewPasswordForm(email, code);
  } catch (err) { errEl.textContent = err.message; errEl.classList.remove('hidden'); }
}

function openNewPasswordForm(email, code) {
  openModal(`
    <h3>Set a new password</h3>
    <div class="field"><label>New password</label>${passwordFieldHtml('rp-password', 'minlength="8" placeholder="8 characters or more"')}</div>
    <p class="form-error hidden" id="rp-password-error"></p>
    <div class="modal-actions">
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" style="width:auto" onclick="submitResetPassword('${esc(email).replace(/'/g, "\\'")}', '${esc(code)}')">Reset password</button>
    </div>
  `);
}

async function submitResetPassword(email, code) {
  const password = document.getElementById('rp-password').value;
  const errEl = document.getElementById('rp-password-error');
  errEl.classList.add('hidden');
  if (password.length < 8) { showToast('Password must be at least 8 characters'); return; }
  try {
    await api('/reset-password', { method: 'POST', body: JSON.stringify({ code, newPassword: password }) });
    closeModal();
    document.getElementById('login-username').value = email;
    document.getElementById('login-password').focus();
    showToast('Password reset — sign in with your new password');
  } catch (err) { errEl.textContent = err.message; errEl.classList.remove('hidden'); }
}

// ---------------- toast / modal ----------------

function showToast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(APP.toastTimer);
  APP.toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

function closeModal() {
  document.getElementById('modal-root').innerHTML = '';
  APP.pendingSiteId = null;
}

function openModal(innerHtml) {
  document.getElementById('modal-root').innerHTML =
    `<div class="modal-backdrop" onclick="if(event.target===this) closeModal()"><div class="modal">${innerHtml}</div></div>`;
}

// Small single-field / confirm dialogs, used instead of window.prompt()/confirm()
// (which are unstyled, block the page, and some environments auto-dismiss them).
function openPromptModal(title, label, defaultValue, onSubmit) {
  APP._promptCallback = onSubmit;
  openModal(`
    <h3>${esc(title)}</h3>
    <div class="field"><label>${esc(label)}</label><input id="prompt-input" type="text" value="${esc(defaultValue || '')}"></div>
    <div class="modal-actions">
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" style="width:auto" onclick="submitPromptModal()">Save</button>
    </div>
  `);
  const el = document.getElementById('prompt-input');
  if (el) { el.focus(); el.select(); }
}
function submitPromptModal() {
  const val = document.getElementById('prompt-input').value.trim();
  if (!val) { showToast('This field is required'); return; }
  const cb = APP._promptCallback;
  closeModal();
  if (cb) cb(val);
}

function openConfirmModal(title, message, confirmLabel, onConfirm) {
  APP._confirmCallback = onConfirm;
  openModal(`
    <h3>${esc(title)}</h3>
    <p class="form-hint pre">${esc(message)}</p>
    <div class="modal-actions">
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-danger" style="width:auto" onclick="submitConfirmModal()">${esc(confirmLabel)}</button>
    </div>
  `);
}
function submitConfirmModal() {
  const cb = APP._confirmCallback;
  closeModal();
  if (cb) cb();
}

// ---------------- navigation ----------------

function goto(view) {
  APP.view = view;
  APP.selNodeId = null;
  if (view === 'reports' && !APP.todayReport) {
    api('/reports/today').then(r => { APP.todayReport = r.report; render(); }).catch(() => {});
  }
  if (view === 'settings' && APP.user.role === 'admin') {
    api('/users').then(r => { APP.usersList = r.users; render(); }).catch(() => {});
  }
  render();
}
function selectNode(id) {
  APP.selNodeId = id;
  APP.view = 'node';
  APP.nodeDetail = null; // history/events arrive from a separate request
  render();
  loadNodeDetail(id);
}

async function loadNodeDetail(id) {
  try {
    const data = await api('/nodes/' + id + '/history');
    if (APP.selNodeId !== id) return; // user moved on while this was in flight
    APP.nodeDetail = data;
    render();
  } catch (err) {
    if (err.status === 401) { APP.user = null; showLogin(); }
  }
}
function toggleFilter(k) { APP.filter = APP.filter === k ? null : k; render(); }
// render() replaces #app-root's entire innerHTML, which destroys and
// recreates this input on every keystroke — losing focus each time unless
// it's explicitly restored, which is why typing used to stop after one
// character.
function setSearch(el) {
  APP.q = el.value.trim().toLowerCase();
  const caret = el.selectionStart;
  render();
  const input = document.getElementById('node-search');
  if (input) {
    input.focus();
    try { input.setSelectionRange(caret, caret); } catch (err) { /* not a text-selectable state — fine to skip */ }
  }
}
function toggleLive() { APP.live = !APP.live; render(); }
function setEvFilter(k) { APP.evFilter = k; render(); }
function toggleAvatarMenu() { document.getElementById('avatar-dropdown').classList.toggle('open'); }
document.addEventListener('click', e => {
  const menu = document.getElementById('avatar-dropdown');
  if (menu && !menu.contains(e.target) && !e.target.closest('.avatar')) menu.classList.remove('open');
});

// ---------------- data helpers ----------------

function sevOf(n) { return SEV[n.status] ? n.status : 'unknown'; }
function matchesFilter(n) { return !APP.filter || sevOf(n) === APP.filter; }
function matchesSearch(n) {
  if (!APP.q) return true;
  const hay = (n.name + ' ' + (KIND_LABELS[n.kind] || '') + ' ' + (n.monitor && n.monitor.url ? n.monitor.url : '') + ' ' + (n.monitor && n.monitor.host ? n.monitor.host : '')).toLowerCase();
  return hay.includes(APP.q);
}
function ringLabel(n) {
  if (n.status === 'unknown') return '?';
  if (n.status === 'down') return '—';
  if (n.monitorType === 'manual') return SEV[n.status].label.slice(0, 4);
  if (n.lastLatencyMs == null) return '—';
  return n.lastLatencyMs < 1000 ? String(n.lastLatencyMs) : (n.lastLatencyMs / 1000).toFixed(1) + 's';
}
function siteName(id) { const s = APP.sites.find(x => x.id === id); return s ? s.name : 'Unknown site'; }
function findNode(id) { return APP.nodes.find(n => n.id === id); }

// ---------------- render root ----------------

function render() {
  const root = document.getElementById('app-root');
  const openAlertCount = APP.events.filter(e => !e.ack).length;
  const isAdmin = APP.user.role === 'admin';

  root.innerHTML = `
    <div class="topbar">
      <div class="topbar-inner">
        <div class="brand"><i></i>MonSys</div>
        <div class="nav">
          <button class="nav-btn ${APP.view === 'dash' || APP.view === 'node' ? 'active' : ''}" onclick="goto('dash')">Dashboard</button>
          <button class="nav-btn ${APP.view === 'alerts' ? 'active' : ''}" onclick="goto('alerts')">Activity &amp; Alerts ${openAlertCount ? `<span class="nav-badge">${openAlertCount}</span>` : ''}</button>
          <button class="nav-btn ${APP.view === 'reports' ? 'active' : ''}" onclick="goto('reports')">Reports</button>
          ${isAdmin ? `<button class="nav-btn ${APP.view === 'settings' ? 'active' : ''}" onclick="goto('settings')">Settings</button>` : ''}
        </div>
        <div class="topbar-right">
          <div class="search-box">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#9CA3AF" stroke-width="2"><circle cx="11" cy="11" r="7"></circle><path d="M20 20l-3.5-3.5"></path></svg>
            <input id="node-search" value="${esc(APP.q)}" oninput="setSearch(this)" placeholder="Search nodes">
          </div>
          <button class="live-btn ${APP.live ? 'live' : ''}" onclick="toggleLive()"><i class="live-dot"></i><span>${APP.live ? 'Live' : 'Paused'}</span></button>
          <div class="avatar-menu">
            <button class="avatar" onclick="toggleAvatarMenu()">${esc(APP.user.username.slice(0, 2).toUpperCase())}</button>
            <div class="avatar-dropdown" id="avatar-dropdown">
              <button class="who" onclick="goto('account')"><b>${esc(APP.user.username)}</b><span>${esc(APP.user.role)}</span></button>
              <button onclick="goto('account')">Account settings</button>
              <button onclick="logout()">Sign out</button>
            </div>
          </div>
        </div>
      </div>
      <div class="subbar"><div class="subbar-inner">
        <span>${APP.nodes.length} node${APP.nodes.length === 1 ? '' : 's'} across ${APP.sites.length} site${APP.sites.length === 1 ? '' : 's'}</span>
        <span>polling every ${APP.checkIntervalSec}s</span>
        <span>signed in as ${esc(APP.user.username)} (${esc(APP.user.role)})</span>
      </div></div>
      ${!APP.user.emailVerified ? `
        <div class="verify-banner">
          <span>Confirm your email (${esc(APP.user.email || '')}) to secure your account.</span>
          <button onclick="resendVerification()">Resend confirmation email</button>
        </div>` : ''}
    </div>
    <div class="page" id="page-body"></div>
  `;

  const body = document.getElementById('page-body');
  if (APP.view === 'dash') body.innerHTML = renderDashboard();
  else if (APP.view === 'node') body.innerHTML = renderNodeDetail();
  else if (APP.view === 'alerts') body.innerHTML = renderAlerts();
  else if (APP.view === 'reports') body.innerHTML = renderReports();
  else if (APP.view === 'settings' && isAdmin) body.innerHTML = renderSettings();
  else if (APP.view === 'account') body.innerHTML = renderAccountPage();
}

// ---------------- account (the signed-in person, not the workspace) ----------------

function renderAccountPage() {
  return `
    <h2>Account</h2>
    <p class="hint">Your own sign-in details — Settings configures the workspace (sites, nodes, alerts, team) instead.</p>
    <div class="panel" style="max-width:420px">
      <h3>Settings</h3>
      <div class="field"><label>Name</label><input id="acct-name" type="text" value="${esc(APP.user.username)}"></div>
      <div class="field">
        <label>Email</label>
        <input id="acct-email" type="email" value="${esc(APP.user.email || '')}">
        <span class="sub">${APP.user.emailVerified
          ? '<span style="color:var(--ok)">Confirmed</span>'
          : `Not confirmed yet — <a href="#" onclick="event.preventDefault(); resendVerification()">resend the confirmation email</a>`}</span>
      </div>
      <div class="modal-actions" style="justify-content:flex-start;gap:10px">
        <button class="btn btn-primary" style="width:auto" onclick="submitAccountUpdate()">Save</button>
        <button class="btn" onclick="openChangePasswordModal(false)">Change password</button>
      </div>
    </div>
  `;
}

// ---------------- dashboard ----------------

function renderDashboard() {
  // A brand new account lands here, so this doubles as the first-run guide.
  if (APP.sites.length === 0) {
    const body = APP.user.role === 'admin'
      ? `<p>A <b>site</b> groups everything that belongs together — your website, its API, its database, the server behind it. Add one, then add the nodes you want watched underneath it.</p>
         <button class="btn btn-primary" onclick="addSite()">Add your first site</button>`
      : `<p>Nothing is being monitored yet. Ask the account owner to add a site.</p>`;
    return `
      <h2>Dashboard</h2>
      <p class="hint">Every site, broken into its nodes.</p>
      <div class="empty-state"><h3>Nothing monitored yet</h3>${body}</div>`;
  }

  const clusters = APP.sites.map(site => {
    const all = APP.nodes.filter(n => n.siteId === site.id);
    const visible = all.filter(n => matchesFilter(n) && matchesSearch(n));
    return { site, all, visible };
  });
  const totalVisible = clusters.reduce((a, c) => a + c.visible.length, 0);
  const anyNodesAtAll = APP.nodes.length > 0;

  let gridHtml = '';
  if (anyNodesAtAll && totalVisible === 0) {
    gridHtml = `<div class="empty"><b>No nodes match</b>Clear the filter or search for another name.</div>`;
  } else {
    const clusterCells = clusters.filter(c => c.visible.length > 0 || (c.all.length === 0 && APP.user.role === 'admin')).map(c => {
      const addBtn = APP.user.role === 'admin'
        ? `<button class="cluster-add" title="Add a node to ${esc(c.site.name)}" onclick="addNodeToSite('${c.site.id}')">+</button>`
        : '';
      if (c.all.length === 0) {
        return `<div class="cluster"><h3>${esc(c.site.name)}<span class="count">0</span></h3>
          ${APP.user.role === 'admin'
            ? `<button class="btn" style="width:auto" onclick="addNodeToSite('${c.site.id}')">Add node</button>`
            : `<p class="hint" style="margin:0">No nodes yet.</p>`}
        </div>`;
      }
      const chips = c.visible.map(n => {
        const s = sevOf(n);
        return `
          <button class="node-chip" onclick="selectNode('${n.id}')" onmouseenter="showTooltip(event,'${n.id}')" onmouseleave="hideTooltip()">
            <div class="node-ring-wrap">
              ${n.status === 'down' ? '<span class="halo"></span>' : ''}
              <svg width="44" height="44" viewBox="0 0 44 44"><circle cx="22" cy="22" r="20" fill="none" stroke-width="1" stroke="${SEV[s].color}"></circle></svg>
              <div class="node-ring-val" style="color:${s === 'up' ? '#111827' : SEV[s].color}">${esc(ringLabel(n))}</div>
            </div>
            <div class="node-chip-name">${esc(n.name)}</div>
          </button>`;
      }).join('');
      return `<div class="cluster"><h3>${esc(c.site.name)}<span class="count">${c.visible.length}</span>${addBtn}</h3><div class="node-grid">${chips}</div></div>`;
    }).join('');
    gridHtml = `<div class="cluster-grid">${clusterCells}</div>`;
  }

  const counts = { up: 0, warn: 0, crit: 0, down: 0 };
  APP.nodes.forEach(n => { const s = sevOf(n); if (counts[s] !== undefined) counts[s]++; });
  const chipDef = [['up', 'Healthy'], ['warn', 'Warning'], ['crit', 'Critical'], ['down', 'Down']];
  const chips = chipDef.map(([k, l]) => `
    <button class="stat-chip ${APP.filter === k ? 'active' : ''}" onclick="toggleFilter('${k}')">
      <i style="background:${SEV[k].color}"></i>
      <span class="n">${String(counts[k]).padStart(2, '0')}</span>
      <span class="l">${l}</span>
    </button>`).join('');

  return `
    <h2>Dashboard</h2>
    <p class="hint">Every site, broken into its nodes.</p>
    ${gridHtml}
    <div class="stat-chips">${chips}</div>
    <div class="legend">
      <h4>Legend</h4>
      <div class="legend-row"><span class="legend-dot" style="background:${SEV.up.color}"></span><b>Healthy</b></div>
      <div class="legend-row"><span class="legend-dot" style="background:${SEV.warn.color}"></span><b>Warning</b></div>
      <div class="legend-row"><span class="legend-dot" style="background:${SEV.crit.color}"></span><b>Critical</b></div>
      <div class="legend-row"><span class="legend-dot" style="background:${SEV.down.color}"></span><b>Down</b></div>
    </div>
  `;
}

function showTooltip(evt, nodeId) {
  const n = findNode(nodeId);
  if (!n) return;
  const rect = evt.currentTarget.getBoundingClientRect();
  const s = sevOf(n);
  const rows = [
    { k: 'Type', v: KIND_LABELS[n.kind] || n.kind },
    { k: 'Check', v: MONITOR_LABELS[n.monitorType] || n.monitorType },
    { k: 'Latency', v: fmtLatency(n.lastLatencyMs) },
    { k: 'Last check', v: timeAgo(n.lastCheckAt) }
  ];
  const tW = 200, tH = 150;
  let left = rect.right + 10;
  if (left + tW > window.innerWidth - 10) left = rect.left - tW - 10;
  let top = rect.top - 6;
  if (top + tH > window.innerHeight - 10) top = window.innerHeight - tH - 10;
  document.getElementById('tooltip-root').innerHTML = `
    <div class="tooltip" style="left:${Math.max(8, left)}px;top:${Math.max(8, top)}px">
      <div class="tooltip-head"><i style="background:${SEV[s].color}"></i>${esc(n.name)}</div>
      ${rows.map(r => `<div class="tooltip-row"><span>${r.k}</span><b>${esc(r.v)}</b></div>`).join('')}
      <div class="tooltip-row"><span>Status</span><b style="color:${SEV[s].color}">${SEV[s].label}</b></div>
    </div>`;
}
function hideTooltip() { document.getElementById('tooltip-root').innerHTML = ''; }

// ---------------- node detail ----------------

function sparkPathD(history) {
  const pts = history.filter(p => typeof p.latencyMs === 'number');
  if (pts.length < 2) return null;
  const max = Math.max(10, ...pts.map(p => p.latencyMs)) * 1.1;
  const W = 600, H = 110;
  return 'M' + history.map((p, i) => {
    const v = typeof p.latencyMs === 'number' ? p.latencyMs : 0;
    const x = (i / (history.length - 1)) * W;
    const y = H - (v / max) * H;
    return `${x},${y}`;
  }).join(' L');
}

function renderNodeDetail() {
  const n = findNode(APP.selNodeId);
  if (!n) return `<div class="empty"><b>Node not found</b>It may have been deleted.</div>`;
  const s = sevOf(n);
  const isAdmin = APP.user.role === 'admin';
  const detail = APP.nodeDetail;
  const events = detail ? detail.events : [];
  const history = detail ? detail.history : [];
  const openEvents = events.filter(e => !e.ack).length;

  const kpis = [
    { n: n.status === 'unknown' ? '—' : SEV[s].label, k: 'Current status', d: 'from the last check' },
    { n: (n.uptime30d == null ? '—' : n.uptime30d + '%'), k: 'Uptime (30d)', d: n.uptime7d == null ? '' : '7d: ' + n.uptime7d + '%' },
    { n: fmtLatency(n.lastLatencyMs), k: 'Latency', d: 'last check' },
    { n: openEvents, k: 'Open events', d: events.length + ' total logged' }
  ];

  let metricsHtml;
  if (n.monitorType === 'manual') {
    metricsHtml = `<p class="hint" style="margin:0 0 12px">This node has no automated probe — its status is set by hand.</p>`;
    if (isAdmin) {
      metricsHtml += `
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn" onclick="setManualStatus('${n.id}','up')">Mark Healthy</button>
          <button class="btn" onclick="setManualStatus('${n.id}','warn')">Mark Warning</button>
          <button class="btn" onclick="setManualStatus('${n.id}','crit')">Mark Critical</button>
          <button class="btn" onclick="setManualStatus('${n.id}','down')">Mark Down</button>
        </div>`;
    }
  } else {
    const critMs = (n.thresholds && n.thresholds.critMs) || 2000;
    const pct = n.lastLatencyMs == null ? 0 : Math.min(100, (n.lastLatencyMs / (critMs * 1.5)) * 100);
    metricsHtml = `
      <div class="metric-row">
        <div class="metric-row-top"><span>Response time</span><b>${fmtLatency(n.lastLatencyMs)}</b></div>
        <div class="metric-bar"><i style="width:${pct}%;background:${SEV[s].color}"></i></div>
      </div>
      <div class="metric-row">
        <div class="metric-row-top"><span>Uptime (30d)</span><b>${n.uptime30d == null ? '—' : n.uptime30d + '%'}</b></div>
        <div class="metric-bar"><i style="width:${n.uptime30d || 0}%;background:#9CA3AF"></i></div>
      </div>
      ${n.lastError ? `<div class="detail-row"><span>Last result</span><b>${esc(n.lastError)}</b></div>` : ''}
    `;
  }

  const spark = n.monitorType !== 'manual' ? sparkPathD(history) : null;
  let sparkHtml;
  if (spark) {
    sparkHtml = `<svg viewBox="0 0 600 110" preserveAspectRatio="none" style="width:100%;height:120px;display:block">
        <path d="M0,55 L600,55" stroke="#EEF0F3" stroke-width="1" fill="none"></path>
        <path d="M0,11 L600,11" stroke="#EEF0F3" stroke-width="1" fill="none"></path>
        <path d="${spark}" stroke="${SEV[s].color}" stroke-width="1.5" fill="none"></path>
      </svg>`;
  } else if (!detail) {
    sparkHtml = `<div class="empty" style="padding:24px 10px">Loading history…</div>`;
  } else {
    sparkHtml = `<div class="empty" style="padding:24px 10px"><b>Not enough data yet</b>Check history builds up as monitoring runs.</div>`;
  }

  const detailRows = [
    { k: 'Type', v: KIND_LABELS[n.kind] || n.kind },
    { k: 'Site', v: siteName(n.siteId) },
    { k: 'Check method', v: MONITOR_LABELS[n.monitorType] || n.monitorType }
  ];
  if (isAdmin && n.monitor) {
    if (n.monitor.type === 'http') detailRows.push({ k: 'Target', v: n.monitor.url });
    if (n.monitor.type === 'tcp') detailRows.push({ k: 'Target', v: n.monitor.host + ':' + n.monitor.port });
    if (n.monitor.type === 'ping') detailRows.push({ k: 'Target', v: n.monitor.host });
    if (n.thresholds) {
      const warnMs = n.thresholds.warnMs ? n.thresholds.warnMs + 'ms' : 'global default';
      const critMs = n.thresholds.critMs ? n.thresholds.critMs + 'ms' : 'global default';
      detailRows.push({ k: 'Warn threshold', v: warnMs });
      detailRows.push({ k: 'Critical threshold', v: critMs });
    }
  }
  detailRows.push({ k: 'Check interval', v: APP.checkIntervalSec + 's' });
  detailRows.push({ k: 'Last check', v: timeAgo(n.lastCheckAt) });
  detailRows.push({ k: 'Monitored since', v: new Date(n.createdAt).toLocaleDateString() });

  const eventsHtml = !detail
    ? `<div class="empty">Loading events…</div>`
    : events.length === 0
    ? `<div class="empty"><b>All quiet</b>Nothing logged for this node yet.</div>`
    : events.map(e => `
        <div class="event-item">
          <time>${timeAgo(e.at)}</time>
          <div class="msg"><b style="color:${severityColor(e.severity)}">${severityLabel(e.severity)}</b> — ${esc(e.message)}</div>
          ${isAdmin
            ? (e.ack ? `<span class="ack-label">acknowledged</span>` : `<button class="btn" onclick="ackEvent('${e.id}')">Acknowledge</button>`)
            : (e.ack ? `<span class="ack-label">acknowledged</span>` : '')}
        </div>`).join('');

  return `
    <button class="back-btn" onclick="goto('dash')">← Back to dashboard</button>
    <div class="node-head">
      <div class="node-head-ring">
        ${n.status === 'down' ? '<span class="halo"></span>' : ''}
        <svg width="52" height="52" viewBox="0 0 44 44"><circle cx="22" cy="22" r="20" fill="none" stroke-width="1" stroke="${SEV[s].color}"></circle></svg>
        <div class="node-ring-val" style="color:${s === 'up' ? '#111827' : SEV[s].color}">${esc(ringLabel(n))}</div>
      </div>
      <div>
        <h2>${esc(n.name)}</h2>
        <div class="sub">${esc(KIND_LABELS[n.kind] || n.kind)} · ${esc(siteName(n.siteId))}</div>
      </div>
      <span class="sev-pill" style="border-color:${SEV[s].color};color:${SEV[s].color}">${SEV[s].label}</span>
      <div class="node-head-actions">
        ${n.monitorType !== 'manual' && isAdmin ? `<button class="btn" onclick="runCheck('${n.id}')">Run check</button>` : ''}
        ${isAdmin ? `<button class="btn" onclick="openNodeModal('${n.id}')">Edit</button>` : ''}
        ${isAdmin ? `<button class="btn btn-danger" onclick="deleteNode('${n.id}')">Delete</button>` : ''}
      </div>
    </div>

    <div class="kpi-grid">${kpis.map(k => `<div class="kpi-card"><div class="n">${esc(k.n)}</div><div class="k">${esc(k.k)}</div><div class="d">${esc(k.d)}</div></div>`).join('')}</div>

    <div class="two-col">
      <div class="panel">
        <h3>Last 4 hours</h3>
        <p class="hint">Recorded response time per check</p>
        ${sparkHtml}
      </div>
      <div class="panel">
        <h3>Current metrics</h3>
        <p class="hint">Read at the last check</p>
        ${metricsHtml}
      </div>
    </div>

    <div class="two-col" style="margin-top:14px">
      <div class="panel">
        <h3>Details</h3>
        <p class="hint">How this node is configured</p>
        ${detailRows.map(r => `<div class="detail-row"><span>${esc(r.k)}</span><b>${esc(r.v)}</b></div>`).join('')}
      </div>
      <div class="panel">
        <h3>Event history</h3>
        <p class="hint">Everything logged for this node</p>
        ${eventsHtml}
      </div>
    </div>
  `;
}

function severityColor(sev) {
  if (sev === 'down') return SEV.down.color;
  if (sev === 'crit') return SEV.crit.color;
  if (sev === 'warn') return SEV.warn.color;
  if (sev === 'recovered') return SEV.up.color;
  return '#4B5563';
}
function severityLabel(sev) {
  if (sev === 'down') return 'Down';
  if (sev === 'crit') return 'Critical';
  if (sev === 'warn') return 'Warning';
  if (sev === 'recovered') return 'Recovered';
  return 'Info';
}

// After anything that can change a node's status or its event log, pull both
// the shared state and (when open) the node's own history so the detail view
// never shows a stale sparkline or a missing alert.
async function refreshAfterChange() {
  await refreshAll();
  if (APP.view === 'node' && APP.selNodeId) {
    await loadNodeDetail(APP.selNodeId);
  } else {
    render();
  }
}

async function runCheck(id) {
  try {
    await api('/nodes/' + id + '/check', { method: 'POST' });
    await refreshAfterChange();
    showToast('Check complete');
  } catch (err) { showToast(err.message); }
}
async function setManualStatus(id, status) {
  try {
    await api('/nodes/' + id + '/manual-status', { method: 'POST', body: JSON.stringify({ status }) });
    await refreshAfterChange();
    showToast('Status updated');
  } catch (err) { showToast(err.message); }
}
async function ackEvent(id) {
  try {
    await api('/events/' + id + '/ack', { method: 'POST' });
    await refreshAfterChange();
    showToast('Event acknowledged');
  } catch (err) { showToast(err.message); }
}
function deleteNode(id) {
  const n = findNode(id);
  openConfirmModal('Delete node', `Delete "${n ? n.name : 'this node'}"? This removes its history and events too.`, 'Delete', async () => {
    try {
      await api('/nodes/' + id, { method: 'DELETE' });
      await refreshAll();
      goto('dash');
      showToast('Node deleted');
    } catch (err) { showToast(err.message); }
  });
}

// ---------------- alerts ----------------

function renderAlerts() {
  const chipDef = [['all', 'All events', null], ['down', 'Down', 'down'], ['crit', 'Critical', 'crit'], ['warn', 'Warning', 'warn'], ['recovered', 'Recovered', 'recovered'], ['unack', 'Unacknowledged', null]];
  const chips = chipDef.map(([k, l, sevKey]) => `
    <button class="chip ${APP.evFilter === k ? 'active' : ''}" onclick="setEvFilter('${k}')">
      ${sevKey ? `<span class="dot" style="background:${severityColor(sevKey)}"></span>` : ''}${l}
    </button>`).join('');

  const list = APP.events.filter(e => {
    if (APP.evFilter === 'all') return true;
    if (APP.evFilter === 'unack') return !e.ack;
    return e.severity === APP.evFilter;
  }).sort((a, b) => b.at - a.at);

  const isAdmin = APP.user.role === 'admin';
  const rows = list.length === 0
    ? `<div class="empty"><b>Nothing here</b>No events match this filter — usually good news.</div>`
    : list.map(e => {
        const n = findNode(e.nodeId);
        return `
          <div class="event-item">
            <time>${timeAgo(e.at)}</time>
            <div class="msg"><b style="color:${severityColor(e.severity)}">${esc(n ? n.name : 'Unknown node')}</b> — ${esc(e.message)}<em>${severityLabel(e.severity).toLowerCase()} · ${esc(siteName(e.siteId))}</em></div>
            ${isAdmin
              ? (e.ack ? `<span class="ack-label">acknowledged</span>` : `<button class="btn" onclick="ackEvent('${e.id}')">Acknowledge</button>`)
              : (e.ack ? `<span class="ack-label">acknowledged</span>` : '')}
          </div>`;
      }).join('');

  return `
    <h2>Activity &amp; alerts</h2>
    <p class="hint">Newest first, across every node.</p>
    <div class="chip-row">${chips}</div>
    <div class="panel">${rows}</div>
  `;
}

// ---------------- reports ----------------

function renderReports() {
  const today = APP.todayReport;
  const nodesMonitored = APP.nodes.length;
  const avgUptime = today ? today.kpis.avgUptime : null;
  const kpis = [
    { n: avgUptime == null ? '—' : avgUptime + '%', k: 'Average availability', d: 'today so far' },
    { n: today ? today.kpis.eventsLogged : 0, k: 'Events today', d: today ? today.kpis.totalIncidents + ' incident(s)' : '' },
    { n: APP.reports.length, k: 'Daily reports on file', d: 'auto-generated at day rollover' },
    { n: nodesMonitored, k: 'Nodes monitored', d: APP.nodes.filter(n => n.status === 'down').length + ' offline right now' }
  ];

  const availRows = [...APP.nodes]
    .filter(n => n.uptime30d != null)
    .sort((a, b) => a.uptime30d - b.uptime30d)
    .slice(0, 10)
    .map(n => `
      <div class="avail-row">
        <span>${esc(n.name)}</span>
        <div class="avail-bar"><i style="width:${n.uptime30d}%;background:${n.uptime30d > 99.9 ? SEV.up.color : n.uptime30d > 99 ? SEV.warn.color : SEV.crit.color}"></i></div>
        <span class="avail-pct">${n.uptime30d}%</span>
      </div>`).join('') || `<p class="hint">No uptime data yet.</p>`;

  const last14 = APP.reports.slice(0, 14).slice().reverse();
  const maxInc = Math.max(1, ...last14.map(r => r.kpis.totalIncidents));
  const incBars = last14.map(r => {
    const d = r.kpis.totalIncidents;
    const pct = (d / maxInc) * 100 || 2;
    const color = d >= 4 ? SEV.crit.color : d >= 1 ? SEV.warn.color : '#E5E7EB';
    return `<div class="inc-bar" title="${d} incident(s) on ${r.date}" style="height:${pct}%;background:${color}"></div>`;
  }).join('');
  const incX = last14.map((r, i) => `<span>${i % 2 === 0 ? r.date.slice(5) : ''}</span>`).join('');
  const incChart = last14.length
    ? `<div class="inc-chart">${incBars}</div><div class="inc-x">${incX}</div>`
    : `<p class="hint">No daily reports yet — the first one generates after this app has run for a full day.</p>`;

  const reportList = APP.reports.length === 0
    ? `<p class="hint">No daily reports yet.</p>`
    : APP.reports.map(r => `
        <div class="report-list-item">
          <div class="date">${fmtDate(r.date)} — ${r.kpis.avgUptime == null ? '—' : r.kpis.avgUptime + '%'} availability</div>
          <div class="body">${esc(r.summary)}</div>
        </div>`).join('');

  return `
    <h2>Reports</h2>
    <p class="hint">Daily reports, generated automatically from real check history.</p>
    <div class="kpi-grid">${kpis.map(k => `<div class="kpi-card"><div class="n">${esc(k.n)}</div><div class="k">${esc(k.k)}</div><div class="d">${esc(k.d)}</div></div>`).join('')}</div>
    <div class="two-col">
      <div class="panel"><h3>Availability by node</h3><p class="hint">Lowest first, 30-day window</p>${availRows}</div>
      <div class="panel"><h3>Incidents per day</h3><p class="hint">Last 14 daily reports</p>${incChart}</div>
    </div>
    <div class="panel" style="margin-top:14px">
      <h3>Today so far</h3>
      <p class="hint">Live — finalizes automatically at midnight</p>
      <div class="report-summary">${today ? esc(today.summary) : 'No checks recorded yet today.'}</div>
      <div style="margin-top:16px;display:flex;gap:10px">
        <button class="btn" onclick="exportReport('today')">Export today (JSON)</button>
        <button class="btn" onclick="exportReport('all')">Export all reports (JSON)</button>
      </div>
    </div>
    <div class="panel" style="margin-top:14px">
      <h3>Daily report history</h3>
      <p class="hint">One entry per day, generated automatically</p>
      ${reportList}
    </div>
  `;
}

function exportReport(which) {
  const payload = which === 'today' ? APP.todayReport : APP.reports;
  if (!payload) { showToast('Nothing to export yet'); return; }
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = which === 'today' ? `monsys-report-${new Date().toISOString().slice(0, 10)}.json` : 'monsys-reports.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast('Report downloaded');
}

// ---------------- settings ----------------

function renderSettings() {
  return `
    <h2>Settings</h2>
    <p class="hint">Workspace configuration — admin only.</p>

    <div class="two-col">
      <div class="panel" id="thresholds-panel">${renderThresholdsPanel()}</div>
      <div class="panel" id="notifications-panel">${renderNotificationsPanel()}</div>
    </div>

    <div class="panel" style="margin-top:14px">
      <h3>Sites</h3>
      <p class="hint">Top-level groups nodes belong to</p>
      ${APP.sites.map(s => {
        const c = APP.nodes.filter(n => n.siteId === s.id).length;
        return `
        <div class="detail-row">
          <span>${esc(s.name)} <span style="color:var(--muted)">(${c} node${c === 1 ? '' : 's'})</span></span>
          <span style="display:flex;gap:8px">
            <button class="btn" onclick="renameSite('${s.id}')">Rename</button>
            <button class="btn btn-danger" onclick="deleteSite('${s.id}')">Delete</button>
          </span>
        </div>`;
      }).join('') || `<p class="hint">No sites yet.</p>`}
      <div style="margin-top:16px"><button class="btn btn-primary" style="width:auto" onclick="addSite()">Add site</button></div>
    </div>

    <div class="panel" style="margin-top:14px">
      <h3>Monitored nodes</h3>
      <p class="hint">${APP.nodes.length} node${APP.nodes.length === 1 ? '' : 's'} across ${APP.sites.length} site${APP.sites.length === 1 ? '' : 's'}</p>
      <div class="table-scroll">
        <table class="data-table">
          <thead><tr><th>Name</th><th>Kind</th><th>Site</th><th>Check</th><th>State</th><th></th></tr></thead>
          <tbody>
            ${APP.nodes.map(n => {
              const s = sevOf(n);
              return `<tr>
                <td>${esc(n.name)}</td>
                <td>${esc(KIND_LABELS[n.kind] || n.kind)}</td>
                <td>${esc(siteName(n.siteId))}</td>
                <td>${esc(MONITOR_LABELS[n.monitorType] || n.monitorType)}</td>
                <td><span class="state-pill" style="border-color:${SEV[s].color};color:${SEV[s].color}">${SEV[s].label}</span></td>
                <td style="white-space:nowrap"><button class="btn" onclick="openNodeModal('${n.id}')">Edit</button> <button class="btn btn-danger" onclick="deleteNode('${n.id}')">Delete</button></td>
              </tr>`;
            }).join('') || `<tr><td colspan="6" style="padding:16px 0;color:var(--muted)">No nodes yet.</td></tr>`}
          </tbody>
        </table>
      </div>
      <div style="margin-top:16px"><button class="btn btn-primary" style="width:auto" onclick="openNodeModal()">Add node</button></div>
    </div>

    <div class="panel" style="margin-top:14px" id="users-panel">${renderUsersPanel()}</div>
  `;
}

function renderThresholdsPanel() {
  const warnMs = APP.settingsCache ? APP.settingsCache.warnMs : 500;
  const critMs = APP.settingsCache ? APP.settingsCache.critMs : 2000;
  return `
    <h3>Alert thresholds</h3>
    <p class="hint">Response-time cutoffs, in milliseconds. A node that doesn't respond at all is always marked down, regardless of these values.</p>
    <div class="field">
      <label>Warning above (ms)</label>
      <div class="threshold-row"><span class="threshold-dot" style="border-color:${SEV.warn.color}"></span><input id="th-warn" type="number" min="10" value="${warnMs}"></div>
    </div>
    <div class="field">
      <label>Critical above (ms)</label>
      <div class="threshold-row"><span class="threshold-dot" style="border-color:${SEV.crit.color}"></span><input id="th-crit" type="number" min="20" value="${critMs}"></div>
    </div>
    <div class="field">
      <label>Check interval (seconds)</label>
      <input id="th-interval" type="number" min="60" step="60" value="${APP.checkIntervalSec}">
    </div>
    <div class="field">
      <label>Request timeout (ms)</label>
      <input id="th-timeout" type="number" min="1000" value="${APP.settingsCache ? APP.settingsCache.timeoutMs : ''}">
    </div>
    <button class="btn btn-primary" style="width:auto" onclick="saveThresholds()">Save changes</button>
  `;
}

const TIMEZONES = [
  'Asia/Riyadh', 'Asia/Dubai', 'Asia/Kuwait', 'Asia/Qatar', 'Africa/Cairo',
  'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Los_Angeles', 'UTC'
];

function renderNotificationsPanel() {
  const s = APP.settingsCache || { notifications: {} };
  const t = s.notifications || {};
  const on = t.notifyOn || {};
  const daily = t.dailyReport || {};
  const connected = !!t.telegramConnected;
  const em = t.email || { enabled: true, address: '' };
  const emailAvailable = APP.emailAvailable !== false;

  const toggles = [
    ['down', 'Down', 'A node stopped responding entirely', on.down !== false],
    ['crit', 'Critical', 'Reachable but failing, or far too slow', on.crit !== false],
    ['warn', 'Warning', 'Slower than your warning threshold', !!on.warn],
    ['recovered', 'Recovered', 'A node came back up', on.recovered !== false]
  ];

  const hours = Array.from({ length: 24 }, (_, h) =>
    `<option value="${h}" ${Number(daily.hour) === h ? 'selected' : ''}>${String(h).padStart(2, '0')}:00</option>`
  ).join('');

  const zones = TIMEZONES.map(z =>
    `<option value="${z}" ${t.timezone === z ? 'selected' : ''}>${z.replace('_', ' ')}</option>`
  ).join('');

  return `
    <h3>Notifications</h3>

    <div class="tg-block ${connected ? 'connected' : ''}">
      <div class="tg-head">
        <div>
          <b>Telegram</b>
          <span class="sub">${connected
            ? 'Connected — alerts are being delivered to your chat.'
            : 'Not connected yet. Alerts will only go to a webhook.'}</span>
        </div>
        <span class="tg-badge ${connected ? 'ok' : ''}">${connected ? 'Connected' : 'Off'}</span>
      </div>
      <div class="tg-actions">
        ${connected
          ? `<button class="btn" onclick="testTelegram()">Send test message</button>
             <button class="btn btn-danger" onclick="unlinkTelegram()">Disconnect</button>`
          : `<button class="btn btn-primary" style="width:auto" onclick="connectTelegram()">Connect Telegram</button>`}
      </div>
    </div>

    <div class="tg-block ${emailAvailable && em.enabled !== false ? 'connected' : ''}">
      <div class="tg-head">
        <div>
          <b>Email</b>
          <span class="sub">${emailAvailable
            ? 'Sent to your account email unless you set one below.'
            : 'Not set up on this server yet — alerts will skip email.'}</span>
        </div>
        <span class="tg-badge ${emailAvailable && em.enabled !== false ? 'ok' : ''}">${emailAvailable ? (em.enabled !== false ? 'On' : 'Off') : 'Unavailable'}</span>
      </div>
      ${emailAvailable ? `
        <div class="field" style="margin-top:12px">
          <label>Send alerts to</label>
          <input id="email-address" type="email" placeholder="${esc(t.emailDefault || 'you@example.com')}" value="${esc(em.address || '')}">
        </div>
        <div class="toggle-row" style="margin-top:0">
          <div><b>Email alerts</b><span class="sub">Turn off to stop email entirely, without losing the address above</span></div>
          <button class="switch ${em.enabled !== false ? 'on' : ''}" id="tg-emailEnabled" onclick="this.classList.toggle('on')"><i></i></button>
        </div>
      ` : ''}
    </div>

    <p class="hint">Choose which changes are worth a message. Warnings are off by default so a brief slowdown doesn't wake you up.</p>
    ${toggles.map(([key, label, sub, isOn]) => `
      <div class="toggle-row">
        <div><b>${label}</b><span class="sub">${sub}</span></div>
        <button class="switch ${isOn ? 'on' : ''}" id="tg-${key}" onclick="this.classList.toggle('on')"><i></i></button>
      </div>`).join('')}

    <div class="toggle-row">
      <div><b>Daily report</b><span class="sub">One summary at the end of each day</span></div>
      <button class="switch ${daily.enabled ? 'on' : ''}" id="tg-dailyReport" onclick="this.classList.toggle('on')"><i></i></button>
    </div>
    <div class="field-row">
      <div class="field"><label>Send at</label><select id="daily-hour">${hours}</select></div>
      <div class="field"><label>Your timezone</label><select id="daily-tz">${zones}</select></div>
    </div>

    <div class="field">
      <label>Webhook URL <span class="opt">(optional)</span></label>
      <input id="webhook-url" type="text" placeholder="https://..." value="${esc(t.webhookUrl || '')}">
      <span class="sub">Posts the same alerts as JSON — works with Discord, Slack, n8n and anything else.</span>
    </div>

    <div style="margin-top:16px"><button class="btn btn-primary" style="width:auto" onclick="saveNotifications()">Save changes</button></div>
  `;
}

// The server mints a one-time code and hands back a deep link; opening it
// makes Telegram send "/start <code>", which the bot turns into a linked chat.
async function connectTelegram() {
  try {
    const r = await api('/telegram/link', { method: 'POST' });
    if (r.url) {
      window.open(r.url, '_blank', 'noopener');
      openConfirmModal(
        'Connect Telegram',
        'Telegram should have opened in a new tab — press Start there. If it did not open, message ' +
          (r.botUsername ? '@' + r.botUsername : 'the bot') + ' with:\n\n/start ' + r.code,
        'I pressed Start',
        async () => { await loadSettingsCache(); render(); }
      );
    } else {
      openConfirmModal(
        'Connect Telegram',
        'Open Telegram, find the MonSys bot and send it:\n\n/start ' + r.code,
        'Done',
        async () => { await loadSettingsCache(); render(); }
      );
    }
  } catch (err) { showToast(err.message); }
}

async function testTelegram() {
  try {
    await api('/telegram/test', { method: 'POST' });
    showToast('Test message sent — check Telegram');
  } catch (err) { showToast(err.message); }
}

function unlinkTelegram() {
  openConfirmModal('Disconnect Telegram', 'Alerts will stop being delivered to that chat.', 'Disconnect', async () => {
    try {
      await api('/telegram/unlink', { method: 'POST' });
      await loadSettingsCache();
      showToast('Telegram disconnected');
      render();
    } catch (err) { showToast(err.message); }
  });
}
function renderUsersPanel() {
  const users = APP.usersList || [];
  return `
    <h3>Users</h3>
    <p class="hint">Admins can add and edit everything. Members can only view the dashboard, alerts, and reports.</p>
    <div class="table-scroll">
      <table class="data-table">
        <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Created</th><th></th></tr></thead>
        <tbody>
          ${users.map(u => `<tr>
            <td>${esc(u.username)}</td>
            <td>${esc(u.email || '-')}</td>
            <td style="text-transform:capitalize">${esc(u.role)}</td>
            <td>${new Date(u.createdAt).toLocaleDateString()}</td>
            <td>${u.id !== APP.user.id ? `<button class="btn btn-danger" onclick="deleteUser('${u.id}')">Delete</button>` : '<span class="hint">(you)</span>'}</td>
          </tr>`).join('') || `<tr><td colspan="5" style="padding:16px 0;color:var(--muted)">No users.</td></tr>`}
        </tbody>
      </table>
    </div>
    <div style="margin-top:16px"><button class="btn btn-primary" style="width:auto" onclick="openAddUserModal()">Add user</button></div>
  `;
}

async function loadSettingsCache() {
  const r = await api('/settings');
  APP.settingsCache = r.settings;
  APP.emailAvailable = r.emailAvailable;
}
async function ensureSettingsThenRender() {
  await loadSettingsCache();
  render();
}
async function saveThresholds() {
  const warnMs = Number(document.getElementById('th-warn').value);
  const critMs = Number(document.getElementById('th-crit').value);
  const checkIntervalSec = Number(document.getElementById('th-interval').value);
  const timeoutMs = Number(document.getElementById('th-timeout').value);
  if (!(warnMs > 0) || !(critMs > warnMs) || !(checkIntervalSec >= 60) || !(timeoutMs >= 1000)) {
    showToast('Check the values — critical must be above warning, and the interval at least 60s');
    return;
  }
  try {
    const r = await api('/settings', { method: 'PUT', body: JSON.stringify({ warnMs, critMs, checkIntervalSec, timeoutMs }) });
    APP.settingsCache = r.settings;
    APP.checkIntervalSec = r.settings.checkIntervalSec;
    showToast('Thresholds saved');
    render();
  } catch (err) { showToast(err.message); }
}
async function saveNotifications() {
  const isOn = id => document.getElementById(id).classList.contains('on');
  const notifications = {
    webhookUrl: document.getElementById('webhook-url').value.trim(),
    timezone: document.getElementById('daily-tz').value,
    notifyOn: {
      down: isOn('tg-down'),
      crit: isOn('tg-crit'),
      warn: isOn('tg-warn'),
      recovered: isOn('tg-recovered')
    },
    dailyReport: {
      enabled: isOn('tg-dailyReport'),
      hour: Number(document.getElementById('daily-hour').value)
    }
  };
  const emailAddressEl = document.getElementById('email-address');
  if (emailAddressEl) {
    notifications.email = { enabled: isOn('tg-emailEnabled'), address: emailAddressEl.value.trim() };
  }
  try {
    const r = await api('/settings', { method: 'PUT', body: JSON.stringify({ notifications }) });
    APP.settingsCache = r.settings;
    showToast('Notification settings saved');
    render();
  } catch (err) { showToast(err.message); }
}

function addSite() {
  openPromptModal('Add site', 'Site name (e.g. a domain or project name)', '', async name => {
    try {
      const r = await api('/sites', { method: 'POST', body: JSON.stringify({ name }) });
      await refreshAll();
      render();
      // A site with nothing under it isn't useful yet — go straight into
      // adding its first node instead of leaving the user to go find the
      // button themselves.
      APP.pendingSiteId = r.site.id;
      openNodeModal();
    } catch (err) { showToast(err.message); }
  });
}
function renameSite(id) {
  const site = APP.sites.find(s => s.id === id);
  openPromptModal('Rename site', 'Site name', site ? site.name : '', async name => {
    try {
      await api('/sites/' + id, { method: 'PATCH', body: JSON.stringify({ name }) });
      await refreshAll();
      render();
      showToast('Site renamed');
    } catch (err) { showToast(err.message); }
  });
}
function deleteSite(id) {
  const site = APP.sites.find(s => s.id === id);
  const count = APP.nodes.filter(n => n.siteId === id).length;
  openConfirmModal('Delete site', `Delete "${site ? site.name : 'this site'}" and its ${count} node(s)? This cannot be undone.`, 'Delete', async () => {
    try {
      await api('/sites/' + id, { method: 'DELETE' });
      await refreshAll();
      render();
      showToast('Site deleted');
    } catch (err) { showToast(err.message); }
  });
}
function deleteUser(id) {
  openConfirmModal('Delete user', 'Delete this user account?', 'Delete', async () => {
    try {
      await api('/users/' + id, { method: 'DELETE' });
      APP.usersList = (await api('/users')).users;
      render();
      showToast('User deleted');
    } catch (err) { showToast(err.message); }
  });
}

// ---------------- node add/edit modal ----------------

function onMonitorTypeChange(sel) {
  const type = sel.value;
  ['fld-http', 'fld-tcp', 'fld-ping'].forEach(id => document.getElementById(id).classList.add('hidden'));
  if (type === 'http') document.getElementById('fld-http').classList.remove('hidden');
  if (type === 'tcp') document.getElementById('fld-tcp').classList.remove('hidden');
  if (type === 'ping') document.getElementById('fld-ping').classList.remove('hidden');
}

// Headers travel as an object but read far better as one "Name: value" per
// line, which is also how people copy them out of curl or API docs.
function headersToText(headers) {
  return Object.entries(headers || {}).map(([k, v]) => k + ': ' + v).join('\n');
}
function textToHeaders(text) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(':');
    if (idx < 1) continue;
    out[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
  }
  return Object.keys(out).length ? out : undefined;
}
// Splits "200, 401" into [200, 401]; empty input means "no opinion".
function parseList(text, asNumber) {
  const parts = String(text || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!parts.length) return undefined;
  return asNumber ? parts.map(Number).filter(n => !Number.isNaN(n)) : parts;
}
function hasAdvanced(monitor) {
  return !!(monitor && (monitor.headers || monitor.jsonPath || monitor.expectStatus || monitor.expectValue));
}

// Adding a node starts by asking what the thing *is*, not how to probe it.
// Each answer then asks only for the handful of values that kind of target
// actually needs, and fills in the check method, port and headers itself.
const NODE_PRESETS = {
  website: {
    label: 'Website or domain',
    icon: '🌐',
    blurb: 'A page people open in a browser',
    kind: 'website',
    type: 'http',
    help: 'Paste the address exactly as you would type it in a browser.',
    fields: [{ id: 'url', label: 'Website address', placeholder: 'https://mysite.com' }]
  },
  api: {
    label: 'API endpoint',
    icon: '🔌',
    blurb: 'A URL that returns data, with or without a key',
    kind: 'api',
    type: 'http',
    help: 'If the API needs a key, add it as a header below — one per line, like <b>Authorization: Bearer abc123</b>.',
    fields: [
      { id: 'url', label: 'Endpoint URL', placeholder: 'https://api.mysite.com/v1/status' },
      { id: 'headers', label: 'API key headers', optional: true, textarea: true,
        placeholder: 'Authorization: Bearer abc123' },
      { id: 'expectStatus', label: 'Status codes to accept', optional: true, placeholder: '200, 401',
        hint: 'Only if the endpoint answers 401 or 403 without a key yet is healthy.' }
    ]
  },
  database: {
    label: 'Database',
    icon: '🗄️',
    blurb: 'Postgres, MySQL, Redis, Mongo…',
    kind: 'database',
    type: 'tcp',
    help: 'A database has no web address, so MonSys knocks on its port instead. Get the host and port from your database provider — with Supabase it is under <b>Connect</b>.',
    fields: [
      { id: 'host', label: 'Database host', placeholder: 'db.mysite.com' },
      { id: 'port', label: 'Port', placeholder: '5432', picker: 'ports' }
    ]
  },
  server: {
    label: 'Server or device',
    icon: '🖥️',
    blurb: 'A server, router, switch, camera, IoT device — anything with an IP',
    kind: 'server',
    type: 'ping',
    help: 'MonSys pings the address the way the <code>ping</code> command does, to see whether the machine is alive at all — no software needs to be installed on it. This works for a rented server exactly the same way it works for a router, a switch, a camera, or any device on your network that has an IP address.',
    fields: [
      { id: 'host', label: 'IP address or hostname', placeholder: '203.0.113.45' },
      { id: 'deviceKind', label: 'What kind of device is it?', select: [
        ['server', 'Server'], ['device', 'Device (camera, IoT, printer…)'], ['network', 'Network gear (router, switch…)']
      ] }
    ]
  },
  supabase: {
    label: 'Supabase project',
    icon: '⚡',
    blurb: 'Checks that Auth is actually serving',
    kind: 'service',
    type: 'http',
    help: 'Both values are in your Supabase dashboard under <b>Settings &gt; API</b>. Use the <b>publishable</b> / anon key — never the service_role one.',
    fields: [
      { id: 'supabaseUrl', label: 'Project URL', placeholder: 'https://abcdefgh.supabase.co' },
      { id: 'supabaseKey', label: 'Publishable (anon) key', placeholder: 'sb_publishable_… or eyJhbGciOi…' }
    ]
  },
  metric: {
    label: 'A number to watch',
    icon: '📊',
    blurb: 'Disk space, queue size, balance…',
    kind: 'service',
    type: 'http',
    metric: true,
    help: 'For anything that reports a <b>number</b> you care about staying inside a range — disk usage, free space, queue length, remaining credit. Your endpoint must return JSON containing that number.'
  },
  agent: {
    label: 'AI agent / LLM / RAG',
    icon: '🤖',
    blurb: 'A chatbot, agent, RAG pipeline, or model API',
    kind: 'llm',
    type: 'http',
    // LLM calls routinely take several seconds — the account-wide default
    // (500ms warn / 2000ms crit) would mark every single one of these
    // "critical" the moment it's added, so this preset ships its own,
    // far more forgiving, thresholds.
    defaultThresholds: { warnMs: 5000, critMs: 15000 },
    help: 'Point this at your agent\'s own health endpoint, or at the model provider\'s API. LLM responses are naturally slower than a normal API call, so this preset warns past 5s and calls it critical past 15s instead of the usual 500ms/2s — you can still fine-tune both after adding it.',
    fields: [
      { id: 'url', label: 'Endpoint URL', placeholder: 'https://myagent.com/health, or the model API URL' },
      { id: 'headers', label: 'API key headers', optional: true, textarea: true, placeholder: 'Authorization: Bearer sk-...' },
      { id: 'expectStatus', label: 'Status codes to accept', optional: true, placeholder: '200, 401' }
    ]
  },
  custom: {
    label: 'Something else',
    icon: '⚙️',
    blurb: 'Full control over every option',
    kind: 'service',
    type: 'http',
    custom: true
  }
};

const COMMON_PORTS = [
  ['5432', 'PostgreSQL — 5432'],
  ['6543', 'Supabase pooler — 6543'],
  ['3306', 'MySQL / MariaDB — 3306'],
  ['6379', 'Redis — 6379'],
  ['27017', 'MongoDB — 27017'],
  ['1433', 'SQL Server — 1433'],
  ['22', 'SSH — 22']
];

// Jumps straight to "what do you want to monitor?" with this site already
// chosen, so adding a second or third node to a site someone's already
// looking at doesn't mean detouring through Settings and a dropdown.
function addNodeToSite(siteId) {
  APP.pendingSiteId = siteId;
  openNodeModal();
}

function openNodeModal(nodeId) {
  if (!APP.sites.length) { showToast('Add a site first'); return; }
  // Editing an existing node goes straight to the full form — the shape of
  // what it monitors is already decided.
  if (nodeId) { openNodeForm('custom', nodeId); return; }

  const cards = Object.entries(NODE_PRESETS).map(([key, p]) => `
    <button class="pick-card" onclick="openNodeForm('${key}', null)">
      <span class="pick-icon">${p.icon}</span>
      <span class="pick-label">${p.label}</span>
      <span class="pick-blurb">${p.blurb}</span>
    </button>`).join('');

  openModal(`
    <h3>What do you want to monitor?</h3>
    <p class="form-hint">Pick the closest match — the next step asks only for what that kind of target needs.</p>
    <div class="pick-grid">${cards}</div>
    <div class="modal-actions"><button class="btn" onclick="closeModal()">Cancel</button></div>
  `);
}

// Renders the short, preset-specific form. `custom` falls through to the full
// form with every option exposed.
function openNodeForm(presetKey, nodeId) {
  const preset = NODE_PRESETS[presetKey] || NODE_PRESETS.custom;
  if (preset.custom) { openNodeFormAdvanced(nodeId, presetKey); return; }
  if (preset.metric) { openMetricForm(); return; }

  const siteOptions = siteOptionsHtml();

  const fields = preset.fields.map(f => {
    const label = `<label>${f.label}${f.optional ? ' <span class="opt">(optional)</span>' : ''}</label>`;
    const hint = f.hint ? `<span class="sub">${f.hint}</span>` : '';
    if (f.textarea) {
      return `<div class="field">${label}<textarea id="pf-${f.id}" rows="2" placeholder="${esc(f.placeholder)}"></textarea>${hint}</div>`;
    }
    if (f.select) {
      const opts = f.select.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
      return `<div class="field">${label}<select id="pf-${f.id}">${opts}</select>${hint}</div>`;
    }
    if (f.picker === 'ports') {
      const opts = COMMON_PORTS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
      return `<div class="field">${label}
        <select id="pf-port-picker" onchange="document.getElementById('pf-port').value = this.value">
          <option value="">Choose a common port…</option>${opts}
        </select>
        <input id="pf-${f.id}" type="number" min="1" max="65535" placeholder="${esc(f.placeholder)}" style="margin-top:8px">${hint}</div>`;
    }
    return `<div class="field">${label}<input id="pf-${f.id}" type="text" placeholder="${esc(f.placeholder)}">${hint}</div>`;
  }).join('');

  openModal(`
    <h3>${preset.icon} ${preset.label}</h3>
    <p class="form-hint">${preset.help}</p>
    <div class="field"><label>Name it</label><input id="pf-name" type="text" placeholder="e.g. ${esc(preset.label)}"></div>
    <div class="field"><label>Site</label><select id="pf-site">${siteOptions}</select></div>
    ${fields}
    <div class="modal-actions">
      <button class="btn btn-back" onclick="openNodeModal()">Back</button>
      <button class="btn btn-primary" style="width:auto" onclick="submitPresetNode('${presetKey}')">Add node</button>
    </div>
  `);
}

// The metric form gets its own screen because the direction of the rule
// ("bad when it climbs" vs "bad when it drops") changes what the two limit
// boxes mean, and that is much clearer stated once than labelled twice.
function openMetricForm() {
  const preset = NODE_PRESETS.metric;
  const siteOptions = siteOptionsHtml();
  openModal(`
    <h3>${preset.icon} ${preset.label}</h3>
    <p class="form-hint">${preset.help}</p>
    <div class="field"><label>Name it</label><input id="pf-name" type="text" placeholder="e.g. Disk usage"></div>
    <div class="field"><label>Site</label><select id="pf-site">${siteOptions}</select></div>
    <div class="field"><label>URL that returns the JSON</label><input id="pf-url" type="text" placeholder="https://myapp.com/api/health"></div>
    <div class="field">
      <label>API key headers <span class="opt">(optional)</span></label>
      <textarea id="pf-headers" rows="2" placeholder="Authorization: Bearer abc123"></textarea>
    </div>
    <div class="form-grid-2">
      <div class="field">
        <label>Where the number is</label>
        <input id="pf-jsonPath" type="text" placeholder="disk.usedPercent">
        <span class="sub">Dotted path inside the JSON</span>
      </div>
      <div class="field">
        <label>Unit <span class="opt">(optional)</span></label>
        <input id="pf-unit" type="text" placeholder="%">
        <span class="sub">Shown in the alert text</span>
      </div>
    </div>
    <div class="field">
      <label>Alert when the number goes</label>
      <select id="pf-direction" onchange="updateMetricLabels()">
        <option value="above">Above the limits — usage, disk, queue size</option>
        <option value="below">Below the limits — free space, credit, uptime %</option>
      </select>
    </div>
    <div class="form-grid-2">
      <div class="field"><label>Warning at</label><input id="pf-warnLimit" type="number" step="any" placeholder="80"></div>
      <div class="field"><label>Critical at</label><input id="pf-critLimit" type="number" step="any" placeholder="90"></div>
    </div>
    <p class="form-hint" id="metric-explain"></p>
    <div class="modal-actions">
      <button class="btn btn-back" onclick="openNodeModal()">Back</button>
      <button class="btn btn-primary" style="width:auto" onclick="submitMetricNode()">Add node</button>
    </div>
  `);
  updateMetricLabels();
}

// Spells the rule back in plain words, so a reversed limit is obvious before
// it silently never fires.
function updateMetricLabels() {
  const dir = document.getElementById('pf-direction').value;
  const warn = document.getElementById('pf-warnLimit').value || '80';
  const crit = document.getElementById('pf-critLimit').value || '90';
  const word = dir === 'above' ? 'rises above' : 'drops below';
  document.getElementById('metric-explain').textContent =
    'Warning when the value ' + word + ' ' + warn + ', critical when it ' + word + ' ' + crit + '.';
}

async function submitMetricNode() {
  const val = id => { const el = document.getElementById('pf-' + id); return el ? el.value.trim() : ''; };
  const name = val('name');
  const url = val('url');
  const jsonPath = val('jsonPath');
  if (!name) { showToast('Give it a name'); return; }
  if (!url) { showToast('The URL is required'); return; }
  if (!jsonPath) { showToast('Tell MonSys where the number is in the JSON'); return; }

  const dir = document.getElementById('pf-direction').value;
  const warn = val('warnLimit');
  const crit = val('critLimit');
  if (!warn && !crit) { showToast('Set at least one limit'); return; }

  const compare = {};
  if (warn) compare[dir === 'above' ? 'warnAbove' : 'warnBelow'] = Number(warn);
  if (crit) compare[dir === 'above' ? 'critAbove' : 'critBelow'] = Number(crit);

  const monitor = { type: 'http', url: /^https?:\/\//i.test(url) ? url : 'https://' + url, jsonPath, compare };
  const headers = textToHeaders(val('headers'));
  if (headers) monitor.headers = headers;
  const unit = val('unit');
  if (unit) monitor.unit = unit;

  await createNodeAndCheck({ name, siteId: val('site'), kind: 'service', monitor });
}

// Turns the preset answers into the monitor object the checker understands.
async function submitPresetNode(presetKey) {
  const preset = NODE_PRESETS[presetKey];
  const val = id => { const el = document.getElementById('pf-' + id); return el ? el.value.trim() : ''; };
  const name = val('name');
  if (!name) { showToast('Give it a name so you recognise it on the dashboard'); return; }

  const monitor = { type: preset.type };
  if (presetKey === 'supabase') {
    const base = val('supabaseUrl').replace(/\/+$/, '');
    const key = val('supabaseKey');
    if (!base || !key) { showToast('Both the project URL and the key are required'); return; }
    monitor.url = base + '/auth/v1/health';
    monitor.headers = { apikey: key };
  } else if (preset.type === 'http') {
    monitor.url = val('url');
    if (!monitor.url) { showToast('The URL is required'); return; }
    if (!/^https?:\/\//i.test(monitor.url)) monitor.url = 'https://' + monitor.url;
    const headers = textToHeaders(val('headers'));
    const expectStatus = parseList(val('expectStatus'), true);
    if (headers) monitor.headers = headers;
    if (expectStatus) monitor.expectStatus = expectStatus;
  } else if (preset.type === 'tcp') {
    monitor.host = val('host');
    monitor.port = Number(val('port'));
    if (!monitor.host || !monitor.port) { showToast('Both the host and the port are required'); return; }
  } else if (preset.type === 'ping') {
    monitor.host = val('host');
    if (!monitor.host) { showToast('The IP address is required'); return; }
  }

  // The "Server or device" preset lets the user say what it actually is
  // (server / device / network gear) instead of always labelling it "Server".
  const kind = val('deviceKind') || preset.kind;
  const payload = { name, siteId: val('site'), kind, monitor };
  if (preset.defaultThresholds) payload.thresholds = preset.defaultThresholds;
  await createNodeAndCheck(payload);
}

// Creates the node then probes it straight away, so it lands on the dashboard
// showing a real status instead of sitting on "unknown" until the next cycle.
async function createNodeAndCheck(payload) {
  try {
    const r = await api('/nodes', { method: 'POST', body: JSON.stringify(Object.assign({ thresholds: {} }, payload)) });
    closeModal();
    try { await api('/nodes/' + r.node.id + '/check', { method: 'POST' }); } catch (e) {}
    await refreshAll();
    render();
    const added = APP.nodes.find(x => x.id === r.node.id);
    showToast(added && added.status && added.status !== 'unknown'
      ? 'Added — first check says ' + (SEV[added.status] ? SEV[added.status].label.toLowerCase() : added.status)
      : 'Node added');
  } catch (err) { showToast(err.message); }
}

function openNodeFormAdvanced(nodeId) {
  const editing = !!nodeId;
  const n = editing ? findNode(nodeId) : null;
  const monitor = n ? n.monitor || { type: 'manual' } : { type: 'http' };
  const siteOptions = siteOptionsHtml(n ? n.siteId : null);

  openModal(`
    <h3>${editing ? 'Edit node' : 'Add node'}</h3>
    <div class="field"><label>Name</label><input id="nf-name" type="text" value="${n ? esc(n.name) : ''}" placeholder="orders API"></div>
    <div class="form-grid-2">
      <div class="field"><label>Site</label><select id="nf-site">${siteOptions}</select></div>
      <div class="field"><label>Kind</label>
        <select id="nf-kind">
          ${Object.keys(KIND_LABELS).map(k => `<option value="${k}" ${n && n.kind === k ? 'selected' : ''}>${KIND_LABELS[k]}</option>`).join('')}
        </select>
      </div>
    </div>
    <div class="field"><label>Check method</label>
      <select id="nf-monitor-type" onchange="onMonitorTypeChange(this)">
        <option value="http" ${monitor.type === 'http' ? 'selected' : ''}>HTTP check (website / API / service)</option>
        <option value="tcp" ${monitor.type === 'tcp' ? 'selected' : ''}>TCP port check (database / server)</option>
        <option value="ping" ${monitor.type === 'ping' ? 'selected' : ''}>Ping / ICMP (server / device / network)</option>
        <option value="manual" ${monitor.type === 'manual' ? 'selected' : ''}>Manual — I'll set the status myself</option>
      </select>
    </div>
    <div id="fld-http" class="${monitor.type === 'http' ? '' : 'hidden'}">
      <div class="field"><label>URL</label><input id="nf-url" type="text" placeholder="https://example.com/health" value="${monitor.url ? esc(monitor.url) : ''}"></div>
      <details class="adv" ${hasAdvanced(monitor) ? 'open' : ''}>
        <summary>Advanced — for APIs that need a key, or health endpoints</summary>
        <div class="field">
          <label>Accept these status codes <span class="opt">(optional)</span></label>
          <input id="nf-expect-status" type="text" placeholder="200, 401" value="${monitor.expectStatus ? esc([].concat(monitor.expectStatus).join(', ')) : ''}">
          <span class="sub">Leave empty and anything under 400 counts as healthy. Set it when an endpoint answers 401 or 403 without a key yet is perfectly up.</span>
        </div>
        <div class="field">
          <label>Request headers <span class="opt">(optional)</span></label>
          <textarea id="nf-headers" rows="3" placeholder="apikey: eyJhbGciOi...&#10;Authorization: Bearer abc123">${monitor.headers ? esc(headersToText(monitor.headers)) : ''}</textarea>
          <span class="sub">One per line, as <b>Name: value</b>. Stored in the database — prefer a public or read-only key.</span>
        </div>
        <div class="form-grid-2">
          <div class="field">
            <label>Value to read from JSON <span class="opt">(optional)</span></label>
            <input id="nf-json-path" type="text" placeholder="status" value="${monitor.jsonPath ? esc(monitor.jsonPath) : ''}">
            <span class="sub">Dotted path, e.g. <b>nodes.database.status</b></span>
          </div>
          <div class="field">
            <label>Expected value</label>
            <input id="nf-expect-value" type="text" placeholder="ok, healthy" value="${monitor.expectValue !== undefined && monitor.expectValue !== null ? esc([].concat(monitor.expectValue).join(', ')) : ''}">
            <span class="sub">Anything else marks the node critical.</span>
          </div>
        </div>
      </details>
    </div>
    <div id="fld-tcp" class="form-grid-2 ${monitor.type === 'tcp' ? '' : 'hidden'}">
      <div class="field"><label>Host</label><input id="nf-tcp-host" type="text" placeholder="db.internal" value="${monitor.host ? esc(monitor.host) : ''}"></div>
      <div class="field"><label>Port</label><input id="nf-tcp-port" type="number" min="1" max="65535" placeholder="5432" value="${monitor.port || ''}"></div>
    </div>
    <div id="fld-ping" class="field ${monitor.type === 'ping' ? '' : 'hidden'}"><label>Host / IP</label><input id="nf-ping-host" type="text" placeholder="192.168.1.1" value="${monitor.host ? esc(monitor.host) : ''}"></div>
    <div class="form-grid-2">
      <div class="field">
        <label>Warn threshold (ms, optional)</label>
        <input id="nf-warn" type="number" min="10" value="${n && n.thresholds && n.thresholds.warnMs ? n.thresholds.warnMs : ''}" placeholder="global default">
        <span class="sub">Response time (in milliseconds) above which this node turns yellow. Leave blank to use the account-wide default from Settings.</span>
      </div>
      <div class="field">
        <label>Critical threshold (ms, optional)</label>
        <input id="nf-crit" type="number" min="20" value="${n && n.thresholds && n.thresholds.critMs ? n.thresholds.critMs : ''}" placeholder="global default">
        <span class="sub">Response time above which it turns red. Must be higher than the warn threshold.</span>
      </div>
    </div>
    <div class="modal-actions">
      <button class="btn ${editing ? '' : 'btn-back'}" onclick="${editing ? 'closeModal()' : 'openNodeModal()'}">${editing ? 'Cancel' : 'Back'}</button>
      <button class="btn btn-primary" style="width:auto" onclick="submitNodeForm(${editing ? `'${nodeId}'` : 'null'})">${editing ? 'Save changes' : 'Add node'}</button>
    </div>
  `);
}

async function submitNodeForm(nodeId) {
  const name = document.getElementById('nf-name').value.trim();
  const siteId = document.getElementById('nf-site').value;
  const kind = document.getElementById('nf-kind').value;
  const type = document.getElementById('nf-monitor-type').value;
  if (!name) { showToast('Name is required'); return; }

  let monitor = { type };
  if (type === 'http') {
    monitor.url = document.getElementById('nf-url').value.trim();
    if (!monitor.url) { showToast('URL is required for an HTTP check'); return; }
    const headers = textToHeaders(document.getElementById('nf-headers').value);
    const expectStatus = parseList(document.getElementById('nf-expect-status').value, true);
    const jsonPath = document.getElementById('nf-json-path').value.trim();
    const expectValue = parseList(document.getElementById('nf-expect-value').value, false);
    if (headers) monitor.headers = headers;
    if (expectStatus) monitor.expectStatus = expectStatus;
    if (jsonPath) monitor.jsonPath = jsonPath;
    if (expectValue) monitor.expectValue = expectValue;
    if (expectValue && !jsonPath) {
      showToast('An expected value needs a JSON path to read it from');
      return;
    }
  } else if (type === 'tcp') {
    monitor.host = document.getElementById('nf-tcp-host').value.trim();
    monitor.port = Number(document.getElementById('nf-tcp-port').value);
    if (!monitor.host || !monitor.port) { showToast('Host and port are required for a TCP check'); return; }
  } else if (type === 'ping') {
    monitor.host = document.getElementById('nf-ping-host').value.trim();
    if (!monitor.host) { showToast('Host is required for a ping check'); return; }
  }

  const warnMs = Number(document.getElementById('nf-warn').value) || undefined;
  const critMs = Number(document.getElementById('nf-crit').value) || undefined;
  const thresholds = {};
  if (warnMs) thresholds.warnMs = warnMs;
  if (critMs) thresholds.critMs = critMs;

  const payload = { name, siteId, kind, monitor, thresholds };
  try {
    if (nodeId) {
      await api('/nodes/' + nodeId, { method: 'PATCH', body: JSON.stringify(payload) });
    } else {
      await api('/nodes', { method: 'POST', body: JSON.stringify(payload) });
    }
    closeModal();
    await refreshAll();
    render();
    showToast(nodeId ? 'Node updated' : 'Node added');
  } catch (err) { showToast(err.message); }
}

// ---------------- users / password modals ----------------

function openAddUserModal() {
  openModal(`
    <h3>Add user</h3>
    <div class="field"><label>Name</label><input id="uf-username" type="text" autocomplete="off"></div>
    <div class="field"><label>Email</label><input id="uf-email" type="email" autocomplete="off"></div>
    <div class="field"><label>Temporary password</label><input id="uf-password" type="text" autocomplete="off" placeholder="at least 8 characters"></div>
    <div class="field"><label>Role</label>
      <select id="uf-role"><option value="member">Member — view only</option><option value="admin">Admin — full access</option></select>
    </div>
    <p class="form-hint">They'll sign in with this email, and set their own password the first time.</p>
    <div class="modal-actions">
      <button class="btn" onclick="closeModal()">Cancel</button>
      <button class="btn btn-primary" style="width:auto" onclick="submitAddUser()">Add user</button>
    </div>
  `);
}
async function submitAddUser() {
  const username = document.getElementById('uf-username').value.trim();
  const email = document.getElementById('uf-email').value.trim();
  const password = document.getElementById('uf-password').value;
  const role = document.getElementById('uf-role').value;
  if (!username || !email || !password) { showToast('Name, email and password are required'); return; }
  try {
    await api('/users', { method: 'POST', body: JSON.stringify({ username, email, password, role }) });
    closeModal();
    APP.usersList = (await api('/users')).users;
    render();
    showToast('User added');
  } catch (err) { showToast(err.message); }
}

// Your own name/email — separate from Settings, which configures sites,
// nodes and the team, not the signed-in person.
async function resendVerification() {
  try {
    await api('/account/resend-verification', { method: 'POST' });
    showToast('Confirmation email sent — check your inbox');
  } catch (err) { showToast(err.message); }
}

async function submitAccountUpdate() {
  const username = document.getElementById('acct-name').value.trim();
  const email = document.getElementById('acct-email').value.trim();
  if (!username || !email) { showToast('Name and email are required'); return; }
  try {
    const r = await api('/account', { method: 'PATCH', body: JSON.stringify({ username, email }) });
    APP.user = r.user;
    render();
    if (typeof renderAgentBubble === 'function') renderAgentBubble();
    showToast('Account updated');
  } catch (err) { showToast(err.message); }
}

function openChangePasswordModal(forced) {
  openModal(`
    <h3>Change password</h3>
    ${forced ? `<p class="form-hint">You're using the initial generated password — set your own before continuing.</p>` : ''}
    <div class="field"><label>Current password</label>${passwordFieldHtml('cp-current')}</div>
    <div class="field"><label>New password</label>${passwordFieldHtml('cp-new', 'placeholder="at least 8 characters"')}</div>
    <div class="modal-actions">
      ${forced ? '' : `<button class="btn" onclick="closeModal()">Cancel</button>`}
      <button class="btn btn-primary" style="width:auto" onclick="submitChangePassword()">Save</button>
    </div>
  `);
}
async function submitChangePassword() {
  const currentPassword = document.getElementById('cp-current').value;
  const newPassword = document.getElementById('cp-new').value;
  try {
    await api('/change-password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) });
    APP.user.mustChangePassword = false;
    closeModal();
    showToast('Password changed');
  } catch (err) { showToast(err.message); }
}

// ---------------- settings view needs settingsCache ----------------

const _origGoto = goto;
goto = function (view) {
  _origGoto(view);
  if (view === 'settings' && APP.user.role === 'admin') ensureSettingsThenRender();
};

init();
