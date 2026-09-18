'use strict';
const fs = require('fs');
const path = require('path');
const express = require('express');
const { config, assertSupabaseConfigured } = require('./src/config');
const store = require('./src/store');
const auth = require('./src/auth');
const { createApiRouter } = require('./src/api');
const { startChecker } = require('./src/checker');
const telegram = require('./src/telegram');

async function main() {
  assertSupabaseConfigured();
  await store.init();
  await auth.init(store);

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // so req.ip is the real client behind a reverse proxy
  app.use(express.json({ limit: '256kb' }));
  app.use(auth.cookieMiddleware);

  app.use('/api', createApiRouter(store, auth));

  // Cloudflare's default zone settings force a 4-hour browser cache TTL on
  // static extensions like .js/.css at the edge, overriding whatever the
  // origin sends — a plain `no-cache` header here does not reach the
  // browser through it. So every deploy gets its own version tag baked into
  // the asset URLs index.html requests (?v=<start time>); a URL nobody has
  // fetched before is never a cache hit, at either layer, no Cloudflare
  // dashboard change required. index.html itself still needs to be fetched
  // fresh each time for the new tag to ever reach a visitor — Cloudflare
  // does not apply that same static-extension caching to HTML documents, so
  // `no-cache` on the document itself is sufficient there.
  const ASSET_VERSION = String(Date.now());
  const indexPath = path.join(__dirname, 'public', 'index.html');
  const indexHtml = fs.readFileSync(indexPath, 'utf8')
    .replace('src="app.js"', `src="app.js?v=${ASSET_VERSION}"`)
    .replace('src="agent.js"', `src="agent.js?v=${ASSET_VERSION}"`)
    .replace('href="styles.css"', `href="styles.css?v=${ASSET_VERSION}"`);

  app.get('/', (req, res) => {
    res.set('Cache-Control', 'no-cache').type('html').send(indexHtml);
  });
  app.use(express.static(path.join(__dirname, 'public'), { index: false }));

  app.use((err, req, res, next) => {
    console.error('MonSys request error:', err.message);
    if (res.headersSent) return next(err);
    res.status(500).json({ error: 'Something went wrong on the server' });
  });

  const server = app.listen(config.port, config.host, () => {
    console.log(`MonSys is running at http://${config.host}:${config.port}`);
  });

  const stopChecker = startChecker(store);
  const stopTelegram = telegram.startLinkListener(store);

  function shutdown() {
    stopChecker();
    stopTelegram();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch(err => {
  console.error(err.message);
  process.exit(1);
});
