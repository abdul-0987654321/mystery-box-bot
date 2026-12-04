'use strict';

/**
 * The only place OpenAI is used.
 *
 * Two jobs:
 *   1. transcribe()  - turn a customer's voice note into text
 *   2. understand()  - work out what the customer wants
 *
 * Everything degrades safely: if OpenAI is down or out of credit the
 * bot falls back to keyword matching rather than going silent.
 */

const OpenAI = require('openai');
const { config } = require('../config');

const client = new OpenAI({ apiKey: config.openai.apiKey });

const INTENTS = [
  'greeting', 'show_locations', 'pick_location', 'payment_info', 'cancel',
  'change_language', 'thanks', 'help', 'other',
];

/**
 * Cheap keyword fallback, also used when OpenAI fails.
 */
function keywordIntent(text, locations) {
  const t = (text || '').toLowerCase().trim();
  if (!t) return { intent: 'greeting', locationId: null };

  if (/^(hi|hey|hello|hlo|salam|salaam|assalam|aoa|start|yo)\b/.test(t)) {
    return { intent: 'greeting', locationId: null };
  }

  // A bare number is almost always a menu choice.
  const asNumber = t.match(/^(\d{1,2})$/);
  if (asNumber) {
    const idx = parseInt(asNumber[1], 10) - 1;
    if (locations[idx]) return { intent: 'pick_location', locationId: locations[idx].id };
  }

  // Name match against the live menu.
  for (const loc of locations) {
    if (loc.name && t.includes(loc.name.toLowerCase())) {
      return { intent: 'pick_location', locationId: loc.id };
    }
  }

  if (/(location|list|available|box|boxes|menu|place|kahan|kaha)/.test(t)) {
    return { intent: 'show_locations', locationId: null };
  }
  if (/(account|bank|pay|payment|easypaisa|jazzcash|number|iban|transfer)/.test(t)) {
    return { intent: 'payment_info', locationId: null };
  }
  if (/^(cancel|cancle|cancell|stop|change box|mansookh)\b/.test(t)) {
    return { intent: 'cancel', locationId: null };
  }
  if (/^(thanks|thank you|thankyou|thnx|tnx|ty|shukriya|shukria|bye|ok|okay|got it)\b/.test(t)) {
    return { intent: 'thanks', locationId: null };
  }

  return { intent: 'other', locationId: null };
}

/** ISO codes Whisper returns, as the names the rest of the code uses. */
const LANGUAGE_NAMES = {
  en: 'English', ur: 'Urdu', hi: 'Hindi', ar: 'Arabic', nl: 'Dutch',
  de: 'German', fr: 'French', es: 'Spanish', it: 'Italian', pt: 'Portuguese',
  tr: 'Turkish', fa: 'Persian', ps: 'Pashto', pa: 'Punjabi', bn: 'Bengali',
  id: 'Indonesian', ms: 'Malay', ru: 'Russian', zh: 'Chinese', ja: 'Japanese',
  ko: 'Korean', tl: 'Filipino', sw: 'Swahili', so: 'Somali',
};

/**
 * Turns a voice note into text, and reports which language it heard.
 *
 * The language comes from Whisper rather than from reading the
 * transcript afterwards, because it listens to the actual speech. A
 * transcript of Urdu is very easily mistaken for Hindi on the page.
 */
/**
 * Things Whisper says when it hears nothing at all.
 *
 * It was trained on subtitled video, so silence and half-second taps
 * come back as the phrases that end those videos - in whatever language
 * it guessed. Taking one at face value makes the bot answer a question
 * nobody asked, in a language nobody spoke.
 */
