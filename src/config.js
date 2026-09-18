'use strict';
const fs = require('fs');
const path = require('path');

// Minimal .env reader — avoids a dependency for the handful of values we need.
// Values already present in the real environment win, so hosting platforms
// that inject env vars directly keep working without a .env file.
function loadEnv() {
  const file = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

loadEnv();

const config = {
  port: process.env.PORT ? Number(process.env.PORT) : 5055,
  host: process.env.HOST || '127.0.0.1',
  supabaseUrl: (process.env.SUPABASE_URL || '').replace(/\/+$/, ''),
  supabaseServiceKey: process.env.SUPABASE_SERVICE_KEY || '',
  checkRetentionHours: process.env.CHECK_RETENTION_HOURS
    ? Number(process.env.CHECK_RETENTION_HOURS)
    : 24,
  // One bot serves every account: users link their own chat to it with a
  // one-time code, so nobody has to create a bot of their own.
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
  // Only used to build the "open the bot" link shown in Settings, and the
  // "Open MonSys" button in alert emails.
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/+$/, ''),

  // Email alerts, sent through Resend's HTTP API (no SMTP setup required).
  resendApiKey: process.env.RESEND_API_KEY || '',
  resendFromAddress: process.env.RESEND_FROM_ADDRESS || 'MonSys <alerts@monsys.auniquedeveloper.com>',

  // The assistant. One API key, billed to the operator; each account gets a
  // monthly token allowance so no single account can run up the whole bill.
  // Three ways to configure it: a direct OpenAI key, OpenRouter (proxies
  // Claude and many others behind one OpenAI-compatible API), or a direct
  // Anthropic key. When more than one is set, OpenAI wins (see
  // activeProvider() in agent.js) — it's whichever account currently has
  // funds on it.
  openaiApiKey: process.env.OPENAI_API_KEY || '',
  openaiModel: process.env.OPENAI_MODEL || 'gpt-5.1',
  anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
  anthropicModel: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5',
  openrouterApiKey: process.env.OPENROUTER_API_KEY || '',
  openrouterModel: process.env.OPENROUTER_MODEL || 'anthropic/claude-sonnet-5',
  freeMonthlyTokens: process.env.FREE_MONTHLY_TOKENS
    ? Number(process.env.FREE_MONTHLY_TOKENS)
    : 50000,
  proMonthlyTokens: process.env.PRO_MONTHLY_TOKENS
    ? Number(process.env.PRO_MONTHLY_TOKENS)
    : 1000000,

  // Machine access for the n8n workflows (GET /api/agent/context): a shared
  // bearer token rather than a login, since nothing there is a person typing
  // a password. Scoped to one specific account (the operator's own) rather
  // than every account on the platform — this is a personal monitoring feed,
  // not a cross-tenant reporting API.
  agentToken: process.env.AGENT_TOKEN || '',
  agentOwnerEmail: process.env.AGENT_OWNER_EMAIL || ''
};

function isPlaceholder(value) {
  return !value || /^(paste|your|replace)/i.test(value) || value.includes('YOUR-PROJECT-REF');
}

function assertSupabaseConfigured() {
  const missing = [];
  if (isPlaceholder(config.supabaseUrl)) missing.push('SUPABASE_URL');
  if (isPlaceholder(config.supabaseServiceKey)) missing.push('SUPABASE_SERVICE_KEY');
  if (missing.length) {
    throw new Error(
      '\nMonSys is not configured yet — still needs: ' + missing.join(' and ') + '\n\n' +
      'Open the .env file in this folder and paste in the value(s).\n' +
      'The service key is in the Supabase dashboard under:\n' +
      '  your project > Settings > API > Project API keys > service_role\n' +
      'Use the "service_role" key, not "anon".\n'
    );
  }
}

module.exports = { config, assertSupabaseConfigured };
