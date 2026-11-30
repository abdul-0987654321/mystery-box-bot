'use strict';

/**
 * The conversation itself.
 *
 *   customer says hi            -> voice note + location menu
 *   customer picks a location   -> box reserved, payment details + reference code
 *   customer sends screenshot   -> owner alerted, customer told to wait
 *   owner approves (dashboard)  -> exact maps pin sent, box marked sold
 *
 * Nothing here talks to Meta or the database directly - it goes through
 * meta/client.js and bot/store.js, so this file stays readable.
 */

const crypto = require('crypto');
const axios = require('axios');
const { config } = require('../config');
const store = require('./store');
const wa = require('../meta/client');
const M = require('./messages');
const { understand, transcribe, speak } = require('../ai/understand');
const { alertNewPayment } = require('../alerts/notify');

// Prefix used on interactive list row ids, e.g. "loc_42".
const ROW_PREFIX = 'loc_';

/**
 * Sends the greeting voice note, if one has been configured.
 *
 * Meta needs the file uploaded first, then sent by its media id. The
 * id is cached so the same audio is not re-uploaded for every customer.
 */
let audioCache = { url: null, mediaId: null, uploadedAt: 0 };
const AUDIO_CACHE_MS = 12 * 60 * 60 * 1000; // media ids last far longer, this is just to be safe

async function sendGreetingAudio(waId) {
  const url = await store.getSetting('greeting_audio_url', '');
  if (!url) return false;

  const fresh =
    audioCache.mediaId &&
    audioCache.url === url &&
    Date.now() - audioCache.uploadedAt < AUDIO_CACHE_MS;

  if (!fresh) {
    try {
      const res = await axios.get(url, { responseType: 'arraybuffer', timeout: 20000 });
      const isMp3 = url.toLowerCase().includes('.mp3');
      // An ogg/opus file arrives as a real voice note; mp3 arrives as an
      // audio attachment. Both play, the voice note just looks better.
      const upload = await wa.uploadMedia(
        Buffer.from(res.data),
        isMp3 ? 'greeting.mp3' : 'greeting.ogg',
        isMp3 ? 'audio/mpeg' : 'audio/ogg'
      );
      if (!upload.ok) return false;
      audioCache = { url, mediaId: upload.id, uploadedAt: Date.now() };
    } catch (err) {
      console.error('[flow] greeting audio fetch failed:', err.message);
      return false;
    }
  }

  const sent = await wa.sendAudioById(waId, audioCache.mediaId, 'Greeting voice note');
  if (!sent.ok) {
    // A stale media id is the usual cause - drop it so the next
    // customer triggers a fresh upload.
    audioCache = { url: null, mediaId: null, uploadedAt: 0 };
  }
  return sent.ok;
}

/**
 * Replies by voice when the customer wrote by voice, otherwise by text.
 *
 * Only conversational replies are ever spoken. Anything carrying a price,
 * a reference code, payment details or a map link always goes as text,
 * because a customer cannot copy a number out of an audio clip.
 *
 * If speech or the upload fails we send the text instead - never silence.
 */
async function say(waId, text, asVoice) {
  if (asVoice) {
    const spoken = await speak(text);
    if (spoken.ok) {
      const upload = await wa.uploadMedia(spoken.buffer, 'reply.ogg', 'audio/ogg');
      if (upload.ok) {
        const sent = await wa.sendAudioById(waId, upload.id, text);
        if (sent.ok) return sent;
      }
    }
    console.warn(`[flow] voice reply to ${waId} failed, sending text instead`);
  }
  return wa.sendText(waId, text);
}

/** Shows the list of boxes still for sale. */
async function showLocations(waId) {
  const locations = await store.availableLocations(10);

  if (!locations.length) {
    await wa.sendText(waId, M.noBoxes());
    return { state: 'browsing', locations };
  }

  const rows = locations.map((l, i) => ({
    id: `${ROW_PREFIX}${l.id}`,
    title: `${i + 1}. ${l.name}`,
    description: `${l.area ? l.area + ' - ' : ''}${M.money(l.price)}`,
  }));

  const list = await wa.sendList(waId, {
    header: 'Available boxes',
    body: M.menuBody(locations.length),
    buttonText: 'See boxes',
    rows,
  });

  // If the interactive message is rejected for any reason, fall back to
  // a numbered text menu rather than leaving the customer with nothing.
  if (!list.ok) {
    await wa.sendText(waId, M.menuFallback(locations));
  }

  return { state: 'browsing', locations };
}

