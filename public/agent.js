'use strict';

// A small, self-contained chat widget. It owns its own DOM under #agent-root
// and its own state (AGENT), separate from the rest of the dashboard, so it
// can be dropped onto any view without touching render(). Docked full-height
// on the right — the dashboard reflows beside it (see body.agent-open in
// styles.css) rather than being covered, so both stay readable at once.
const AGENT = {
  open: false,
  view: 'chat', // 'chat' — the active thread, or 'list' — past conversations
  status: null, // { available, plan, tokensUsed, monthlyLimit }
  conversations: [], // [{ id, title, updatedAt }], newest first
  conversationId: null, // null = a new thread, not yet saved server-side
  conversationTitle: null,
  messages: [],
  sending: false, // waiting on the network round trip
  streaming: false, // typewriter-revealing a reply that already arrived
  editingConvId: null, // conversation row currently showing a rename input
  confirmDeleteConvId: null // conversation row currently showing "delete this?"
};

function agentPct() {
  if (!AGENT.status || !AGENT.status.monthlyLimit) return 0;
  return Math.min(100, Math.round((AGENT.status.tokensUsed / AGENT.status.monthlyLimit) * 100));
}

function usageLabel(pct) {
  if (pct >= 100) return 'Monthly limit reached';
  if (pct >= 80) return 'Approaching monthly limit';
  return 'Available this month';
}

function renderAgentBubble() {
  const root = document.getElementById('agent-root');
  if (!root) return;
  document.body.classList.toggle('agent-open', AGENT.open);
  if (!APP.user) { root.innerHTML = ''; return; }

  if (!AGENT.open) {
    root.innerHTML = `
      <button class="agent-fab" onclick="toggleAgent()" title="Ask MonSys">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none"><path d="M12 3C7 3 3 6.6 3 11c0 2.4 1.2 4.5 3.1 6L5 21l4.2-1.6c.9.2 1.8.4 2.8.4 5 0 9-3.6 9-8s-4-8.8-9-8.8Z" fill="currentColor"/></svg>
      </button>`;
    return;
  }

  root.innerHTML = `<div class="agent-panel">${AGENT.view === 'list' ? renderAgentListView() : renderAgentChatView()}</div>`;

  const body = document.getElementById('agent-body');
  if (body) body.scrollTop = body.scrollHeight;
  const input = document.getElementById('agent-input');
  if (input) input.focus();
}

function renderAgentChatView() {
  const bubbles = AGENT.messages.map(m => `
    <div class="agent-msg ${m.role}">
      <div class="agent-bubble">${m.role === 'assistant' ? formatAgentText(m.content) : wrapLines(m.content, false)}</div>
    </div>`).join('');

  const pct = agentPct();
  // Users think in "how many questions do I have left", not raw token counts
  // — that's an implementation detail of how the assistant is billed, not a
  // number that means anything to someone running a monitoring dashboard.
  const usageLine = AGENT.status && AGENT.status.monthlyLimit ? usageLabel(pct) : '';

  return `
    <div class="agent-head">
      <div>
        <b>MonSys Assistant</b>
        ${AGENT.status ? `<span class="agent-usage">${usageLine}</span>` : ''}
      </div>
      <div class="agent-head-actions">
        <button class="agent-newchat" onclick="openAgentHistoryList()" title="Past conversations">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 3"/></svg>
        </button>
        <button class="agent-newchat" onclick="startNewAgentChat()" title="New conversation">+</button>
        <button class="agent-close" onclick="toggleAgent()">&times;</button>
      </div>
    </div>
    <div class="agent-session"><span class="agent-session-badge">${esc(AGENT.conversationTitle || 'New conversation')}</span></div>
    ${AGENT.status ? `<div class="agent-meter"><i style="width:${pct}%; background:${pct >= 100 ? 'var(--crit)' : pct >= 80 ? 'var(--warn)' : 'var(--ok)'}"></i></div>` : ''}
    <div class="agent-body" id="agent-body">
      ${bubbles || '<div class="agent-empty">Ask about your nodes, describe something to add it, or ask what changed recently.</div>'}
      ${AGENT.sending ? '<div class="agent-msg assistant"><div class="agent-bubble agent-typing"><i></i><i></i><i></i></div></div>' : ''}
    </div>
    <form class="agent-input-row" onsubmit="submitAgentMessage(event)">
      <input id="agent-input" type="text" dir="auto" placeholder="${AGENT.status && !AGENT.status.available ? 'Assistant unavailable' : 'Message the assistant...'}" autocomplete="off" ${AGENT.status && !AGENT.status.available ? 'disabled' : ''}>
      <button type="submit" class="btn btn-primary" style="width:auto" ${AGENT.sending || AGENT.streaming || (AGENT.status && !AGENT.status.available) ? 'disabled' : ''}>Send</button>
    </form>`;
}

