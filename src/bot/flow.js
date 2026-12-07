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
const T = require('./text');
const { understand, transcribe, speak, settleSpokenLanguage } = require('../ai/understand');
const { alertNewPayment } = require('../alerts/notify');

// Prefixes used on interactive list row ids, e.g. "loc_42", "tier_500".
const ROW_PREFIX = 'loc_';
const TIER_PREFIX = 'tier_';
const LANG_PREFIX = 'lang_';

/**
 * Asks the customer which language to use, before anything else.
 *
 * Guessing from a greeting does not work: "assalam o alaikum" is shared
 * by Urdu, Arabic, Hindi and Bengali, and two seconds of audio is not
 * enough to tell them apart. Asking once removes the guess entirely.
 *
 * Returns false when the owner has not set up a language list, in which
 * case the bot carries on detecting as before.
 */
async function askLanguage(waId, language, prompt) {
  const offered = await T.offeredLanguages();
  if (offered.length < 2) return false;

  // On first contact there is no language to use, so this is English.
  // When someone already in Urdu asks to change, it is in Urdu.
  const body = await T.inLanguage(prompt || (await T.languagePrompt()), language);

  // Three or fewer fit as reply buttons, which sit right under the
  // message. A list would hide them behind a Choose button, which is
  // one tap too many for something every customer has to do.
  const sent =
    offered.length <= 3
      ? await wa.sendButtons(waId, {
          body,
          buttons: offered.map((name) => ({
            id: `${LANG_PREFIX}${name}`,
            title: T.nativeName(name),
          })),
        })
      : await wa.sendList(waId, {
          header: await T.inLanguage(await T.label('msg_btn_language_header', 'Language'), language),
          body,
          buttonText: await T.inLanguage(await T.label('msg_btn_language', 'Choose'), language),
          rows: offered.map((name) => ({
            id: `${LANG_PREFIX}${name}`,
            title: T.nativeName(name),
          })),
        });

  if (!sent.ok) {
    await wa.sendText(
      waId,
      `${body}\n\n` + offered.map((n, i) => `${i + 1}. ${T.nativeName(n)}`).join('\n')
    );
  }
  return true;
}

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
async function say(waId, text, asVoice, language) {
  text = await T.inLanguage(text, language);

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

/**
 * Step one of the menu: the prices on offer.
 *
 * With only one price there is nothing to choose, so this falls straight
 * through to the boxes rather than making the customer tap twice.
 */
async function showPrices(waId, language) {
  const tiers = await store.availablePrices();

  if (!tiers.length) {
    await say(waId, await T.noBoxes(), false, language);
    return { state: 'browsing' };
  }

  if (tiers.length === 1) {
    return showLocations(waId, language, tiers[0].price);
  }

  // The whole line is translated, not just the one word in it. The
  // price itself stays as written - a number reads the same anywhere.
  const counts = await T.manyInLanguage(
    tiers.map((t) => {
      const boxes = Number(t.boxes);
      return `${boxes} ${boxes === 1 ? 'box' : 'boxes'} available`;
    }),
    language
  );

  const rows = tiers.map((t, i) => ({
    id: `${TIER_PREFIX}${t.price}`,
    title: M.money(t.price),
    description: counts[i],
  }));

  const list = await wa.sendList(waId, {
    header: await T.inLanguage(await T.label('msg_btn_price_header', 'Choose a price'), language),
    body: await T.inLanguage(await T.priceMenuBody(tiers.length), language),
    buttonText: await T.inLanguage(await T.label('msg_btn_price', 'See prices'), language),
    rows,
  });

  if (!list.ok) {
    await say(waId, await T.priceMenuFallback(tiers), false, language);
  }

  return { state: 'choosing_price' };
}

/**
 * Step two: the boxes at the chosen price.
 *
 * The rough pins go out first as plain text, because a link is tappable
 * there and is not inside a list row. The real pin stays back until the
 * payment is approved.
 */
async function showLocations(waId, language, price = null) {
  const locations = await store.availableLocations(10, price);

  if (!locations.length) {
    await say(waId, await T.noBoxes(), false, language);
    return { state: 'browsing', locations };
  }

  const named = await T.manyInLanguage(locations.map((l) => l.name), language);
  const shown = locations.map((l, i) => ({ ...l, name: named[i] || l.name }));

  if (shown.some((l) => l.preview_maps_url)) {
    await say(waId, await T.previewPins(shown), false, language);
  }

  // The names and landmarks are content, not labels, so they are
  // translated too - an Urdu menu with English place descriptions in
  // it is only half translated.
  const areas = await T.manyInLanguage(locations.map((l) => l.area || ''), language);

  const rows = locations.map((l, i) => {
    const name = named[i] || l.name;
    const area = areas[i] || '';
    return {
      id: `${ROW_PREFIX}${l.id}`,
      title: `${i + 1}. ${name}`,
      description: `${area ? area + ' - ' : ''}${M.money(l.price)}`,
    };
  });

  const list = await wa.sendList(waId, {
    header: await T.inLanguage(await T.label('msg_btn_box_header', 'Available boxes'), language),
    body: await T.inLanguage(await T.menuBody(locations.length), language),
    buttonText: await T.inLanguage(await T.label('msg_btn_box', 'See boxes'), language),
    rows,
  });

  // If the interactive message is rejected for any reason, fall back to
  // a numbered text menu rather than leaving the customer with nothing.
  if (!list.ok) {
    await say(waId, await T.menuFallback(locations), false, language);
  }

  return { state: 'browsing', locations };
}

/** Reserves a box and sends the payment details. */
async function pickLocation(waId, senderName, locationId, language) {
  const existing = await store.liveOrderFor(waId);
  if (existing) {
    await say(
      waId,
      await T.alreadyHaveOrder(
        { name: existing.location_name },
        existing.reference_code,
        config.reservationMinutes
      ),
      false,
      language
    );
    return 'awaiting_payment';
  }

  const result = await store.reserveLocation(locationId, waId, senderName);

  if (!result.ok) {
    if (result.reason === 'taken') {
      await say(waId, await T.alreadyReserved(result.location), false, language);
    } else {
      await say(waId, await T.genericFallback(), false, language);
    }
    await showPrices(waId, language);
    return 'browsing';
  }

  const paymentDetails = await store.getSetting(
    'payment_details',
    'Payment details are not set up yet. Please contact us.'
  );

  await say(
    waId,
    await T.reserved(
      result.location,
      result.order.reference_code,
      paymentDetails,
      config.reservationMinutes
    ),
    false,
    language
  );

  // A picture of the account details, if the owner uploaded one. Easier
  // to copy an account number from than a block of text.
  await sendSettingImage(waId, 'payment_image_url', 'Picture of the payment details');

  return 'awaiting_payment';
}

/**
 * Sends an image whose URL lives in settings, e.g. the payment details
 * picture. Silent when the setting is empty, and never fatal.
 */
async function sendSettingImage(waId, key, label) {
  const url = await store.getSetting(key, '');
  if (!url.trim()) return false;

  const sent = await wa.sendImageByUrl(waId, url.trim(), null, label);
  if (!sent.ok) console.warn(`[flow] could not send ${key} to ${waId}: ${sent.error}`);
  return sent.ok;
}

/** Handles an incoming image: the payment screenshot. */
async function handleScreenshot(waId, payload, language) {
  const order = await store.liveOrderFor(waId);

  if (!order) {
    await say(waId, await T.screenshotNoOrder(), false, language);
    return 'browsing';
  }

  if (order.status === 'awaiting_approval') {
    await say(waId, await T.screenshotReceived(), false, language);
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
    await say(waId, await T.duplicateScreenshot(), false, language);
    return 'awaiting_payment';
  }

  await say(waId, await T.screenshotReceived(), false, language);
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

  const waId = result.order.customer_wa;
  const language = await store.conversationLanguage(waId);

  await say(waId, await T.approved(result.location), false, language);

  // The photos go after the pin, so the customer knows what the spot
  // looks like when they get there. One failing does not stop the rest.
  for (const url of store.photosOf(result.location).slice(0, 5)) {
    const sent = await wa.sendImageByUrl(waId, url, null, 'Photo of the location');
    if (!sent.ok) {
      console.warn(`[flow] a photo for box #${result.location.id} failed: ${sent.error}`);
    }
  }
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

  const language = await store.conversationLanguage(result.order.customer_wa);
  await say(result.order.customer_wa, await T.rejected(reason), false, language);
  await store.saveConversation(result.order.customer_wa, 'browsing', {}, 'order rejected');

  return result;
}

/**
 * Main entry point. `payload` is the normalised webhook message:
 *   { waId, senderName, type, text, mediaId, messageId, listReplyId, listReplyTitle }
 */
async function handleMessage(payload) {
  const { waId, senderName } = payload;

  // ---- a tapped menu row carries its own id, so there is nothing to
  //      guess and no need to involve the AI at all. The language they
  //      have been speaking so far still applies.
  if (payload.listReplyId) {
    // Picking a language is the one tap that sets, rather than uses,
    // the language - so it is handled before anything reads it.
    if (payload.listReplyId.startsWith(LANG_PREFIX)) {
      const chosen = payload.listReplyId.slice(LANG_PREFIX.length);
      await store.rememberLanguage(waId, chosen);
      await say(waId, await T.languageSet(T.nativeName(chosen)), false, chosen);
      const shown = await showPrices(waId, chosen);
      await store.saveConversation(waId, shown.state, {}, `[language: ${chosen}]`);
      return;
    }

    // Using the menus counts as settling it too, so a customer who
    // taps past the question is never asked it again.
    if (!(await store.languageChosen(waId))) {
      await store.rememberLanguage(waId, (await T.defaultLanguage()) || 'English');
    }
    const known = await store.conversationLanguage(waId);

    if (payload.listReplyId.startsWith(TIER_PREFIX)) {
      const price = Number(payload.listReplyId.slice(TIER_PREFIX.length));
      if (Number.isFinite(price)) {
        const shown = await showLocations(waId, known, price);
        await store.saveConversation(waId, shown.state, {}, payload.listReplyTitle || '[price tap]');
        return;
      }
    }

    if (payload.listReplyId.startsWith(ROW_PREFIX)) {
      const locationId = parseInt(payload.listReplyId.slice(ROW_PREFIX.length), 10);
      if (Number.isFinite(locationId)) {
        const state = await pickLocation(waId, senderName, locationId, known);
        await store.saveConversation(waId, state, {}, payload.listReplyTitle || '[menu tap]');
        return;
      }
    }
  }

  // ---- images and documents are always treated as a payment screenshot
  if (payload.type === 'image' || payload.type === 'document') {
    const known = await store.conversationLanguage(waId);
    const state = await handleScreenshot(waId, payload, known);
    await store.saveConversation(waId, state, {}, '[screenshot]');
    return;
  }

  // ---- voice notes: transcribe, then treat as text
  let text = payload.text || payload.listReplyTitle || '';

  // Someone who speaks to us gets spoken replies back.
  const byVoice = payload.type === 'audio' || payload.type === 'voice';
  let heard = '';

  if (byVoice) {
    const media = await wa.downloadMedia(payload.mediaId);
    if (media.ok) {
      const t = await transcribe(media.buffer);
      text = t.text;
      heard = settleSpokenLanguage(t.language);
      console.log(`[flow] heard ${heard || 'unknown'} from ${waId}: "${text}"`);
      // Put the words on the log row so the Inbox reads like a real chat.
      await store.attachTranscript(waId, payload.messageId, text);
    }
    if (!text) {
      const known = heard || (await store.conversationLanguage(waId));
      if (heard) await store.rememberLanguage(waId, heard);
      await say(waId, await T.couldNotHear(), true, known);
      await store.saveConversation(waId, 'browsing', {}, '[could not hear the voice note]');
      return;
    }
  }

  // ---- first contact: always ask, never guess.
  //
  // Working the language out from an opening message was tried and it
  // is not reliable enough - "assalam o alaikum" alone belongs to
  // Arabic, Urdu, Pashto and Bengali, and two seconds of audio cannot
  // separate them. One tap at the start settles it for good and costs
  // the customer a second.
  //
  // A default language set by the owner skips the question entirely.
  const locations = await store.availableLocations(10);
  const detected = await understand(text, locations, heard);
  const { intent, locationId, reply } = detected;

  // One rule: answer in whatever language they just used.
  //
  // Earlier versions tried to hold a language steady once it was set,
  // so that a short clip could not flip the conversation. It did the
  // opposite - a wrong guess stuck, and a correctly heard Arabic note
  // was answered in the English left over from an older message. This
  // way a wrong guess lasts exactly one message: the next thing they
  // say puts it right by itself.
  //
  // The stored language is only used when nothing could be detected,
  // and read before anything is written so that "change my language"
  // can tell whether they actually named a different one.
  const previous = await store.conversationLanguage(waId);
  const known = await store.languageChosen(waId);

  // ---- first contact: the language, and nothing else.
  //
  // The customer picks before anything is said to them, so the
  // greeting, the prices and the boxes all arrive already in their
  // language instead of being guessed at and corrected a message
  // later. The question is written in the business's own language.
  //
  // A language is recorded before the question goes out, so it is
  // asked once and once only. A customer who ignores it and carries
  // on is served in the business language rather than being asked
  // again on every message - that loop is what trapped someone
  // mid-order with a box they could not release.
  if (!known) {
    const fallback = await T.defaultLanguage();
    await store.rememberLanguage(waId, fallback || detected.language || 'English');

    if (await askLanguage(waId, fallback || detected.language)) {
      await store.saveConversation(waId, 'choosing_language', {}, text || '[first message]');
      return;
    }
  }
  let language = detected.language || previous;

  // A customer settled in one language who suddenly appears to be
  // speaking another is worth stopping for. Switching silently trusts
  // a guess that may be wrong, and refusing to switch strands anyone
  // who really did change. So neither: show the list and let them say
  // which it is, keeping the old language until they do.
  //
  // Two things it must never do.
  //
  // It must not swallow an instruction. "cancel" is an English word,
  // so a customer in Arabic who was told to reply CANCEL got the
  // language list instead and their box was never released - they
  // could not get out of it at all. Anything the customer is asking
  // the bot to DO is carried out, whatever language it looks like.
  //
  // And one short word is not evidence. "ok", "hi", a box name - all
  // read as English and none of them mean the customer switched.
  const ACTIONS = ['cancel', 'pick_location', 'show_locations', 'payment_info'];
  const isAction = ACTIONS.includes(intent) || intent === 'change_language';
  const enoughToJudge = text.trim().length >= 12;

  const looksDifferent = known && detected.language && detected.language !== previous;
  const reallyChanged = looksDifferent && !isAction && enoughToJudge;

  // Weak evidence, so stay where we are. Answering "cancel" in English
  // just because the word is English would drag an Arabic customer
  // into English for the rest of their order.
  if (looksDifferent && !reallyChanged && intent !== 'change_language') {
    language = previous;
  }

  if (reallyChanged) {
    if (await askLanguage(waId, previous)) {
      console.log(`[flow] ${waId} sounded like ${detected.language}, was ${previous} - asking`);
      await store.saveConversation(waId, 'choosing_language', {}, text);
      return;
    }
    // No list configured, so there is nothing to ask with: follow them.
  }

  // Remembered now, so the approval message hours later is in the same
  // language even though the owner triggers it from the dashboard.
  await store.rememberLanguage(waId, language);

  console.log(
    `[flow] ${waId} "${text}" -> intent=${intent} lang=${language} locationId=${locationId ?? '-'}`
  );

  let state = 'browsing';

  switch (intent) {
    case 'greeting': {
      const convo = await store.getConversation(waId);
      const firstTime = ['new', 'choosing_language'].includes(convo.state);

      // Someone who has been here before is just saying hello. The
      // full welcome and the whole price list again would wipe out
      // where they had got to and read as though nothing they did
      // had registered. The menu comes when they ask for it.
      if (!firstTime) {
        await say(waId, await T.welcomeBack(), byVoice, language);
        state = convo.state;
        break;
      }

      const businessName = await store.getSetting('business_name', 'Mystery Box');
      const audioSent = await sendGreetingAudio(waId);
      // If there is no voice note yet, send the welcome instead - spoken
      // if they spoke to us, written otherwise. Never silence.
      if (!audioSent) {
        await say(waId, await T.greeting(businessName), byVoice, language);
      }
      const shown = await showPrices(waId, language);
      state = shown.state;
      break;
    }

    case 'show_locations': {
      const shown = await showPrices(waId, language);
      state = shown.state;
      break;
    }

    case 'pick_location': {
      state = await pickLocation(waId, senderName, locationId, language);
      break;
    }

    case 'payment_info': {
      const order = await store.liveOrderFor(waId);
      if (order) {
        const paymentDetails = await store.getSetting('payment_details', '');
        await say(
          waId,
          await T.reserved(
            { name: order.location_name, price: order.amount },
            order.reference_code,
            paymentDetails,
            config.reservationMinutes
          ),
          false,
          language
        );
        await sendSettingImage(waId, 'payment_image_url', 'Picture of the payment details');
        state = 'awaiting_payment';
      } else {
        await say(waId, await T.paymentInfoNoOrder(), byVoice, language);
      }
      break;
    }

    case 'change_language': {
      // "I want to change my language" names no language to change to,
      // so confirming the one they are already in is no answer. Offer
      // the menu again instead.
      if (!language || language === previous) {
        if (await askLanguage(waId, previous)) {
          state = 'choosing_language';
          break;
        }
        // No menu configured, so ask them to name one.
        await say(waId, await T.whichLanguage(), byVoice, previous);
        break;
      }

      await say(waId, await T.languageSet(T.nativeName(language)), byVoice, language);
      const shown = await showPrices(waId, language);
      state = shown.state;
      break;
    }

    case 'cancel': {
      const released = await store.cancelOwnOrder(waId);
      if (!released.ok) {
        await say(waId, await T.nothingToCancel(), byVoice, language);
        const shown = await showPrices(waId, language);
        state = shown.state;
        break;
      }
      await say(waId, await T.cancelled(released.location), byVoice, language);
      const shown = await showPrices(waId, language);
      state = shown.state;
      break;
    }

    case 'thanks': {
      await say(waId, await T.thanks(), byVoice, language);
      state = 'done';
      break;
    }

    case 'help': {
      const businessName = await store.getSetting('business_name', 'Mystery Box');
      // Custom dashboard wording always wins over OpenAI's generic reply.
      if (await T.hasCustom('msg_help')) {
        await say(waId, await T.help(businessName), byVoice, language);
      } else if (reply) {
        await say(waId, reply, byVoice);
      } else {
        await say(waId, await T.help(businessName), byVoice, language);
      }
      break;
    }

    default: {
      if (await T.hasCustom('msg_generic_fallback')) {
        await say(waId, await T.genericFallback(), byVoice, language);
      } else if (reply) {
        await say(waId, reply, byVoice);
      } else {
        await say(waId, await T.genericFallback(), byVoice, language);
      }
      break;
    }
  }

  await store.saveConversation(waId, state, {}, text);
}

module.exports = {
  handleMessage,
  deliverApproved,
  deliverRejected,
  showPrices,
  showLocations,
};
