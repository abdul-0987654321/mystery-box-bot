'use strict';

/**
 * The conversation itself.
 *
 *   customer says hi            -> voice note + location menu
 *   customer picks a location   -> box reserved, payment details + reference code
 *   customer sends screenshot    -> owner alerted, customer told to wait
 *   owner approves (dashboard)  -> exact maps pin sent, box marked sold
 *
 * Nothing here talks to Wati or the database directly - it goes through
 * wati/client.js and bot/store.js, so this file stays readable.
 */

const crypto = require('crypto');
const axios = require('axios');
const { config } = require('../config');
const store = require('./store');
const wati = require('../wati/client');
const M = require('./messages');
const { understand, transcribe } = require('../ai/understand');
const { alertNewPayment } = require('../alerts/notify');

/** Sends the greeting voice note, if one has been configured. */
async function sendGreetingAudio(waId) {
  const url = await store.getSetting('greeting_audio_url', '');
  if (!url) return false;

  try {
    const res = await axios.get(url, { responseType: 'arraybuffer', timeout: 20000 });
    // .ogg is delivered by WhatsApp as a real voice note rather than a file.
    const filename = url.toLowerCase().includes('.mp3') ? 'greeting.mp3' : 'greeting.ogg';
    const sent = await wati.sendFile(waId, Buffer.from(res.data), filename);
    return sent.ok;
  } catch (err) {
    console.error('[flow] greeting audio failed:', err.message);
    return false;
  }
}

/** Shows the list of boxes still for sale. */
async function showLocations(waId) {
  const locations = await store.availableLocations(10);

  if (!locations.length) {
    await wati.sendText(waId, M.noBoxes());
    return { state: 'browsing', locations };
  }

  // Try the interactive list first - it is far easier to tap than typing.
  const rows = locations.map((l, i) => ({
    title: `${i + 1}. ${l.name}`.slice(0, 24),
    description: `${l.area ? l.area + ' - ' : ''}${M.money(l.price)}`.slice(0, 72),
  }));

  const list = await wati.sendList(waId, {
    header: 'Available boxes',
    body: M.menuBody(locations.length),
    buttonText: 'See boxes',
    rows,
  });

  // Interactive lists need an approved setup on some Wati plans, so fall
  // back to a numbered text menu rather than leaving the customer stuck.
  if (!list.ok) {
    await wati.sendText(waId, M.menuFallback(locations));
  }

  return { state: 'browsing', locations };
}

/** Reserves a box and sends the payment details. */
async function pickLocation(waId, senderName, locationId) {
  const existing = await store.liveOrderFor(waId);
  if (existing) {
    await wati.sendText(
      waId,
      M.alreadyHaveOrder(
        { name: existing.location_name },
        existing.reference_code,
        config.reservationMinutes
      )
    );
    return 'awaiting_payment';
  }

  const result = await store.reserveLocation(locationId, waId, senderName);

  if (!result.ok) {
    if (result.reason === 'taken') {
      await wati.sendText(waId, M.alreadyReserved(result.location));
    } else {
      await wati.sendText(waId, M.genericFallback());
    }
    await showLocations(waId);
    return 'browsing';
  }

  const paymentDetails = await store.getSetting(
    'payment_details',
    'Payment details are not set up yet. Please contact us.'
  );

  await wati.sendText(
    waId,
    M.reserved(
      result.location,
      result.order.reference_code,
      paymentDetails,
      config.reservationMinutes
    )
  );

  return 'awaiting_payment';
}

/** Handles an incoming image: the payment screenshot. */
async function handleScreenshot(waId, payload) {
  const order = await store.liveOrderFor(waId);

  if (!order) {
    await wati.sendText(waId, M.screenshotNoOrder());
    return 'browsing';
  }

  if (order.status === 'awaiting_approval') {
    await wati.sendText(waId, M.screenshotReceived());
    return 'awaiting_approval';
  }

  // Hash the image so the same receipt can never claim two boxes.
  let hash = null;
  let mediaUrl = payload.mediaUrl || null;

  const media = await wati.downloadMedia({
    url: payload.mediaUrl,
    messageId: payload.whatsappMessageId,
  });

  if (media.ok) {
    hash = crypto.createHash('sha256').update(media.buffer).digest('hex');
  } else {
    console.warn(`[flow] could not download screenshot for order #${order.id} - saving without hash`);
  }

  const attached = await store.attachScreenshot(order.id, { url: mediaUrl, hash });

  if (!attached.ok && attached.reason === 'duplicate') {
    await wati.sendText(waId, M.duplicateScreenshot());
    return 'awaiting_payment';
  }

  await wati.sendText(waId, M.screenshotReceived());
  await alertNewPayment({ order: attached.order, locationName: order.location_name });

  return 'awaiting_approval';
}