const NOT_SPEECH = [
  /^شكرا\s*(لك|جزيلا)?\s*(على\s*(ال)?مشاهدة)?[.!]*$/i,
  /^(thanks?|thank you)( (so|very) much)?( for watching)?[.!]*$/i,
  /^(subtitles?|subs|captions?|translated)\b.*$/i,
  /^(amara\.org|www\.|©)/i,
  /^[\s.,!?\-–—…"'ـ]*$/,
];

function looksLikeSpeech(text, res) {
  const clean = String(text || '').trim();
  if (clean.length < 3) return false;
  if (NOT_SPEECH.some((re) => re.test(clean))) return false;

  // A tap on the microphone is not a sentence.
  if (typeof res.duration === 'number' && res.duration < 1.1) return false;

  // Whisper's own confidence that a segment held no speech at all.
  const segments = Array.isArray(res.segments) ? res.segments : [];
  if (segments.length) {
    const probs = segments
      .map((s) => s.no_speech_prob)
      .filter((p) => typeof p === 'number');
    if (probs.length) {
      const worst = Math.max(...probs);
      const mean = probs.reduce((a, b) => a + b, 0) / probs.length;
      if (mean > 0.6 || (segments.length === 1 && worst > 0.6)) return false;
    }
  }

  return true;
}

async function transcribe(buffer, filename = 'voice.ogg') {
  try {
    const file = new File([buffer], filename, { type: 'audio/ogg' });
    const res = await client.audio.transcriptions.create({
      file,
      model: config.openai.transcribeModel,
      response_format: 'verbose_json',
    });

    const text = (res.text || '').trim();

    if (!looksLikeSpeech(text, res)) {
      console.warn(
        `[ai] ignoring voice note with no real speech in it ` +
        `(heard "${text.slice(0, 40)}", ${res.duration ?? '?'}s)`
      );
      // No language either: a guess from silence must not become the
      // language the rest of the conversation is answered in.
      return { ok: false, text: '', language: '' };
    }

    const code = String(res.language || '').toLowerCase();
    // Whisper answers with either a code or a full name depending on
    // the model, so accept both.
    const named =
      LANGUAGE_NAMES[code] ||
      (code ? code.charAt(0).toUpperCase() + code.slice(1) : '');

    return { ok: true, text, language: named || '', duration: res.duration };
  } catch (err) {
    console.error('[ai] transcription failed:', err.message);
    return { ok: false, text: '', language: '' };
  }
}

/**
 * @param {string} text        what the customer wrote (or said)
 * @param {Array}  locations   [{ id, name, area, price }] - the live menu
 * @returns {{intent: string, locationId: number|null, reply: string|null}}
 */
/**
 * Greetings that belong to several languages at once.
 *
 * "Assalam o alaikum" is said in Arabic, Urdu, Pashto, Bengali and
 * more, and written the same way in Arabic script by Arabic and Urdu
 * speakers alike. Nothing in the message tells them apart, so it is
 * the one opening worth asking about rather than guessing at.
 * "Hello" or a full sentence is not ambiguous and is never asked about.
 */
const SHARED_GREETING = [
  /^(al)?\s*salam(u)?(\s*(o|u|a)?\s*)?(alaikum|aleikum|alaykum|alikum)?$/i,
  /^(a|as)?[\s-]?salam[\s-]?(u|o)?[\s-]?alai?kum$/i,
  /^(aoa|slm|slam)$/i,
  /^[\u0627]?[\u0644]?\s*[\u0633][\u0644][\u0627][\u0645](\s*[\u0639][\u0644][\u064a\u06cc][\u0643\u06a9][\u0645])?$/,
];

function isSharedGreeting(text) {
  const clean = String(text || '')
    .replace(/[!.,?\u061f\u06d4]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean || clean.length > 30) return false;
  return SHARED_GREETING.some((re) => re.test(clean));
}

/**
 * Hindi is never answered in Hindi here - it is answered in Urdu.
 *
 * The two are one spoken language, and recognition moves between the
 * labels freely: the same Urdu voice note comes back as Hindi one time
 * and Urdu the next, and a transcript of Urdu speech is often written
 * out in Devanagari. This business has no Hindi customers, so treating
 * every Hindi reading as Urdu removes the only confusion that matters
 * and costs nothing. Every other language is detected normally.
 */
function settleSpokenLanguage(language) {
  return /^hindi$/i.test(String(language || '').trim()) ? 'Urdu' : language;
}

/**
 * @param {string} text             what the customer wrote or said
 * @param {Array}  locations        the live menu
 * @param {string} [spokenLanguage] what Whisper heard, for a voice note.
 *   Trusted over the model's own guess, which only sees the transcript.
 */
async function understand(text, locations, spokenLanguage) {
  const fallback = keywordIntent(text, locations);

  if (!text || !text.trim()) {
    return { ...fallback, language: spokenLanguage || null, reply: null };
  }

  const menu = locations
    .map((l, i) => `${i + 1}. id=${l.id} name="${l.name}"${l.area ? ` area="${l.area}"` : ''} price=${l.price}`)
    .join('\n') || '(no boxes available right now)';

  const system = [
    'You classify messages sent to a WhatsApp bot that sells mystery boxes hidden at city locations.',
    'Customers write in ANY language. The bot answers in every language, with no exceptions.',
    'Always reason over the meaning, never over which language it is in.',
    '',
    'Available boxes right now:',
    menu,
    '',
    'Reply with JSON only, no prose:',
    '{"intent":"<one of: ' + INTENTS.join(' | ') + '>","locationId":<number or null>,' +
      '"language":"<the language the customer wrote in, in English, e.g. English, Urdu, Dutch, Arabic>",' +
      '"reply":<short sentence in the customer\'s own language, or null>}',
    '',
    'Rules:',
    '- "pick_location" only when the customer clearly chooses one of the boxes above. Put its id in locationId.',
    '- "show_locations" when they ask what is available, or ask to see the list again.',
    '- "payment_info" when they ask where or how to pay.',
    '- "cancel" when they want to give up the box they reserved, or change to a different one.',
    '- "greeting" for hello/hi/salam and other openings.',
    '- "thanks" when they are thanking you or closing the conversation:',
    '  thank you, shukriya, got it, ok perfect, bye, that is all. A customer who has',
    '  just been sent their location and says thanks is finished, not starting again.',
    '- "help" when they are confused or asking how this works.',
    '- "other" for anything else.',
    '- Set "reply" ONLY for intent "other" or "help": one short, friendly sentence answering them,',
    '  written in the SAME language they used. For every other intent set reply to null,',
    '  because the bot sends its own fixed message.',
    '- "change_language" when they ask to be spoken to in a particular language,',
    '  for example "talk to me in Arabic" or "عربي". Put that language in "language".',
    '- "language" is otherwise the language of the customer\'s message, named in English.',
    '  Roman Urdu counts as Urdu. If you cannot tell, say English.',
    '- NEVER say the bot cannot speak a language, or that it only speaks certain ones.',
    '  It speaks all of them. A reply that apologises for a language is always wrong.',
    '- "reply" must never mention languages, translation, or what the bot can understand.',
    '- Never invent a box, a price or a location that is not listed above.',
  ].join('\n');

  try {
    const res = await client.chat.completions.create({
      model: config.openai.model,
      temperature: 0,
      max_tokens: 200,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: text.slice(0, 1000) },
      ],
    });

    const parsed = JSON.parse(res.choices[0].message.content);

    const intent = INTENTS.includes(parsed.intent) ? parsed.intent : fallback.intent;

    // Never trust an id the model made up - it must be on the live menu.
    let locationId = null;
    if (intent === 'pick_location') {
      const id = Number(parsed.locationId);
      locationId = locations.some((l) => Number(l.id) === id) ? id : fallback.locationId;
    }

    // If the model said "pick_location" but gave no id we can trust,
    // show the menu again rather than reserving the wrong box.
    const finalIntent =
      intent === 'pick_location' && !locationId ? 'show_locations' : intent;

    return {
      intent: finalIntent,
      locationId,
      // Whisper listened to the speech; the model only read the words.
      // null means nothing could be told, which is not the same as
      // English and must not be treated as it.
      language:
        settleSpokenLanguage(
          spokenLanguage ||
            (typeof parsed.language === 'string' && parsed.language.trim()
              ? parsed.language.trim()
              : '')
        ) || null,
      reply: typeof parsed.reply === 'string' && parsed.reply.trim() ? parsed.reply.trim() : null,
    };
  } catch (err) {
    console.error('[ai] understand failed, using keyword fallback:', err.message);
    return { ...fallback, language: spokenLanguage || null, reply: null };
  }
}

