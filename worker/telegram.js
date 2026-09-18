// Telegram — a port of src/telegram.js for the Workers runtime. Sending is
// identical (plain fetch). Receiving switches from long-polling (which needs
// a persistent process a Worker doesn't have) to a webhook: Telegram POSTs
// updates to /api/telegram/webhook itself, which index.js routes to
// handleWebhookUpdate() below.

const API = 'https://api.telegram.org/bot';

export function isConfigured(config) {
  return !!config.telegramBotToken;
}

async function call(config, method, payload) {
  if (!isConfigured(config)) throw new Error('No Telegram bot token configured');
  const res = await fetch(API + config.telegramBotToken + '/' + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const body = await res.json().catch(() => ({}));
  if (!body.ok) throw new Error('Telegram ' + method + ' failed: ' + (body.description || res.status));
  return body.result;
}

export function esc(text) {
  return String(text == null ? '' : text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export async function send(config, chatId, html) {
  if (!chatId) return false;
  try {
    await call(config, 'sendMessage', { chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true });
    return true;
  } catch (err) {
    console.warn('MonSys: Telegram send failed -', err.message);
    return false;
  }
}

export async function getBotUsername(config) {
  if (!isConfigured(config)) return null;
  try {
    const me = await call(config, 'getMe', {});
    return me.username || null;
  } catch (err) {
    console.warn('MonSys: could not read the Telegram bot identity -', err.message);
    return null;
  }
}

// Registers this Worker's URL as the bot's webhook — run once (or whenever
// the domain changes), not on every request. secret_token is echoed back on
// every update as the x-telegram-bot-api-secret-token header, which the
// webhook route in index.js checks so a stranger can't POST fake updates.
export async function setWebhook(config, publicUrl) {
  return call(config, 'setWebhook', {
    url: publicUrl.replace(/\/+$/, '') + '/api/telegram/webhook',
    secret_token: config.telegramBotToken.slice(0, 32)
  });
}

// Same "/start <code>" linking logic as src/telegram.js's long-poll handler,
// just invoked once per incoming update instead of once per poll iteration.
export async function handleWebhookUpdate(config, store, update) {
  const msg = update.message;
  if (!msg || !msg.text) return;
  const match = /^\/start(?:\s+(\S+))?/.exec(msg.text.trim());
  if (!match) return;

  const chatId = msg.chat && msg.chat.id;
  const code = match[1];
  if (!code) {
    await send(config, chatId, 'Welcome to MonSys. Open <b>Settings &gt; Notifications</b> in the dashboard and press <b>Connect Telegram</b> to get your link code.');
    return;
  }

  const ownerId = await store.findOwnerByTelegramCode(code);
  if (!ownerId) {
    await send(config, chatId, 'That link code is not valid or has already been used. Generate a new one from <b>Settings &gt; Notifications</b>.');
    return;
  }

  const settings = await store.loadSettings(ownerId);
  await store.updateSettings(ownerId, {
    notifications: Object.assign({}, settings.notifications, { telegramChatId: String(chatId), telegramLinkCode: '' })
  });
  await send(config, chatId, '✅ Connected. This chat will now receive MonSys alerts.');
}
