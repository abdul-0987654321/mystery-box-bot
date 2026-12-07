'use strict';

const express = require('express');
const cookieParser = require('cookie-parser');
const { config, validate } = require('./config');
const webhook = require('./bot/webhook');
const dashboard = require('./dashboard/routes');
const store = require('./bot/store');
const expireJob = require('./jobs/expireReservations');
const { pool } = require('./db/pool');
const { applySchema } = require('./db/migrate');
const wa = require('./meta/client');
const { isExpired } = require('./expiry');

validate();

const app = express();

app.set('trust proxy', 1); // Render sits behind a proxy

// Meta signs the webhook with a hash of the EXACT bytes it sent. Parsing
// and re-serialising the JSON changes those bytes and breaks the hash, so
// the untouched buffer is kept for webhook.js to verify against.
app.use(
  express.json({
    // Uploaded photos arrive as base64 inside JSON.
    limit: '12mb',
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

const STARTED_AT = new Date().toISOString();

// Render pings this to check the service is alive. It also reports which
// parts are switched on, so setup can be checked from a browser.
app.get('/health', async (req, res) => {
  let meta = { accessToken: config.meta.accessToken, phoneNumberId: config.meta.phoneNumberId, appSecret: config.meta.appSecret };
  try {
    meta = await wa.getMetaConfig();
  } catch (e) {
    /* database may be down; keep env fallback */
  }
  const features = {
    whatsapp: meta.accessToken && meta.phoneNumberId
      ? 'on'
      : 'off - META_ACCESS_TOKEN / META_PHONE_NUMBER_ID missing',
    signature: meta.appSecret
      ? 'on'
      : 'off - META_APP_SECRET missing, webhooks are not verified',
    ai: config.features.openai ? 'on' : 'off - OPENAI_API_KEY missing, using keyword matching',
    alerts: config.features.alerts ? 'on' : 'off - ALERT_NUMBERS empty',
  };
  // Which build is actually running, so "is my fix live?" is a
  // question the browser can answer instead of the Render dashboard.
  const build = {
    commit: (process.env.RENDER_GIT_COMMIT || 'unknown').slice(0, 7),
    startedAt: STARTED_AT,
    upSeconds: Math.round((Date.now() - Date.parse(STARTED_AT)) / 1000),
  };

  try {
    await pool.query('SELECT 1 FROM locations LIMIT 1');
    res.json({ ok: true, db: 'up', expired: isExpired(), build, features });
  } catch (err) {
    res.status(503).json({ ok: false, db: 'down', expired: isExpired(), error: err.message, build, features });
  }
});

app.get('/', (req, res) => res.redirect('/dashboard'));

/**
 * Uploaded pictures, served with no login.
 *
 * This has to be open: WhatsApp fetches the file itself to attach it
 * to a message, and it arrives as an anonymous request. The ids are
 * random, so an open route is not a browsable one.
 */
app.get('/i/:id', async (req, res) => {
  const id = String(req.params.id || '');
  if (!/^[0-9a-f]{32}$/.test(id)) return res.status(404).end();

  try {
    const image = await store.getImage(id);
    if (!image) return res.status(404).end();
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.type(image.mime).send(image.bytes);
  } catch (err) {
    console.error('[images] could not serve', id, err.message);
    res.status(500).end();
  }
});

app.use('/webhook', webhook);
app.use('/dashboard', dashboard);

app.use((req, res) => res.status(404).json({ error: 'Not found' }));

// Last line of defence: log the real error, show the client nothing useful.
app.use((err, req, res, next) => {
  console.error('[error]', err.stack || err.message);
  res.status(500).json({ error: 'Something went wrong' });
});

let server;

async function boot() {
  // Render's free plan has no Shell tab, so the schema is applied here
  // rather than as a separate command nobody can run. Everything in
  // schema.sql is CREATE ... IF NOT EXISTS, so this is safe every boot.
  try {
    console.log('[boot] applying database schema...');
    await applySchema();
    console.log('[boot] schema up to date.');
  } catch (err) {
    console.error('[boot] could not apply the schema:', err.message);
    console.error('[boot] check DATABASE_URL - the app cannot run without its tables.');
    process.exit(1);
  }

  const base = config.publicUrl || `http://localhost:${config.port}`;

  server = app.listen(config.port, () => {
    console.log(`\n  Mystery Box Bot listening on port ${config.port}`);
    console.log(`  Dashboard:    ${base}/dashboard`);
    console.log(`  Health check: ${base}/health`);
    console.log(`  Meta webhook: ${base}/webhook/whatsapp`);
    console.log(`  Verify token: ${config.meta.verifyToken}\n`);
    expireJob.start();
  });
}

boot();

function shutdown(signal) {
  console.log(`[${signal}] shutting down`);
  if (server) {
    server.close(() => {
      pool.end().finally(() => process.exit(0));
    });
  } else {
    pool.end().finally(() => process.exit(0));
  }
  setTimeout(() => process.exit(1), 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
