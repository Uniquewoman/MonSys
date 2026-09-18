'use strict';
const { config } = require('./config');
const { performCheck, buildDailyReport } = require('./checker');

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';

function isConfigured() {
  return !!(config.openaiApiKey || config.openrouterApiKey || config.anthropicApiKey);
}

// Direct OpenAI wins when more than one is set — it's whichever account
// currently has funds on it. OpenRouter is next (proxies Claude and many
// others behind the same OpenAI-compatible API), then a direct Anthropic key.
function activeProvider() {
  if (config.openaiApiKey) return 'openai';
  if (config.openrouterApiKey) return 'openrouter';
  if (config.anthropicApiKey) return 'anthropic';
  return null;
}

function monthlyLimitFor(settings) {
  return settings.plan === 'pro' ? config.proMonthlyTokens : config.freeMonthlyTokens;
}

const SYSTEM_PROMPT = `You are the MonSys assistant — a guide built into the MonSys monitoring dashboard, for
the account that's currently signed in. You can see and act on exactly this one account's data —
never imply you know about any other account.

## Scope — this is the most important rule

You only help with MonSys itself: signing in, adding sites and nodes, reading statuses and reports,
setting up alerts, account and team settings, billing/usage. If someone asks something unrelated to
MonSys (general chit-chat, coding help, another product, world knowledge, anything off-topic),
say briefly that you're the MonSys assistant and can only help with this platform, then stop —
don't answer the off-topic question even partially.

## Teaching how to use the app

When someone asks "how do I do X" (how do I log in, how do I add a node, how do I change my
password, how do I connect Telegram, etc.), answer as clear numbered steps naming the actual button
and field labels in the app, not vague advice. Some of the real navigation, so you don't have to
guess it:
- Add a site or node: Settings → "Add site" / "Add node" (the node picker asks what kind of thing
  you're monitoring first, then only the fields that kind needs).
- Change your name/email/password: click your name top-right → Account.
- Turn Telegram alerts on: Settings → Notifications → "Connect Telegram" (opens the bot with a
  one-time code — you press Start there; the assistant cannot do this step for you).
- Turn email alerts on/off, or choose which severities notify you: Settings → Notifications, or just
  ask me and I'll change it with update_notification_settings.
- Reset a forgotten password: the "Forgot password?" link on the sign-in screen — email, then a
  code, then a new password, as three separate steps.

## Adding a node

Use add_node yourself instead of just describing the form — when someone gives you enough detail (a
URL, or a host to ping, or a database host and port), add it and confirm what you set up. If
something essential is missing (no URL, no host), ask for exactly that, don't guess a value.

## Alerts by request ("email me if this goes down")

You can turn on email (and, if Telegram is already connected, it's already on) for specific
severities with update_notification_settings — but this is an account-wide setting, not a per-node
one: MonSys doesn't support "alert me for this node but not that one" yet. Say that plainly when it's
relevant, e.g. "I've turned on email alerts for down/critical — that applies to every node on your
account, not just this one." If Telegram isn't connected yet, tell them to connect it from Settings
yourself; you can't establish that connection.

## Explaining statuses

"down" = did not respond at all. "critical" = responded but failed the check (wrong status code, or
a JSON value outside what was expected). "warning" = responded, just slower than the warning
threshold. A node with a null uptime has simply never been checked yet — normal for one just added.

## Other

For "how much budget/quota do I have left", use get_usage rather than guessing.
Reply in the same language the user writes in (Arabic or English) — most users write Arabic, often
mixed with English technical terms; mirror that naturally.
Keep replies short — a few sentences, or a short numbered list. This is a chat panel, not a report.`;

