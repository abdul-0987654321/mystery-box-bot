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

const INTENTS = ['greeting', 'show_locations', 'pick_location', 'payment_info', 'help', 'other'];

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

  return { intent: 'other', locationId: null };
}

async function transcribe(buffer, filename = 'voice.ogg') {
  try {
    const file = new File([buffer], filename, { type: 'audio/ogg' });
    const res = await client.audio.transcriptions.create({
      file,
      model: config.openai.transcribeModel,
    });
    return { ok: true, text: (res.text || '').trim() };
  } catch (err) {
    console.error('[ai] transcription failed:', err.message);
    return { ok: false, text: '' };
  }
}

/**
 * @param {string} text        what the customer wrote (or said)
 * @param {Array}  locations   [{ id, name, area, price }] - the live menu
 * @returns {{intent: string, locationId: number|null, reply: string|null}}
 */
async function understand(text, locations) {
  const fallback = keywordIntent(text, locations);

  if (!text || !text.trim()) return { ...fallback, language: 'English', reply: null };

  const menu = locations
    .map((l, i) => `${i + 1}. id=${l.id} name="${l.name}"${l.area ? ` area="${l.area}"` : ''} price=${l.price}`)
    .join('\n') || '(no boxes available right now)';

  const system = [
    'You classify messages sent to a WhatsApp bot that sells mystery boxes hidden at city locations.',
    'The customer may write in English, Urdu or Roman Urdu. Always reason over the meaning, not the language.',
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
    '- "greeting" for hello/hi/salam and other openings.',
    '- "help" when they are confused or asking how this works.',
    '- "other" for anything else.',
    '- Set "reply" ONLY for intent "other" or "help": one short, friendly sentence answering them,',
    '  written in the SAME language they used. For every other intent set reply to null,',
    '  because the bot sends its own fixed message.',
    '- "language" is always the language of the customer\'s message, named in English.',
    '  Roman Urdu counts as Urdu. If you cannot tell, say English.',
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
      language:
        typeof parsed.language === 'string' && parsed.language.trim()
          ? parsed.language.trim()
          : 'English',
      reply: typeof parsed.reply === 'string' && parsed.reply.trim() ? parsed.reply.trim() : null,
    };
  } catch (err) {
    console.error('[ai] understand failed, using keyword fallback:', err.message);
    return { ...fallback, language: 'English', reply: null };
  }
}

/**
 * Translates one of the bot's own messages into the customer's language.
 *
 * Formatting has to survive: WhatsApp *bold* markers, line breaks, map
 * links, reference codes and amounts must come back untouched.
 */
async function translate(text, language) {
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
            'Keep *asterisks* around the same words - they are WhatsApp bold markers.',
            'Never translate or alter: URLs, reference codes, numbers, amounts,',
            'currency codes, account numbers, emoji, or the business name.',
            'If the text is already in that language, return it unchanged.',
          ].join(' '),
        },
        { role: 'user', content: String(text).slice(0, 3000) },
      ],
    });

    const out = (res.choices[0].message.content || '').trim();
    return out ? { ok: true, text: out } : { ok: false, text: '' };
  } catch (err) {
    console.error(`[ai] translation to ${language} failed:`, err.message);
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

module.exports = { understand, transcribe, speak, translate, keywordIntent };
