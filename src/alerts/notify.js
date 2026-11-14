'use strict';

/**
 * Alerts the owner when a payment screenshot arrives.
 *
 * This has to be a TEMPLATE message, not plain text: the owner's number
 * has not messaged the bot, so WhatsApp's 24 hour rule blocks free text
 * to it. The template must already be approved in Wati under the name
 * in ALERT_TEMPLATE_NAME, with three variables in this order:
 *
 *   {{1}} customer number
 *   {{2}} box / location name
 *   {{3}} amount
 */

const { config } = require('../config');
const wati = require('../wati/client');

async function alertNewPayment({ order, locationName }) {
  if (!config.alerts.numbers.length) {
    console.warn('[alert] no ALERT_NUMBERS set, skipping owner alert');
    return;
  }

  const params = [
    order.customer_wa,
    locationName,
    `${config.currency} ${Number(order.amount).toLocaleString('en-US')}`,
  ];

  for (const number of config.alerts.numbers) {
    const res = await wati.sendTemplate(number, config.alerts.templateName, params);
    if (!res.ok) {
      console.error(`[alert] could not alert ${number}: ${res.error}`);
    }
  }

  // Printed so the owner can still find the order from the Render logs
  // if the template is not approved yet.
  const link = config.publicUrl ? `${config.publicUrl}/dashboard` : '/dashboard';
  console.log(
    `[alert] order #${order.id} awaiting approval - ${params.join(' | ')} - approve at ${link}`
  );
}

module.exports = { alertNewPayment };