// Native confirm()/prompt() don't reliably surface inside the embedded
// preview webview this runs in — they silently no-op instead of showing a
// dialog, which is why rename/delete looked broken. These render inline in
// the row itself instead, entirely within our own DOM.
function renderAgentConvRow(c) {
  if (c.id === AGENT.editingConvId) {
    return `
      <div class="agent-conv-row editing">
        <input id="agent-conv-edit-input" class="agent-conv-edit-input" type="text" dir="auto"
          value="${esc(c.title)}"
          onkeydown="if(event.key==='Enter'){saveRenameConversation('${c.id}')}else if(event.key==='Escape'){cancelEditConversation()}">
        <div class="agent-conv-actions">
          <button class="agent-conv-icon" onclick="saveRenameConversation('${c.id}')" title="Save">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>
          </button>
          <button class="agent-conv-icon" onclick="cancelEditConversation()" title="Cancel">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="M6 6l12 12"/></svg>
          </button>
        </div>
      </div>`;
  }

  if (c.id === AGENT.confirmDeleteConvId) {
    return `
      <div class="agent-conv-row confirming">
        <span class="agent-conv-confirm-text">Delete “${esc(c.title)}”?</span>
        <div class="agent-conv-actions">
          <button class="agent-conv-icon danger" onclick="confirmDeleteConversation('${c.id}')" title="Yes, delete">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>
          </button>
          <button class="agent-conv-icon" onclick="cancelDeleteConversation()" title="Cancel">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="M6 6l12 12"/></svg>
          </button>
        </div>
      </div>`;
  }

  return `
    <div class="agent-conv-row ${c.id === AGENT.conversationId ? 'active' : ''}">
      <button class="agent-conv-main" onclick="openAgentConversation('${c.id}')">
        <span class="agent-conv-title">${esc(c.title)}</span>
        <span class="agent-conv-time">${timeAgo(c.updatedAt)}</span>
      </button>
      <div class="agent-conv-actions">
        <button class="agent-conv-icon" onclick="startRenameConversation('${c.id}')" title="Rename">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
        </button>
        <button class="agent-conv-icon" onclick="startDeleteConversation('${c.id}')" title="Delete">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0-1 14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2L4 6"/></svg>
        </button>
      </div>
    </div>`;
}

function renderAgentListView() {
  const rows = AGENT.conversations.map(renderAgentConvRow).join('');

  return `
    <div class="agent-head">
      <div><b>Conversations</b></div>
      <div class="agent-head-actions">
        <button class="agent-newchat" onclick="startNewAgentChat()" title="New conversation">+</button>
        <button class="agent-close" onclick="toggleAgent()">&times;</button>
      </div>
    </div>
    <div class="agent-body" id="agent-body">
      ${rows || '<div class="agent-empty">No past conversations yet — anything you ask will start one.</div>'}
    </div>`;
}

// Wraps each line in its own dir="auto" block so a reply mixing Arabic and
// English (a bullet list with node names, URLs, error codes) lines up
// right-to-left or left-to-right per line, the way a person would actually
// write it, instead of the whole bubble following just its first line.
function wrapLines(text, allowBold) {
  return String(text == null ? '' : text)
    .split('\n')
    .map(line => {
      let escaped = esc(line);
      if (allowBold) escaped = escaped.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
      return '<div dir="auto">' + (escaped || '&nbsp;') + '</div>';
    })
    .join('');
}

// Renders **bold** on top of the per-line direction wrapping above.
function formatAgentText(text) {
  return wrapLines(text, true);
}

// Starts a genuinely new thread — the current one (if any) is already saved
// under its own conversation id and stays reachable from the list. This one
// gets its own id the moment its first message is sent.
function startNewAgentChat() {
  AGENT.conversationId = null;
  AGENT.conversationTitle = null;
  AGENT.messages = [];
  AGENT.view = 'chat';
  renderAgentBubble();
}

function startRenameConversation(id) {
  AGENT.confirmDeleteConvId = null;
  AGENT.editingConvId = id;
  renderAgentBubble();
  const input = document.getElementById('agent-conv-edit-input');
  if (input) { input.focus(); input.select(); }
}

function cancelEditConversation() {
  AGENT.editingConvId = null;
  renderAgentBubble();
}

async function saveRenameConversation(id) {
  const input = document.getElementById('agent-conv-edit-input');
  const title = input ? input.value.trim() : '';
  AGENT.editingConvId = null;
  if (!title) { renderAgentBubble(); return; }
  const current = AGENT.conversations.find(c => c.id === id);
  if (current && title === current.title) { renderAgentBubble(); return; }
  try {
    await api('/agent/conversations/' + encodeURIComponent(id), {
      method: 'PATCH',
      body: JSON.stringify({ title })
    });
    if (current) current.title = title;
    if (AGENT.conversationId === id) AGENT.conversationTitle = title;
  } catch (err) { showToast(err.message); }
  renderAgentBubble();
}

