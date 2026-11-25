'use strict';

/**
 * Alerts the owner when a payment screenshot arrives.
 *
 * This has to be a TEMPLATE message, not plain text: the owner's number
 * has not messaged the bot, so WhatsApp's 24 hour rule blocks free text
 * to it. The template must already be approved in the Meta dashboard
 * under the name in ALERT_TEMPLATE_NAME, with three body variables:
 *
 *   {{1}} customer number
 *   {{2}} box / location name
 *   {{3}} amount
 */

const { config } = require('../config');
const wa = require('../meta/client');

async function alertNewPayment({ order, locationName }) {
  const link = config.publicUrl ? `${config.publicUrl}/dashboard` : '/dashboard';

  // Always log it. If the template is not approved yet, this line in the
  // Render logs is still enough to find the order and approve it.
  console.log(
    `[alert] order #${order.id} awaiting approval - ` +
    `${order.customer_wa} | ${locationName} | ${config.currency} ${order.amount} - ${link}`
  );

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
    const res = await wa.sendTemplate(
      number,
      config.alerts.templateName,
      config.alerts.templateLanguage,
      params
    );
    if (!res.ok) {
      console.error(
        `[alert] could not alert ${number}: ${res.error}\n` +
        `        Check the template "${config.alerts.templateName}" is approved ` +
        'and has exactly three body variables.'
      );
    }
  }
}

module.exports = { alertNewPayment };