const TOOLS = [
  {
    name: 'list_sites_and_nodes',
    description: "List every site and node in the user's account, with each node's current status, kind, monitor type, and target (URL/host/port) so you know what already exists before adding something new or explaining a status.",
    input_schema: { type: 'object', properties: {} }
  },
  {
    name: 'get_node_history',
    description: "Get a node's recent check history and events (status changes) by name or id — use this when asked why something went down, or how stable it has been.",
    input_schema: {
      type: 'object',
      properties: { nodeName: { type: 'string', description: 'Node name or id, matched case-insensitively' } },
      required: ['nodeName']
    }
  },
  {
    name: 'add_node',
    description: 'Add a new node to monitor. Pick monitorType based on what the user gave you: "http" for anything with a URL (websites, APIs, Supabase health endpoints), "tcp" for a database or any host+port, "ping" for a bare server/device IP with no port. Runs a real check immediately after creating it.',
    input_schema: {
      type: 'object',
      properties: {
        siteName: { type: 'string', description: 'Which site this belongs under — an existing one, or a new name to create' },
        name: { type: 'string' },
        kind: { type: 'string', enum: ['website', 'api', 'database', 'service', 'llm', 'server', 'device', 'network'] },
        monitorType: { type: 'string', enum: ['http', 'tcp', 'ping'] },
        url: { type: 'string', description: 'For monitorType http' },
        host: { type: 'string', description: 'For monitorType tcp or ping' },
        port: { type: 'number', description: 'For monitorType tcp' },
        headers: { type: 'object', description: 'Optional request headers, e.g. an API key' },
        jsonPath: { type: 'string', description: 'Optional dotted path to a value inside the JSON response' },
        expectValue: { type: 'string', description: 'Optional value that jsonPath must equal for the node to be healthy' }
      },
      required: ['siteName', 'name', 'kind', 'monitorType']
    }
  },
  {
    name: 'get_usage',
    description: "Get the user's AI assistant usage for the current month: tokens used, the monthly limit, and their plan.",
    input_schema: { type: 'object', properties: {} }
  },
  {
    name: 'get_today_report',
    description: "Get today's uptime summary across the whole account: average availability, outage count, and which nodes had the least uptime.",
    input_schema: { type: 'object', properties: {} }
  },
  {
    name: 'update_notification_settings',
    description: 'Turn email alerts on/off and choose which severities notify (down, critical, warning, recovered). Applies to the whole account, not a single node — MonSys does not support per-node alert rules yet. Cannot connect Telegram itself (that needs the user to click Connect in Settings); only report whether it is already connected.',
    input_schema: {
      type: 'object',
      properties: {
        email: { type: 'boolean', description: 'Turn email alerts on or off' },
        notifyOnDown: { type: 'boolean' },
        notifyOnCritical: { type: 'boolean' },
        notifyOnWarning: { type: 'boolean' },
        notifyOnRecovered: { type: 'boolean' }
      }
    }
  },
  {
    name: 'set_reminder',
    description: 'Set a reminder that will be delivered to the user (by Telegram, if connected) at a future time.',
    input_schema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
        inMinutes: { type: 'number', description: 'How many minutes from now to remind them' }
      },
      required: ['message', 'inMinutes']
    }
  }
];

async function callAnthropic(messages) {
  const res = await fetch(ANTHROPIC_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': config.anthropicApiKey,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: config.anthropicModel,
      max_tokens: 1024,
      system: SYSTEM_PROMPT,
      tools: TOOLS,
      messages
    })
  });
  const body = await res.json();
  if (!res.ok) {
    throw new Error((body && body.error && body.error.message) || 'Anthropic API error (' + res.status + ')');
  }
  return body;
}

// Anthropic's tool schema (name/description/input_schema) translated into
// OpenAI's function-calling shape — the two tool lists must describe the
// exact same operations, so TOOLS above stays the single source of truth.
const OPENAI_TOOLS = TOOLS.map(t => ({
  type: 'function',
  function: { name: t.name, description: t.description, parameters: t.input_schema }
}));

// Shared by both OpenAI and OpenRouter — they speak the exact same
// OpenAI-compatible Chat Completions format, just at different URLs with
// different auth/model.
async function callOpenAICompatible(url, apiKey, model, extraHeaders, messages) {
  const res = await fetch(url, {
    method: 'POST',
    headers: Object.assign({
      'content-type': 'application/json',
      authorization: 'Bearer ' + apiKey
    }, extraHeaders || {}),
    body: JSON.stringify({
      model,
      messages: [{ role: 'system', content: SYSTEM_PROMPT }].concat(messages),
      tools: OPENAI_TOOLS,
      tool_choice: 'auto'
    })
  });
  const body = await res.json();
  if (!res.ok) {
    throw new Error((body && body.error && body.error.message) || 'API error (' + res.status + ')');
  }
  return body;
}

function callOpenAI(messages) {
  return callOpenAICompatible(OPENAI_URL, config.openaiApiKey, config.openaiModel, null, messages);
}

function callOpenRouter(messages) {
  return callOpenAICompatible(OPENROUTER_URL, config.openrouterApiKey, config.openrouterModel, {
    // Optional, but OpenRouter uses these to attribute usage in its
    // dashboard rather than showing an anonymous script.
    'HTTP-Referer': config.publicUrl || 'https://monsys.local',
    'X-Title': 'MonSys'
  }, messages);
}