/** Reserves a box and sends the payment details. */
async function pickLocation(waId, senderName, locationId) {
  const existing = await store.liveOrderFor(waId);
  if (existing) {
    await wa.sendText(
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
      await wa.sendText(waId, M.alreadyReserved(result.location));
    } else {
      await wa.sendText(waId, M.genericFallback());
    }
    await showLocations(waId);
    return 'browsing';
  }

  const paymentDetails = await store.getSetting(
    'payment_details',
    'Payment details are not set up yet. Please contact us.'
  );

  await wa.sendText(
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
    await wa.sendText(waId, M.screenshotNoOrder());
    return 'browsing';
  }

  if (order.status === 'awaiting_approval') {
    await wa.sendText(waId, M.screenshotReceived());
    return 'awaiting_approval';
  }

  // Hash the image so the same receipt can never claim two boxes.
  let hash = null;
  const media = await wa.downloadMedia(payload.mediaId);

  if (media.ok) {
    // Meta gives us its own sha256, but we hash the bytes ourselves so
    // the value does not depend on Meta's hashing staying the same.
    hash = crypto.createHash('sha256').update(media.buffer).digest('hex');
  } else {
    console.warn(`[flow] could not download screenshot for order #${order.id} - saving without hash`);
  }

  const attached = await store.attachScreenshot(order.id, {
    url: payload.mediaId, // the media id; the dashboard fetches it through our server
    hash,
  });

  if (!attached.ok && attached.reason === 'duplicate') {
    await wa.sendText(waId, M.duplicateScreenshot());
    return 'awaiting_payment';
  }

  await wa.sendText(waId, M.screenshotReceived());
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

  await wa.sendText(result.order.customer_wa, M.approved(result.location));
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

  await wa.sendText(result.order.customer_wa, M.rejected(reason));
  await store.saveConversation(result.order.customer_wa, 'browsing', {}, 'order rejected');

  return result;
}

/**
 * Main entry point. `payload` is the normalised webhook message:
 *   { waId, senderName, type, text, mediaId, messageId, listReplyId, listReplyTitle }
 */
async function handleMessage(payload) {
  const { waId, senderName } = payload;

  // ---- a tapped menu row carries the exact location id, so there is
  //      nothing to guess and no need to involve the AI at all.
  if (payload.listReplyId && payload.listReplyId.startsWith(ROW_PREFIX)) {
    const locationId = parseInt(payload.listReplyId.slice(ROW_PREFIX.length), 10);
    if (Number.isFinite(locationId)) {
      const state = await pickLocation(waId, senderName, locationId);
      await store.saveConversation(waId, state, {}, payload.listReplyTitle || '[menu tap]');
      return;
    }
  }

  // ---- images and documents are always treated as a payment screenshot
  if (payload.type === 'image' || payload.type === 'document') {
    const state = await handleScreenshot(waId, payload);
    await store.saveConversation(waId, state, {}, '[screenshot]');
    return;
  }

  // ---- voice notes: transcribe, then treat as text
  let text = payload.text || payload.listReplyTitle || '';

  // Someone who speaks to us gets spoken replies back.
  const byVoice = payload.type === 'audio' || payload.type === 'voice';

  if (byVoice) {
    const media = await wa.downloadMedia(payload.mediaId);
    if (media.ok) {
      const t = await transcribe(media.buffer);
      text = t.text;
      console.log(`[flow] transcribed voice from ${waId}: "${text}"`);
      // Put the words on the log row so the Inbox reads like a real chat.
      await store.attachTranscript(waId, payload.messageId, text);
    }
    if (!text) {
      await say(waId, M.genericFallback(), true);
      await store.saveConversation(waId, 'browsing', {}, '[unreadable voice note]');
      return;
    }
  }

  const locations = await store.availableLocations(10);
  const { intent, locationId, reply } = await understand(text, locations);

  console.log(`[flow] ${waId} "${text}" -> intent=${intent} locationId=${locationId ?? '-'}`);

  let state = 'browsing';

  switch (intent) {
    case 'greeting': {
      const businessName = await store.getSetting('business_name', 'Mystery Box');
      const audioSent = await sendGreetingAudio(waId);
      // If there is no voice note yet, send the welcome instead - spoken
      // if they spoke to us, written otherwise. Never silence.
      if (!audioSent) {
        await say(waId, M.greeting(businessName), byVoice);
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
        await wa.sendText(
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
        await wa.sendText(waId, M.paymentInfoNoOrder());
      }
      break;
    }

    case 'help': {
      const businessName = await store.getSetting('business_name', 'Mystery Box');
      await say(waId, reply || M.help(businessName), byVoice);
      break;
    }

    default: {
      await say(waId, reply || M.genericFallback(), byVoice);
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