/**
 * Translates a batch of short strings in one call.
 *
 * A menu has a name and an area for every row. Translating them one at
 * a time would be ten round trips for one message, so they go together
 * and come back as an array of the same length. Anything else and the
 * originals are kept, because a menu with the rows shuffled or missing
 * is far worse than a menu in English.
 */
async function translateLines(lines, language) {
  const input = lines.map((l) => String(l == null ? '' : l));
  if (!input.length) return { ok: true, lines: input };

  try {
    const res = await client.chat.completions.create({
      model: config.openai.model,
      temperature: 0,
      max_tokens: 1200,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: [
            `Translate each string in "lines" into ${language}.`,
            'Reply with JSON only: {"lines":[...]}, the same number of items, same order.',
            'Translate place descriptions and ordinary words.',
            'Leave untouched: numbers, prices, currency codes, URLs and reference codes.',
            'Proper place names may be written in the target script where that is natural.',
            'An empty string stays an empty string.',
          ].join(' '),
        },
        { role: 'user', content: JSON.stringify({ lines: input }) },
      ],
    });

    const parsed = JSON.parse(res.choices[0].message.content);
    const out = parsed.lines;
    if (!Array.isArray(out) || out.length !== input.length) {
      console.warn(`[ai] batch translation to ${language} came back the wrong shape`);
      return { ok: false, lines: input };
    }
    return { ok: true, lines: out.map((v, i) => (typeof v === 'string' && v ? v : input[i])) };
  } catch (err) {
    console.error(`[ai] batch translation to ${language} failed:`, err.message);
    return { ok: false, lines: input };
  }
}

