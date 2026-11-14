'use strict';

/**
 * Every line the customer sees. English only, per the client's choice.
 * Edit the wording here and nowhere else.
 */

const { config } = require('../config');

function money(amount) {
  return `${config.currency} ${Number(amount).toLocaleString('en-US')}`;
}

module.exports = {
  money,

  greeting: (businessName) =>
    `Welcome to ${businessName}! 🎁\n\n` +
    `Mystery boxes are hidden at different spots around the city. ` +
    `Pick a spot, pay, and we send you the exact location.`,

  noBoxes: () =>
    `All boxes are sold out right now. 😔\n\n` +
    `New ones are placed regularly - message us again later and we will show you what is available.`,

  menuBody: (count) =>
    `We have ${count} ${count === 1 ? 'box' : 'boxes'} available right now.\n` +
    `Reply with the number of the one you want.`,

  menuFallback: (locations) =>
    `Available boxes:\n\n` +
    locations.map((l, i) => `${i + 1}. ${l.name}${l.area ? ` (${l.area})` : ''} - ${money(l.price)}`).join('\n') +
    `\n\nReply with the number of the one you want.`,

  reserved: (location, reference, paymentDetails, minutes) =>
    `Great choice: *${location.name}*\n` +
    `Amount: *${money(location.price)}*\n\n` +
    `This box is now reserved for you for ${minutes} minutes.\n\n` +
    `*Payment details*\n${paymentDetails}\n\n` +
    `*Your reference code: ${reference}*\n` +
    `Please write this code in the payment notes.\n\n` +
    `After paying, send the payment screenshot here in this chat.`,

  alreadyReserved: (location) =>
    `Sorry, *${location.name}* was just taken by someone else. ` +
    `Reply with "list" to see what is still available.`,

  alreadyHaveOrder: (location, reference, minutes) =>
    `You already have *${location.name}* reserved (reference ${reference}).\n\n` +
    `Please send the payment screenshot here. ` +
    `The reservation holds for ${minutes} minutes from when you picked it.`,

  screenshotReceived: () =>
    `Thank you - payment screenshot received. ✅\n\n` +
    `We are checking it now. As soon as it is confirmed you will get the exact location here. ` +
    `This usually takes a few minutes.`,

  screenshotNoOrder: () =>
    `Thanks, but we do not have an open order for you right now.\n\n` +
    `Reply with "list" to see the available boxes and pick one first.`,

  duplicateScreenshot: () =>
    `This payment screenshot has already been used for another order. ` +
    `Please send the screenshot of your own payment, or contact us if you think this is a mistake.`,

  approved: (location) =>
    `Payment confirmed! 🎉\n\n` +
    `Your box is at: *${location.name}*${location.area ? `\n${location.area}` : ''}\n\n` +
    `Exact location: ${location.maps_url}\n\n` +
    `Go and collect it. Good luck! 🎁`,

  rejected: (reason) =>
    `We could not confirm your payment.` +
    (reason ? `\n\nReason: ${reason}` : '') +
    `\n\nThe box has been released. If you did pay, please reply here and we will check again.`,

  expired: (location) =>
    `Your ${minutesWord()} reservation for *${location.name}* has expired and the box is available again.\n\n` +
    `Reply with "list" if you would still like to buy one.`,

  paymentInfoNoOrder: () =>
    `Pick a box first and we will send you the payment details with your own reference code.\n\n` +
    `Reply with "list" to see what is available.`,

  help: (businessName) =>
    `Here is how ${businessName} works:\n\n` +
    `1. We show you the spots where boxes are hidden\n` +
    `2. You pick one and we send payment details\n` +
    `3. You pay and send the screenshot here\n` +
    `4. We confirm it and send you the exact location\n\n` +
    `Reply with "list" to start.`,

  genericFallback: () =>
    `Reply with "list" to see the available boxes, or ask us anything about how this works.`,
};

function minutesWord() {
  return `${config.reservationMinutes}-minute`;
}
