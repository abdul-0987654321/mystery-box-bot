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
 * Which parts of the system are usable with the configuration given.
 * The dashboard only needs a database, so the owner can add his boxes
 * and payment details before the WhatsApp side is connected.
 */
config.features = {
  // Can the bot send and receive WhatsApp messages at all?
  wati: Boolean(config.wati.token && config.wati.tenantId),
  // Can it understand free text and voice notes? Without this it still
  // works, using the keyword matching in ai/understand.js.
  openai: Boolean(config.openai.apiKey),
  // Can it alert the owner about a new payment?
  alerts: Boolean(config.alerts.numbers.length),
};

/**
 * Things the app cannot run without at all. These are all values the
 * owner sets himself, so none of them depend on waiting for a client.
 */
const required = [
  ['DATABASE_URL', config.databaseUrl],
  ['WATI_WEBHOOK_TOKEN', config.wati.webhookToken],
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

  if (only) return; // partial check: the report below is not relevant yet

  // Say plainly what is and is not switched on, so a half-configured
  // deploy is obvious in the logs rather than failing quietly later.
  console.log('\n  Configuration');
  console.log(`   database   ${tick(true)}`);
  console.log(`   whatsapp   ${tick(config.features.wati)}`);
  console.log(`   ai         ${tick(config.features.openai)}`);
  console.log(`   alerts     ${tick(config.features.alerts)}`);

  if (!config.features.wati) {
    const which = [
      !config.wati.token && 'WATI_API_TOKEN',
      !config.wati.tenantId && 'WATI_TENANT_ID',
    ].filter(Boolean).join(' and ');
    console.warn(
      `\n  [warn] WhatsApp is OFF - ${which} not set.\n` +
      '         The dashboard works, so you can add boxes and payment details now.\n' +
      '         Incoming customer messages will be refused until this is set.'
    );
  }
  if (!config.features.openai) {
    console.warn(
      '  [warn] OPENAI_API_KEY not set - falling back to keyword matching.\n' +
      '         Customers must type "list" or a menu number; voice notes will not be understood.'
    );
  }
  if (!config.features.alerts) {
    console.warn('  [warn] ALERT_NUMBERS is empty - new payments appear on the dashboard only.');
  }
  if (!config.publicUrl) {
    console.warn('  [warn] PUBLIC_URL is empty - approve links in alerts will be relative.');
  }
  console.log('');
}

function tick(on) {
  return on ? 'on' : 'OFF';
}

module.exports = { config, validate };
