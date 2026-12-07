'use strict';

/**
 * Releases boxes whose reservation ran out without payment, and tells
 * the customer the box is free again.
 *
 * Runs on a timer inside the web process - no separate cron service,
 * which keeps this working on Render's free plan.
 */

const store = require('../bot/store');
const wa = require('../meta/client');
const M = require('../bot/messages');
const T = require('../bot/text');
const { isExpired } = require('../expiry');

const EVERY_MS = 60 * 1000;

async function runOnce() {
  if (isExpired()) return;
  try {
    const expired = await store.expireStaleReservations();
    if (!expired.length) return;

    console.log(`[expire] released ${expired.length} reservation(s)`);

    for (const { order, location } of expired) {
      if (!location) continue;
      const language = await store.conversationLanguage(order.customer_wa);
      const text = await T.inLanguage(await T.expired(location), language);
      await wa.sendText(order.customer_wa, text);
      await store.saveConversation(order.customer_wa, 'browsing', {}, 'reservation expired');
    }
  } catch (err) {
    console.error('[expire] failed:', err.message);
  }
}

function start() {
  // A first pass on boot catches anything that expired while the
  // service was asleep or restarting.
  runOnce();
  const timer = setInterval(runOnce, EVERY_MS);
  timer.unref();
  console.log(`[expire] watching reservations every ${EVERY_MS / 1000}s`);
  return timer;
}

module.exports = { start, runOnce };