function startDeleteConversation(id) {
  AGENT.editingConvId = null;
  AGENT.confirmDeleteConvId = id;
  renderAgentBubble();
}

function cancelDeleteConversation() {
  AGENT.confirmDeleteConvId = null;
  renderAgentBubble();
}

async function confirmDeleteConversation(id) {
  AGENT.confirmDeleteConvId = null;
  try {
    await api('/agent/conversations/' + encodeURIComponent(id), { method: 'DELETE' });
    AGENT.conversations = AGENT.conversations.filter(c => c.id !== id);
    if (AGENT.conversationId === id) {
      AGENT.conversationId = null;
      AGENT.conversationTitle = null;
      AGENT.messages = [];
    }
  } catch (err) { showToast(err.message); }
  renderAgentBubble();
}

async function openAgentHistoryList() {
  AGENT.view = 'list';
  AGENT.editingConvId = null;
  AGENT.confirmDeleteConvId = null;
  renderAgentBubble();
  try {
    AGENT.conversations = (await api('/agent/conversations')).conversations;
  } catch (err) { /* list just stays empty; not worth blocking the panel over */ }
  renderAgentBubble();
}

async function openAgentConversation(id) {
  AGENT.conversationId = id;
  const known = AGENT.conversations.find(c => c.id === id);
  AGENT.conversationTitle = known ? known.title : null;
  AGENT.view = 'chat';
  AGENT.messages = [];
  renderAgentBubble();
  try {
    const history = await api('/agent/history?conversationId=' + encodeURIComponent(id));
    AGENT.messages = history.messages.map(m => ({ role: m.role, content: m.content }));
  } catch (err) { /* opens empty; the transcript just failed to load this once */ }
  renderAgentBubble();
}

async function toggleAgent() {
  AGENT.open = !AGENT.open;
  if (AGENT.open && !AGENT.status) {
    try {
      const [status, conversations] = await Promise.all([api('/agent/status'), api('/agent/conversations')]);
      AGENT.status = status;
      AGENT.conversations = conversations.conversations;
      // Land on whatever was talked about most recently, same as reopening
      // any chat app — an empty account just gets a blank first thread.
      if (AGENT.conversations.length) {
        await openAgentConversation(AGENT.conversations[0].id);
        return;
      }
    } catch (err) { /* the panel still opens; the next send will surface the error */ }
  }
  renderAgentBubble();
}

// Reveals text a few characters at a time instead of dropping the whole
// reply in at once — the "thinking, then typing" feel of a live reply
// rather than a message that was simply delayed. Speed scales with length
// so a long answer doesn't take forever to finish appearing.
function typeOutReply(messageIndex, fullText) {
  const chunkSize = Math.max(1, Math.round(fullText.length / 90));
  AGENT.streaming = true;
  let pos = 0;
  return new Promise(resolve => {
    const timer = setInterval(() => {
      pos = Math.min(fullText.length, pos + chunkSize);
      AGENT.messages[messageIndex].content = fullText.slice(0, pos);
      renderAgentBubble();
      if (pos >= fullText.length) {
        clearInterval(timer);
        AGENT.streaming = false;
        resolve();
      }
    }, 18);
  });
}

async function submitAgentMessage(evt) {
  evt.preventDefault();
  const input = document.getElementById('agent-input');
  const text = input.value.trim();
  if (!text || AGENT.sending || AGENT.streaming) return;
  input.value = '';
  AGENT.messages.push({ role: 'user', content: text });
  AGENT.sending = true;
  renderAgentBubble();

  try {
    const r = await api('/agent/chat', {
      method: 'POST',
      body: JSON.stringify({ message: text, conversationId: AGENT.conversationId })
    });
    AGENT.sending = false;
    AGENT.status = Object.assign({}, AGENT.status, { tokensUsed: r.monthTotal, monthlyLimit: r.monthlyLimit });
    // First message of a new thread — now it has a real id and a title, so
    // it belongs in the list from here on.
    if (!AGENT.conversationId) {
      AGENT.conversationId = r.conversationId;
      AGENT.conversationTitle = r.conversationTitle;
      AGENT.conversations = [{ id: r.conversationId, title: r.conversationTitle, updatedAt: Date.now() }].concat(AGENT.conversations);
    }
    AGENT.messages.push({ role: 'assistant', content: '' });
    await typeOutReply(AGENT.messages.length - 1, r.reply);
    // A node may have just been added or checked from the chat — reflect it
    // on the dashboard right away instead of waiting for the next poll.
    refreshAll().then(render).catch(() => {});
  } catch (err) {
    AGENT.messages.push({ role: 'assistant', content: '⚠️ ' + err.message });
  } finally {
    AGENT.sending = false;
    AGENT.streaming = false;
    renderAgentBubble();
  }
}

document.addEventListener('DOMContentLoaded', renderAgentBubble);
