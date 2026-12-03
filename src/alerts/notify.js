'use strict';

/**
 * Alerts the owner when a payment screenshot arrives.
 *
 * Where the alert goes: the numbers typed into the dashboard, so the
 * owner can change them himself without touching the server settings.
 * ALERT_NUMBERS stays as a fallback for anyone who set it that way.
 *
 * Note it cannot be the business's own WhatsApp number - WhatsApp will
 * not deliver a message a number sends to itself. It has to be the
 * owner's personal number, or any other phone he watches.
 *
 * How it is sent: a template first, because the owner has usually not
 * messaged the bot and WhatsApp's 24 hour rule blocks plain text to a
 * silent number. The template must be approved in Meta under the name
 * in ALERT_TEMPLATE_NAME, with three body variables:
 *
 *   {{1}} customer number
 *   {{2}} box / location name
 *   {{3}} amount
 *
 * If the template is missing or not approved yet, plain text is tried
 * anyway. That works whenever the owner happens to have messaged the
 * bot in the last 24 hours, which covers him while he is testing.
 */

const { config } = require('../config');
const wa = require('../meta/client');
const store = require('../bot/store');

/** Dashboard setting first, server setting second. */
async function alertTargets() {
  const typed = await store.getSetting('alert_numbers', '');
  const list = typed
    .split(/[,\n]/)
    .map((s) => s.replace(/[^\d]/g, ''))
    .filter(Boolean);
  return list.length ? list : config.alerts.numbers;
}

async function alertNewPayment({ order, locationName }) {
  const link = config.publicUrl ? `${config.publicUrl}/dashboard` : '/dashboard';
  const amount = `${config.currency} ${Number(order.amount).toLocaleString('en-US')}`;

  // Always log it. If no alert can be delivered, this line is still
  // enough to find the order and approve it.
  console.log(
    `[alert] order #${order.id} awaiting approval - ` +
    `${order.customer_wa} | ${locationName} | ${amount} - ${link}`
  );

  const numbers = await alertTargets();

  if (!numbers.length) {
    console.warn(
      '[alert] no alert number set - add one under Settings in the dashboard'
    );
    return;
  }

  const params = [order.customer_wa, locationName, amount];
  const plain =
    `New payment received.\n\n` +
    `Customer: ${order.customer_wa}\n` +
    `Box: ${locationName}\n` +
    `Amount: ${amount}\n\n` +
    `Open the dashboard to approve or reject it.\n${link}`;

  for (const number of numbers) {
    const sent = await wa.sendTemplate(
      number,
      config.alerts.templateName,
      config.alerts.templateLanguage,
      params
    );
    if (sent.ok) continue;

    // The template was refused. Plain text still gets through if the
    // owner messaged the bot recently, so it is worth one attempt.
    const fallback = await wa.sendText(number, plain);
    if (fallback.ok) {
      console.warn(
        `[alert] template "${config.alerts.templateName}" was refused (${sent.error}), ` +
        `sent ${number} plain text instead`
      );
      continue;
    }

    console.error(
      `[alert] could not alert ${number}.\n` +
      `        template: ${sent.error}\n` +
      `        plain text: ${fallback.error}\n` +
      '        Usual causes: the template is not approved yet, the app is still in\n' +
      '        Development mode, or this is the business\'s own number, which\n' +
      '        WhatsApp will not let a number message itself.'
    );
  }
}

module.exports = { alertNewPayment };