/**
 * Called by the dashboard after the owner taps Approve.
 * This is the only place the exact location is ever revealed.
 */
async function deliverApproved(orderId) {
  const result = await store.approveOrder(orderId);
  if (!result.ok) return result;

  await wati.sendText(result.order.customer_wa, M.approved(result.location));
  await store.saveConversation(result.order.customer_wa, 'done', {}, 'order approved');
  await store.logMessage({
    waId: result.order.customer_wa,
    direction: 'out',
    type: 'approval',
    body: `location sent for order #${orderId}`,
  });

  return result;
}

/** Called by the dashboard after the owner taps Reject. */
async function deliverRejected(orderId, reason) {
  const result = await store.rejectOrder(orderId, reason);
  if (!result.ok) return result;

  await wati.sendText(result.order.customer_wa, M.rejected(reason));
  await store.saveConversation(result.order.customer_wa, 'browsing', {}, 'order rejected');

  return result;
}

/**
 * Main entry point. `payload` is the normalised webhook message:
 *   { waId, senderName, type, text, mediaUrl, whatsappMessageId, listReplyTitle }
 */
async function handleMessage(payload) {
  const { waId, senderName } = payload;

  // ---- images: always treated as a payment screenshot
  if (payload.type === 'image' || payload.type === 'document') {
    const state = await handleScreenshot(waId, payload);
    await store.saveConversation(waId, state, {}, '[screenshot]');
    return;
  }

  // ---- voice notes: transcribe, then treat as text
  let text = payload.text || '';

  if (payload.type === 'audio' || payload.type === 'voice') {
    const media = await wati.downloadMedia({
      url: payload.mediaUrl,
      messageId: payload.whatsappMessageId,
    });
    if (media.ok) {
      const t = await transcribe(media.buffer);
      text = t.text;
      console.log(`[flow] transcribed voice from ${waId}: "${text}"`);
    }
    if (!text) {
      await wati.sendText(waId, M.genericFallback());
      await store.saveConversation(waId, 'browsing', {}, '[unreadable voice note]');
      return;
    }
  }

  // ---- a tapped list row comes back as its title, e.g. "2. Saddar Bazaar"
  if (payload.listReplyTitle) {
    text = payload.listReplyTitle;
  }

  const locations = await store.availableLocations(10);
  const { intent, locationId, reply } = await understand(text, locations);

  console.log(`[flow] ${waId} "${text}" -> intent=${intent} locationId=${locationId ?? '-'}`);

  let state = 'browsing';

  switch (intent) {
    case 'greeting': {
      const businessName = await store.getSetting('business_name', 'Mystery Box');
      const audioSent = await sendGreetingAudio(waId);
      // If there is no voice note yet, send the text welcome so the
      // customer is never met with silence.
      if (!audioSent) {
        await wati.sendText(waId, M.greeting(businessName));
      }
      const shown = await showLocations(waId);
      state = shown.state;
      break;
    }

    case 'show_locations': {
      const shown = await showLocations(waId);
      state = shown.state;
      break;
    }

    case 'pick_location': {
      state = await pickLocation(waId, senderName, locationId);
      break;
    }

    case 'payment_info': {
      const order = await store.liveOrderFor(waId);
      if (order) {
        const paymentDetails = await store.getSetting('payment_details', '');
        await wati.sendText(
          waId,
          M.reserved(
            { name: order.location_name, price: order.amount },
            order.reference_code,
            paymentDetails,
            config.reservationMinutes
          )
        );
        state = 'awaiting_payment';
      } else {
        await wati.sendText(waId, M.paymentInfoNoOrder());
      }
      break;
    }

    case 'help': {
      const businessName = await store.getSetting('business_name', 'Mystery Box');
      await wati.sendText(waId, reply || M.help(businessName));
      break;
    }

    default: {
      await wati.sendText(waId, reply || M.genericFallback());
      break;
    }
  }

  await store.saveConversation(waId, state, {}, text);
}

module.exports = {
  handleMessage,
  deliverApproved,
  deliverRejected,
  showLocations,
};