/**
 * Translates one of the bot's own messages into the customer's language.
 *
 * Formatting has to survive: WhatsApp *bold* markers, line breaks, map
 * links, reference codes and amounts must come back untouched.
 */
async function translate(text, language, attempt = 1) {
  try {
    const res = await client.chat.completions.create({
      model: config.openai.model,
      temperature: 0,
      max_tokens: 700,
      messages: [
        {
          role: 'system',
          content: [
            `Translate the user's message into ${language}.`,
            'Return ONLY the translation, with no quotes, notes or explanation.',
            'Keep every line break exactly as it is.',
            'Asterisks are WhatsApp bold markers. Keep them around the same part of',
            'the text, and never add a pair that is not in the original.',
            'If the original has no asterisks, the translation must have none.',
            'Never translate or alter: URLs, reference codes, numbers, amounts,',
            'currency codes, account numbers, emoji, or the business name.',
            attempt === 1
              ? 'If the text is already in that language, return it unchanged.'
              : 'The text IS in another language. Translate all of it. Returning it unchanged is wrong.',
          ].join(' '),
        },
        { role: 'user', content: String(text).slice(0, 3000) },
      ],
    });

    let out = (res.choices[0].message.content || '').trim();
    if (!out) return { ok: false, text: '' };

    // Sometimes the model hands the English straight back - a greeting
    // that opens with a brand name and an emoji reads to it as already
    // done. Ask again, once, without the clause that invites that.
    if (attempt === 1 && out === String(text).trim()) {
      console.warn(`[ai] ${language} translation came back unchanged, asking again`);
      return translate(text, language, 2);
    }

    // Telling the model not to add bold is not enough on its own: it
    // still decorates words it thinks are important. If the asterisks
    // do not match the original, drop them. Losing bold is harmless;
    // stray asterisks in the middle of a sentence look broken.
    const before = (text.match(/\*/g) || []).length;
    const after = (out.match(/\*/g) || []).length;
    if (after !== before) out = out.replace(/\*/g, '');

    return { ok: true, text: out };
  } catch (err) {
    // One retry. A timeout or a rate limit here means the customer
    // gets that message in English while everything around it is
    // translated, which looks worse than almost any other fault.
    if (attempt === 1) {
      console.warn(`[ai] translation to ${language} failed (${err.message}), retrying`);
      await new Promise((r) => setTimeout(r, 400));
      return translate(text, language, 2);
    }
    console.error(`[ai] translation to ${language} failed twice:`, err.message);
    return { ok: false, text: '' };
  }
}

/**
 * Turns a reply into speech, so a customer who sent a voice note gets a
 * voice note back instead of a wall of text.
 *
 * opus in an ogg container is what WhatsApp treats as a real voice note;
 * anything else arrives as a file attachment.
 */
async function speak(text) {
  const clean = String(text || '').trim();
  if (!clean) return { ok: false };

  try {
    const res = await client.audio.speech.create({
      model: config.openai.ttsModel,
      voice: config.openai.ttsVoice,
      input: clean.slice(0, 4000),
      response_format: 'opus',
    });
    const buffer = Buffer.from(await res.arrayBuffer());
    if (!buffer.length) return { ok: false };
    return { ok: true, buffer };
  } catch (err) {
    console.error('[ai] speech failed:', err.message);
    return { ok: false };
  }
}

module.exports = {
  understand,
  transcribe,
  speak,
  translate,
  translateLines,
  settleSpokenLanguage,
  isSharedGreeting,
  keywordIntent,
};
