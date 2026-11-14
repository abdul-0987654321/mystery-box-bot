'use strict';

const express = require('express');
const cookieParser = require('cookie-parser');
const { config, validate } = require('./config');
const webhook = require('./bot/webhook');
const dashboard = require('./dashboard/routes');
const expireJob = require('./jobs/expireReservations');
const { pool } = require('./db/pool');

validate();

const app = express();

app.set('trust proxy', 1); // Render sits behind a proxy
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// Render pings this to check the service is alive.
app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, db: 'up' });
  } catch (err) {
    res.status(503).json({ ok: false, db: 'down', error: err.message });
  }
});

app.get('/', (req, res) => res.redirect('/dashboard'));

app.use('/webhook', webhook);
app.use('/dashboard', dashboard);

app.use((req, res) => res.status(404).json({ error: 'Not found' }));

// Last line of defence: log the real error, show the client nothing useful.
app.use((err, req, res, next) => {
  console.error('[error]', err.stack || err.message);
  res.status(500).json({ error: 'Something went wrong' });
});

const server = app.listen(config.port, () => {
  console.log(`\n  Mystery Box Bot listening on port ${config.port}`);
  console.log(`  Dashboard: ${config.publicUrl || `http://localhost:${config.port}`}/dashboard`);
  console.log(
    `  Wati webhook: ${config.publicUrl || `http://localhost:${config.port}`}/webhook/wati?token=${config.wati.webhookToken}\n`
  );
  expireJob.start();
});

function shutdown(signal) {
  console.log(`[${signal}] shutting down`);
  server.close(() => {
    pool.end().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