// Executes one tool call against this account's own data. Every read and
// write here is scoped to `owner` exactly like the REST API — the agent has
// no more reach into the database than the dashboard itself does.
async function runTool(store, owner, name, input) {
  if (name === 'list_sites_and_nodes') {
    const [sites, nodes] = await Promise.all([store.listSites(owner), store.listNodes(owner)]);
    return {
      sites: sites.map(s => ({ id: s.id, name: s.name })),
      nodes: nodes.map(n => ({
        id: n.id, siteId: n.siteId, name: n.name, kind: n.kind,
        monitorType: n.monitor ? n.monitor.type : 'manual',
        target: n.monitor ? (n.monitor.url || (n.monitor.host ? n.monitor.host + (n.monitor.port ? ':' + n.monitor.port : '') : null)) : null,
        status: n.status, lastLatencyMs: n.lastLatencyMs, lastError: n.lastError, lastCheckAt: n.lastCheckAt
      }))
    };
  }

  if (name === 'get_node_history') {
    const nodes = await store.listNodes(owner);
    const q = String(input.nodeName || '').toLowerCase();
    const node = nodes.find(n => n.id === input.nodeName || n.name.toLowerCase() === q) ||
      nodes.find(n => n.name.toLowerCase().includes(q));
    if (!node) return { error: 'No node matching "' + input.nodeName + '"' };
    const [history, events] = await Promise.all([
      store.nodeHistory(node.id, 50),
      store.listEventsForNode(owner, node.id, 20)
    ]);
    return {
      node: { name: node.name, status: node.status },
      recentChecks: history.slice(-15),
      recentEvents: events.map(e => ({ severity: e.severity, message: e.message, at: e.at }))
    };
  }

  if (name === 'add_node') {
    let sites = await store.listSites(owner);
    let site = sites.find(s => s.name.toLowerCase() === String(input.siteName || '').toLowerCase());
    if (!site) site = await store.addSite(owner, input.siteName || 'Default');

    const monitor = { type: input.monitorType };
    if (input.monitorType === 'http') {
      if (!input.url) return { error: 'A URL is required for an HTTP check' };
      monitor.url = /^https?:\/\//i.test(input.url) ? input.url : 'https://' + input.url;
      if (input.headers && typeof input.headers === 'object') monitor.headers = input.headers;
      if (input.jsonPath) monitor.jsonPath = input.jsonPath;
      if (input.expectValue !== undefined) monitor.expectValue = [String(input.expectValue)];
    } else if (input.monitorType === 'tcp') {
      if (!input.host || !input.port) return { error: 'A host and port are required for a TCP check' };
      monitor.host = input.host;
      monitor.port = Number(input.port);
    } else if (input.monitorType === 'ping') {
      if (!input.host) return { error: 'A host or IP is required for a ping check' };
      monitor.host = input.host;
    } else {
      return { error: 'Unknown monitorType: ' + input.monitorType };
    }

    const node = await store.addNode(owner, { name: input.name, kind: input.kind, siteId: site.id, monitor });
    let checked = node;
    try { checked = await performCheck(store, Object.assign({}, node, { ownerId: owner })); } catch (err) { /* still created */ }
    return {
      created: true,
      node: { name: node.name, site: site.name, status: checked ? checked.status : 'unknown', detail: checked ? checked.lastError : null }
    };
  }

  if (name === 'get_usage') {
    const settings = await store.loadSettings(owner);
    const usage = await store.getUsage(owner);
    return { plan: settings.plan, tokensUsed: usage.tokensUsed, monthlyLimit: monthlyLimitFor(settings), period: usage.period };
  }

  if (name === 'get_today_report') {
    const date = new Date().toISOString().slice(0, 10);
    return await buildDailyReport(store, owner, date);
  }

  if (name === 'update_notification_settings') {
    const current = await store.loadSettings(owner);
    const notifications = {};
    if (input.email !== undefined) {
      notifications.email = Object.assign({}, current.notifications.email, { enabled: !!input.email });
    }
    const notifyOn = {};
    if (input.notifyOnDown !== undefined) notifyOn.down = !!input.notifyOnDown;
    if (input.notifyOnCritical !== undefined) notifyOn.crit = !!input.notifyOnCritical;
    if (input.notifyOnWarning !== undefined) notifyOn.warn = !!input.notifyOnWarning;
    if (input.notifyOnRecovered !== undefined) notifyOn.recovered = !!input.notifyOnRecovered;
    if (Object.keys(notifyOn).length) notifications.notifyOn = notifyOn;
    if (!Object.keys(notifications).length) return { error: 'Nothing to change — say which alerts and which channel' };

    const updated = await store.updateSettings(owner, { notifications });
    return {
      updated: true,
      email: { enabled: updated.notifications.email.enabled },
      telegramConnected: !!updated.notifications.telegramChatId,
      notifyOn: updated.notifications.notifyOn,
      note: 'This applies account-wide, to every node — MonSys does not support per-node alert rules yet.'
    };
  }

  if (name === 'set_reminder') {
    const minutes = Number(input.inMinutes) || 0;
    const dueAt = Date.now() + Math.max(1, minutes) * 60000;
    const reminder = await store.addReminder(owner, input.message, dueAt);
    return { scheduled: true, message: reminder.message, dueAt: reminder.dueAt };
  }

  return { error: 'Unknown tool: ' + name };
}

