'use strict';
const { config } = require('./config');

const API = 'https://api.telegram.org/bot';

function isConfigured() {
  return !!config.telegramBotToken;
}

async function call(method, payload) {
  if (!isConfigured()) throw new Error('No Telegram bot token configured');
  const res = await fetch(API + config.telegramBotToken + '/' + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const body = await res.json().catch(() => ({}));
  if (!body.ok) {
    throw new Error('Telegram ' + method + ' failed: ' + (body.description || res.status));
  }
  return body.result;
}

// Telegram rejects unescaped angle brackets in HTML mode, and node names and
// error strings routinely contain them (think "<html> returned 500").
function esc(text) {
  return String(text == null ? '' : text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function send(chatId, html) {
  if (!chatId) return false;
  try {
    await call('sendMessage', {
      chat_id: chatId,
      text: html,
      parse_mode: 'HTML',
      disable_web_page_preview: true
    });
    return true;
  } catch (err) {
    console.warn('MonSys: Telegram send failed -', err.message);
    return false;
  }
}

async function getBotUsername() {
  if (!isConfigured()) return null;
  try {
    const me = await call('getMe', {});
    return me.username || null;
  } catch (err) {
    console.warn('MonSys: could not read the Telegram bot identity -', err.message);
    return null;
  }
}

// Long-polls getUpdates looking for "/start <code>". Polling is used rather
// than a webhook so linking works before the app has a public URL, and keeps
// working if the domain or certificate is ever in flux.
function startLinkListener(store) {
  if (!isConfigured()) {
    console.log('MonSys: no TELEGRAM_BOT_TOKEN set — Telegram alerts are disabled.');
    return () => {};
  }

  let offset = 0;
  let stopped = false;

  async function handle(update) {
    const msg = update.message;
    if (!msg || !msg.text) return;
    const match = /^\/start(?:\s+(\S+))?/.exec(msg.text.trim());
    if (!match) return;

    const chatId = msg.chat && msg.chat.id;
    const code = match[1];
    if (!code) {
      await send(chatId, 'Welcome to MonSys. Open <b>Settings &gt; Notifications</b> in the dashboard and press <b>Connect Telegram</b> to get your link code.');
      return;
    }

    const ownerId = await store.findOwnerByTelegramCode(code);
    if (!ownerId) {
      await send(chatId, 'That link code is not valid or has already been used. Generate a new one from <b>Settings &gt; Notifications</b>.');
      return;
    }

    const settings = await store.loadSettings(ownerId);
    await store.updateSettings(ownerId, {
      notifications: Object.assign({}, settings.notifications, {
        telegramChatId: String(chatId),
        // Burn the code so a leaked link cannot be replayed by someone else.
        telegramLinkCode: ''
      })
    });
    await send(chatId, '✅ Connected. This chat will now receive MonSys alerts.');
    console.log('MonSys: Telegram linked for account', ownerId);
  }

  async function loop() {
    while (!stopped) {
      try {
        const updates = await call('getUpdates', { offset, timeout: 30 });
        for (const update of updates) {
          offset = update.update_id + 1;
          try {
            await handle(update);
          } catch (err) {
            console.warn('MonSys: Telegram update failed -', err.message);
          }
        }
      } catch (err) {
        if (stopped) return;
        console.warn('MonSys: Telegram polling error -', err.message);
        // Back off so a bad token or an outage does not spin the loop.
        await new Promise(r => setTimeout(r, 10000));
      }
    }
  }

  loop();
  console.log('MonSys: Telegram bot listening for account links.');
  return () => { stopped = true; };
}

module.exports = { isConfigured, send, esc, getBotUsername, startLinkListener };
