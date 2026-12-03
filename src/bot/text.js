'use strict';

/**
 * Wording the owner controls, and the language the customer gets it in.
 *
 * Two layers sit between bot/messages.js and the customer:
 *
 *   1. Override - if the owner has typed his own wording into Settings,
 *      that is used instead of the built-in text. Placeholders in curly
 *      braces are filled in; anything unrecognised is left alone, so a
 *      stray brace never breaks a message.
 *
 *   2. Language - if the customer wrote in something other than English,
 *      the message is translated before it goes out. Translations are
 *      cached, so the same sentence is never paid for twice.
 */

const store = require('./store');
const M = require('./messages');
const { translate, translateLines } = require('../ai/understand');

/**
 * Settings key -> the placeholders that key understands. Shown in the
 * dashboard so the owner knows what he can use in his own wording.
 */
const PLACEHOLDERS = {
  msg_greeting: ['business'],
  msg_menu_body: ['count'],
  msg_reserved: ['box', 'amount', 'minutes', 'payment', 'reference'],
  msg_screenshot_received: [],
  msg_approved: ['box', 'area', 'maps'],
};

function fill(template, vars) {
  return String(template).replace(/\{(\w+)\}/g, (whole, key) =>
    vars[key] === undefined || vars[key] === null ? whole : String(vars[key])
  );
}

/** The owner's wording if he set any, otherwise the built-in text. */
async function override(key, vars, fallback) {
  const custom = await store.getSetting(key, '');
  return custom && custom.trim() ? fill(custom, vars) : fallback;
}

/* ------------------------------------------------------------- messages */

async function greeting(business) {
  return override('msg_greeting', { business }, M.greeting(business));
}

async function menuBody(count) {
  return override('msg_menu_body', { count }, M.menuBody(count));
}

async function reserved(location, reference, payment, minutes) {
  return override(
    'msg_reserved',
    {
      box: location.name,
      amount: M.money(location.price),
      minutes,
      payment,
      reference,
    },
    M.reserved(location, reference, payment, minutes)
  );
}

async function screenshotReceived() {
  return override('msg_screenshot_received', {}, M.screenshotReceived());
}

async function approved(location) {
  return override(
    'msg_approved',
    {
      box: location.name,
      area: location.area || '',
      maps: location.maps_url,
    },
    M.approved(location)
  );
}

/* ------------------------------------------------------- the language list */

/**
 * The languages offered on first contact, as the owner set them in
 * Settings. Written in English there; shown to the customer in their
 * own script, because someone who only reads Arabic cannot pick the
 * row marked "Arabic".
 */
const NATIVE_NAMES = {
  english: 'English', arabic: 'العربية', urdu: 'اردو', hindi: 'हिन्दी',
  bengali: 'বাংলা', punjabi: 'ਪੰਜਾਬੀ', pashto: 'پښتو', persian: 'فارسی',
  turkish: 'Türkçe', dutch: 'Nederlands', german: 'Deutsch',
  french: 'Français', spanish: 'Español', italian: 'Italiano',
  portuguese: 'Português', indonesian: 'Bahasa Indonesia',
  malay: 'Bahasa Melayu', filipino: 'Filipino', somali: 'Soomaali',
  swahili: 'Kiswahili', russian: 'Русский', chinese: '中文',
};

function nativeName(english) {
  return NATIVE_NAMES[String(english || '').trim().toLowerCase()] || english;
}

/**
 * The language every customer starts in, if the owner set one. With
 * this there is no menu and no guessing: it is simply the language of
 * the business, and detection only takes over when someone clearly
 * writes in another one.
 */
async function defaultLanguage() {
  return (await store.getSetting('default_language', '')).trim();
}

/**
 * Empty means do not ask - just work the language out from what the
 * customer writes, which is how it behaved before.
 */
async function offeredLanguages() {
  const raw = await store.getSetting('languages', '');
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 10);
}

/* ------------------------------------------------------------- language */

// text+language -> translated text. Bounded so a long-running process
// cannot grow this without limit.
const cache = new Map();
const CACHE_MAX = 500;

/**
 * Puts a message into the customer's own language.
 *
 * English and unknown languages pass straight through. A failed
 * translation returns the English, which is always better than nothing.
 */
async function inLanguage(text, language) {
  const lang = (language || '').trim();
  if (!text || !lang || /^(en|eng|english)$/i.test(lang)) return text;

  const key = `${lang}::${text}`;
  if (cache.has(key)) return cache.get(key);

  const out = await translate(text, lang);

  // Only a real translation is kept. Caching a failure would pin the
  // English wording to that language for good, and every customer
  // after it would get English for this one message while everything
  // else around it came out translated.
  if (!out.ok || !out.text) return text;

  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(key, out.text);
  return out.text;
}

/**
 * The batch version of inLanguage, for menu rows. Cached per string so
 * a second customer in the same language costs nothing.
 */
async function manyInLanguage(lines, language) {
  const lang = (language || '').trim();
  if (!lines.length || !lang || /^(en|eng|english)$/i.test(lang)) return lines;

  const out = lines.slice();
  const missing = [];
  lines.forEach((line, i) => {
    if (!line) return;
    const hit = cache.get(`${lang}::${line}`);
    if (hit) out[i] = hit;
    else missing.push(i);
  });

  if (!missing.length) return out;

  const res = await translateLines(missing.map((i) => lines[i]), lang);
  if (!res.ok) return out;

  missing.forEach((lineIndex, k) => {
    const translated = res.lines[k];
    if (!translated) return;
    out[lineIndex] = translated;
    if (cache.size >= CACHE_MAX) cache.clear();
    cache.set(`${lang}::${lines[lineIndex]}`, translated);
  });
  return out;
}

module.exports = {
  PLACEHOLDERS,
  manyInLanguage,
  nativeName,
  offeredLanguages,
  defaultLanguage,
  greeting,
  menuBody,
  reserved,
  screenshotReceived,
  approved,
  inLanguage,
};
