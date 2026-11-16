'use strict';

require('dotenv').config();

function str(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return v;
}

function int(name, fallback) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) ? v : fallback;
}

function list(name) {
  return str(name, '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const config = {
  port: int('PORT', 3000),
  publicUrl: str('PUBLIC_URL', '').replace(/\/+$/, ''),

  databaseUrl: str('DATABASE_URL', ''),

  wati: {
    host: str('WATI_API_HOST', 'https://live-mt-server.wati.io').replace(/\/+$/, ''),
    token: str('WATI_API_TOKEN', ''),
    tenantId: str('WATI_TENANT_ID', ''),
    webhookToken: str('WATI_WEBHOOK_TOKEN', ''),
  },

  openai: {
    apiKey: str('OPENAI_API_KEY', ''),
    model: str('OPENAI_MODEL', 'gpt-4o-mini'),
    transcribeModel: str('OPENAI_TRANSCRIBE_MODEL', 'whisper-1'),
  },

  alerts: {
    numbers: list('ALERT_NUMBERS'),
    templateName: str('ALERT_TEMPLATE_NAME', 'new_payment_alert'),
  },

  dashboard: {
    password: str('DASHBOARD_PASSWORD', ''),
    sessionSecret: str('SESSION_SECRET', ''),
  },

  reservationMinutes: int('RESERVATION_MINUTES', 15),
  currency: str('CURRENCY', 'PKR'),
};

/**
 * Things the app cannot run without at all.
 * Anything missing here stops the boot, so a half-configured
 * deploy fails loudly instead of silently ignoring customers.
 */
const required = [
  ['DATABASE_URL', config.databaseUrl],
  ['WATI_API_TOKEN', config.wati.token],
  ['WATI_WEBHOOK_TOKEN', config.wati.webhookToken],
  ['OPENAI_API_KEY', config.openai.apiKey],
  ['DASHBOARD_PASSWORD', config.dashboard.password],
  ['SESSION_SECRET', config.dashboard.sessionSecret],
];

/**
 * @param {object}   [options]
 * @param {string[]} [options.only]  check just these keys. The migration
 *   uses this so the tables can be created with nothing but DATABASE_URL -
 *   waiting on a Wati token should not block setting up the database.
 */
function validate({ only } = {}) {
  const checks = only ? required.filter(([name]) => only.includes(name)) : required;

  const missing = checks.filter(([, value]) => !value).map(([name]) => name);
  if (missing.length) {
    console.error('\nMissing required environment variables:');
    missing.forEach((name) => console.error('  - ' + name));
    console.error('\nCopy .env.example to .env and fill these in.\n');
    process.exit(1);
  }

  if (only) return; // partial check: the warnings below are not relevant yet

  // Warnings only: the bot still runs, but one feature will not work.
  if (!config.alerts.numbers.length) {
    console.warn('[warn] ALERT_NUMBERS is empty - nobody will be alerted about new payments.');
  }
  if (!config.wati.tenantId) {
    console.warn('[warn] WATI_TENANT_ID is empty - the legacy v1 send endpoints will fail.');
  }
  if (!config.publicUrl) {
    console.warn('[warn] PUBLIC_URL is empty - approve links in alerts will be relative.');
  }
}

module.exports = { config, validate };
