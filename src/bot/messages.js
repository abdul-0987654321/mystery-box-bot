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

  priceMenuBody: (count) =>
    `Boxes are hidden around the city at ${count} different prices.\n` +
    `Pick a price and we will show you where those boxes are.`,

  priceMenuFallback: (tiers) =>
    `Choose a price:\n\n` +
    tiers
      .map((t, i) => {
        const boxes = Number(t.boxes);
        return `${i + 1}. ${money(t.price)} - ${boxes} ${boxes === 1 ? 'box' : 'boxes'}`;
      })
      .join('\n') +
    `\n\nReply with the number of the price you want.`,

  // The rough pins. These are a short walk from the real spot, so the
  // customer can judge the area without being able to skip paying.
  // Numbered from the full list, not the filtered one, so these numbers
  // always match the rows in the menu that follows.
  previewPins: (locations) =>
    `Roughly where these boxes are:\n\n` +
    locations
      .map((l, i) => (l.preview_maps_url ? `${i + 1}. ${l.name}\n${l.preview_maps_url}` : null))
      .filter(Boolean)
      .join('\n\n') +
    `\n\nThe exact spot is a short walk from the pin, and we send it to you once your payment is confirmed.`,

  menuFallback: (locations) =>
    `Available boxes:\n\n` +
    locations.map((l, i) => `${i + 1}. ${l.name}${l.area ? ` (${l.area})` : ''} - ${money(l.price)}`).join('\n') +
    `\n\nReply with the number of the one you want.`,

  // The reference code is deliberately not shown to the customer - it is
  // the owner's own handle on the order, and he reads it in the dashboard.
  // It is still available as {reference} if he ever wants it back.
  reserved: (location, reference, paymentDetails, minutes) =>
    `Great choice: *${location.name}*\n` +
    `Amount: *${money(location.price)}*\n\n` +
    `This box is now reserved for you for ${minutes} minutes.\n\n` +
    `*Payment details*\n${paymentDetails}\n\n` +
    `After paying, send the payment screenshot here in this chat.`,

  alreadyReserved: (location) =>
    `Sorry, *${location.name}* was just taken by someone else. ` +
    `Reply with "list" to see what is still available.`,

  // No reference code here either - the customer never needs it, and
  // a way out matters more, or they are stuck until the hold expires.
  alreadyHaveOrder: (location, reference, minutes) =>
    `You already have *${location.name}* reserved.\n\n` +
    `Please send the payment screenshot here. ` +
    `The reservation holds for ${minutes} minutes from when you picked it.\n\n` +
    `Want a different box instead? Reply *CANCEL* and you can choose again.`,

  // Shown once, before anything else, so the language is never guessed
  // from a two second "salam" that four languages share.
  languagePrompt: () =>
    `Welcome! 🎁\n\nWhich language would you like to continue in?`,

  languageAlso: () =>
    `Would you prefer another language? Pick one below.`,

  whichLanguage: () =>
    `Of course. Which language would you like? Just tell me the name of it.`,

  languageSet: (native) =>
    `Done. We will continue in ${native}.`,

  // For someone who has been here before. The full welcome and the
  // whole price list again would throw away where they had got to.
  welcomeBack: () =>
    `Hello again! 😊\n\nMessage *boxes* whenever you want to see what is available.`,

  // Said at the end of an order. No menu after it: a customer who has
  // their location and says thanks is finished, and answering with the
  // whole price list again reads like the bot was not listening.
  thanks: () =>
    `You are welcome! 😊 Enjoy your box.\n\n` +
    `Whenever you want another one, just message *boxes* and we will show you what is available.`,

  couldNotHear: () =>
    `Sorry, I could not hear anything in that voice note. 🎤\n\n` +
    `Please record it again, or just type your message instead.`,

  cancelled: (location) =>
    `*${location.name}* has been released. 👍\n\nHere is what is available now.`,

  nothingToCancel: () =>
    `You do not have a box reserved right now, so there is nothing to cancel.`,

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