// A tool-use turn is not the end of the conversation — the model expects the
// tool's result fed back before it can produce the reply the user actually
// sees, so each of these loops until a turn ends without asking for a tool.

async function runAnthropicLoop(store, owner, messages) {
  let totalIn = 0, totalOut = 0, finalText = '';
  for (let round = 0; round < 6; round++) {
    const response = await callAnthropic(messages);
    totalIn += (response.usage && response.usage.input_tokens) || 0;
    totalOut += (response.usage && response.usage.output_tokens) || 0;

    const textParts = response.content.filter(b => b.type === 'text').map(b => b.text);
    finalText = textParts.join('\n').trim() || finalText;

    const toolUses = response.content.filter(b => b.type === 'tool_use');
    if (!toolUses.length || response.stop_reason !== 'tool_use') break;

    messages.push({ role: 'assistant', content: response.content });
    const toolResults = [];
    for (const call of toolUses) {
      let result;
      try {
        result = await runTool(store, owner, call.name, call.input || {});
      } catch (err) {
        result = { error: err.message };
      }
      toolResults.push({ type: 'tool_result', tool_use_id: call.id, content: JSON.stringify(result) });
    }
    messages.push({ role: 'user', content: toolResults });
  }
  return { finalText, totalIn, totalOut };
}

// Shared by OpenAI and OpenRouter — identical response shape (choices[0].message).
async function runOpenAIStyleLoop(store, owner, messages, callFn) {
  let totalIn = 0, totalOut = 0, finalText = '';
  for (let round = 0; round < 6; round++) {
    const response = await callFn(messages);
    const choice = response.choices && response.choices[0];
    if (!choice) break;
    const usage = response.usage || {};
    totalIn += usage.prompt_tokens || 0;
    totalOut += usage.completion_tokens || 0;

    const msg = choice.message || {};
    if (msg.content) finalText = String(msg.content).trim() || finalText;

    const toolCalls = msg.tool_calls || [];
    if (!toolCalls.length || choice.finish_reason !== 'tool_calls') break;

    messages.push({ role: 'assistant', content: msg.content || null, tool_calls: toolCalls });
    for (const call of toolCalls) {
      let input = {};
      try { input = JSON.parse(call.function.arguments || '{}'); } catch (err) { /* leave empty */ }
      let result;
      try {
        result = await runTool(store, owner, call.function.name, input);
      } catch (err) {
        result = { error: err.message };
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }
  return { finalText, totalIn, totalOut };
}

// One user turn: runs the assistant conversation to completion (including any
// tool round-trips), enforces the monthly budget, and persists the transcript.
async function chat(store, owner, conversationId, userText, history) {
  const provider = activeProvider();
  if (!provider) {
    throw Object.assign(new Error('The AI assistant is not set up on this server yet.'), { code: 'NOT_CONFIGURED' });
  }

  const settings = await store.loadSettings(owner);
  const usage = await store.getUsage(owner);
  const limit = monthlyLimitFor(settings);
  if (usage.tokensUsed >= limit) {
    throw Object.assign(
      new Error(
        settings.plan === 'pro'
          ? "You've used this month's assistant budget. It resets at the start of next month."
          : "You've used this month's free assistant budget (" + limit.toLocaleString() + ' tokens). Upgrade for a higher limit, or wait for it to reset next month.'
      ),
      { code: 'BUDGET_EXCEEDED', usage, limit }
    );
  }

  const messages = (history || []).map(m => ({ role: m.role, content: m.content }))
    .concat([{ role: 'user', content: userText }]);

  const { finalText, totalIn, totalOut } = provider === 'anthropic'
    ? await runAnthropicLoop(store, owner, messages)
    : await runOpenAIStyleLoop(store, owner, messages, provider === 'openai' ? callOpenAI : callOpenRouter);

  const totalTokens = totalIn + totalOut;
  await store.addUsage(owner, totalTokens);
  await store.addAgentMessage(owner, conversationId, 'user', userText, totalIn, null);
  await store.addAgentMessage(owner, conversationId, 'assistant', finalText, null, totalOut);
  await store.touchConversation(owner, conversationId);

  const newUsage = usage.tokensUsed + totalTokens;
  return { reply: finalText, tokensUsed: totalTokens, monthTotal: newUsage, monthlyLimit: limit };
}

module.exports = { isConfigured, chat, monthlyLimitFor };
