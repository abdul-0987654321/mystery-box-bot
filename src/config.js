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
    .map((s) => s.trim().replace(/[^\d]/g, ''))
    .filter(Boolean);
}

const config = {
  port: int('PORT', 3000),
  publicUrl: str('PUBLIC_URL', '').replace(/\/+$/, ''),

  databaseUrl: str('DATABASE_URL', ''),

  meta: {
    apiBase: 'https://graph.facebook.com',
    apiVersion: str('META_API_VERSION', 'v26.0'),
    accessToken: str('META_ACCESS_TOKEN', ''),
    phoneNumberId: str('META_PHONE_NUMBER_ID', ''),
    wabaId: str('META_WABA_ID', ''),
    // Used to check the X-Hub-Signature-256 header on every webhook,
    // so only Meta can post messages to this server.
    appSecret: str('META_APP_SECRET', ''),
    // A string of your own choosing. Meta sends it back during the
    // one-off GET handshake when the webhook is first saved.
    verifyToken: str('META_VERIFY_TOKEN', ''),
  },

  openai: {
    apiKey: str('OPENAI_API_KEY', ''),
    model: str('OPENAI_MODEL', 'gpt-4o-mini'),
    transcribeModel: str('OPENAI_TRANSCRIBE_MODEL', 'whisper-1'),
    // Used to answer a customer's voice note with a voice note.
    ttsModel: str('OPENAI_TTS_MODEL', 'tts-1'),
    ttsVoice: str('OPENAI_TTS_VOICE', 'alloy'),
  },

  alerts: {
    numbers: list('ALERT_NUMBERS'),
    templateName: str('ALERT_TEMPLATE_NAME', 'new_payment_alert'),
    templateLanguage: str('ALERT_TEMPLATE_LANGUAGE', 'en'),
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
 * The dashboard only needs a database, so boxes and payment details can
 * be set up before the WhatsApp side is connected.
 */
config.features = {
  // Can the bot send and receive WhatsApp messages at all?
  whatsapp: Boolean(config.meta.accessToken && config.meta.phoneNumberId),
  // Can it check that a webhook really came from Meta?
  signature: Boolean(config.meta.appSecret),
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
  ['META_VERIFY_TOKEN', config.meta.verifyToken],
  ['DASHBOARD_PASSWORD', config.dashboard.password],
  ['SESSION_SECRET', config.dashboard.sessionSecret],
];

/**
 * @param {object}   [options]
 * @param {string[]} [options.only]  check just these keys. The migration
 *   uses this so the tables can be created with nothing but DATABASE_URL.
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
  console.log(`   database        ${tick(true)}`);
  console.log(`   whatsapp        ${tick(config.features.whatsapp)}`);
  console.log(`   signature check ${tick(config.features.signature)}`);
  console.log(`   ai              ${tick(config.features.openai)}`);
  console.log(`   alerts          ${tick(config.features.alerts)}`);

  if (!config.features.whatsapp) {
    const which = [
      !config.meta.accessToken && 'META_ACCESS_TOKEN',
      !config.meta.phoneNumberId && 'META_PHONE_NUMBER_ID',
    ].filter(Boolean).join(' and ');
    console.warn(
      `\n  [warn] WhatsApp is OFF - ${which} not set.\n` +
      '         The dashboard works, so boxes and payment details can be added now.\n' +
      '         Incoming customer messages will be refused until this is set.'
    );
  }
  if (!config.features.signature) {
    console.warn(
      '  [warn] META_APP_SECRET not set - webhook signatures are NOT being checked.\n' +
      '         Anyone who learns the webhook URL could post fake customer messages.\n' +
      '         Set it before going live.'
    );
  }
  if (!config.features.openai) {
    console.warn(
      '  [warn] OPENAI_API_KEY not set - falling back to keyword matching.\n' +
      '         Voice notes will not be understood.'
    );
  }
  if (!config.features.alerts) {
    console.warn('  [warn] ALERT_NUMBERS is empty - new payments appear on the dashboard only.');
  }
  if (!config.publicUrl) {
    console.warn('  [warn] PUBLIC_URL is empty - links in logs and alerts will be relative.');
  }
  console.log('');
}

function tick(on) {
  return on ? 'on' : 'OFF';
}

module.exports = { config, validate };
