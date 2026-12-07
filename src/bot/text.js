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
const { config } = require('../config');
const { translate, translateLines } = require('../ai/understand');

/**
 * Single source of truth for every dashboard-editable message:
 * setting key, dashboard label, supported {placeholders}, and built-in default text.
 */
const WORDING_FIELDS = [
  {
    key: 'msg_greeting',
    label: 'Welcome message (first-time customer)',
    placeholders: ['business'],
    defaultText: M.greeting('{business}'),
  },
  {
    key: 'msg_welcome_back',
    label: 'Welcome back message (returning customer)',
    placeholders: [],
    defaultText: M.welcomeBack(),
  },
  {
    key: 'msg_no_boxes',
    label: 'When all boxes are sold out',
    placeholders: [],
    defaultText: M.noBoxes(),
  },
  {
    key: 'msg_price_menu_body',
    label: 'Above the price list',
    placeholders: ['count'],
    defaultText: M.priceMenuBody('{count}'),
  },
  {
    key: 'msg_price_menu_fallback',
    label: 'Price list fallback (plain text)',
    placeholders: ['list'],
    defaultText: `Choose a price:\n\n{list}\n\nReply with the number of the price you want.`,
  },
  {
    key: 'msg_preview_pins',
    label: 'Public preview map pins message',
    placeholders: ['pins'],
    defaultText:
      `Roughly where these boxes are:\n\n{pins}\n\n` +
      `The exact spot is a short walk from the pin, and we send it to you once your payment is confirmed.`,
  },
  {
    key: 'msg_menu_body',
    label: 'Above the box list',
    placeholders: ['count'],
    defaultText: M.menuBody('{count}'),
  },
  {
    key: 'msg_menu_fallback',
    label: 'Box list fallback (plain text)',
    placeholders: ['list'],
    defaultText: `Available boxes:\n\n{list}\n\nReply with the number of the one you want.`,
  },
  {
    key: 'msg_reserved',
    label: 'Payment message (when a box is reserved)',
    placeholders: ['box', 'amount', 'minutes', 'payment', 'reference'],
    defaultText:
      `Great choice: *{box}*\n` +
      `Amount: *{amount}*\n\n` +
      `This box is now reserved for you for {minutes} minutes.\n\n` +
      `*Payment details*\n{payment}\n\n` +
      `After paying, send the payment screenshot here in this chat.`,
  },
  {
    key: 'msg_already_reserved',
    label: 'When the picked box was just taken by someone else',
    placeholders: ['box'],
    defaultText: M.alreadyReserved({ name: '{box}' }),
  },
  {
    key: 'msg_already_have_order',
    label: 'When customer already has a box reserved',
    placeholders: ['box', 'minutes', 'reference'],
    defaultText: M.alreadyHaveOrder({ name: '{box}' }, '{reference}', '{minutes}'),
  },
  {
    key: 'msg_payment_info_no_order',
    label: 'Asked for payment details without an open order',
    placeholders: [],
    defaultText: M.paymentInfoNoOrder(),
  },
  {
    key: 'msg_screenshot_received',
    label: 'After a payment screenshot arrives',
    placeholders: [],
    defaultText: M.screenshotReceived(),
  },
  {
    key: 'msg_screenshot_no_order',
    label: 'Screenshot sent without an open order',
    placeholders: [],
    defaultText: M.screenshotNoOrder(),
  },
  {
    key: 'msg_duplicate_screenshot',
    label: 'Duplicate payment screenshot warning',
    placeholders: [],
    defaultText: M.duplicateScreenshot(),
  },
  {
    key: 'msg_approved',
    label: 'When you approve a payment',
    placeholders: ['box', 'area', 'maps'],
    defaultText:
      `Payment confirmed! 🎉\n\n` +
      `Your box is at: *{box}*\n{area}\n\n` +
      `Exact location: {maps}\n\n` +
      `Go and collect it. Good luck! 🎁`,
  },
  {
    key: 'msg_rejected',
    label: 'When you reject a payment',
    placeholders: ['reason'],
    defaultText: M.rejected('{reason}'),
  },
  {
    key: 'msg_expired',
    label: 'When an unpaid reservation expires',
    placeholders: ['box', 'minutes'],
    defaultText:
      `Your {minutes}-minute reservation for *{box}* has expired and the box is available again.\n\n` +
      `Reply with "list" if you would still like to buy one.`,
  },
  {
    key: 'msg_cancelled',
    label: 'When a customer cancels their reservation',
    placeholders: ['box'],
    defaultText: M.cancelled({ name: '{box}' }),
  },
  {
    key: 'msg_nothing_to_cancel',
    label: 'Asked to cancel with no open reservation',
    placeholders: [],
    defaultText: M.nothingToCancel(),
  },
  {
    key: 'msg_thanks',
    label: 'Reply when customer says thank you',
    placeholders: [],
    defaultText: M.thanks(),
  },
  {
    key: 'msg_could_not_hear',
    label: 'When a voice note could not be heard',
    placeholders: [],
    defaultText: M.couldNotHear(),
  },
  {
    key: 'msg_language_prompt',
    label: 'First-contact language question',
    placeholders: [],
    defaultText: M.languagePrompt(),
  },
  {
    key: 'msg_which_language',
    label: 'Ask which language they want (no menu configured)',
    placeholders: [],
    defaultText: M.whichLanguage(),
  },
  {
    key: 'msg_language_set',
    label: 'Language confirmation message',
    placeholders: ['language'],
    defaultText: M.languageSet('{language}'),
  },
  {
    key: 'msg_help',
    label: 'Help / how it works message',
    placeholders: ['business'],
    defaultText: M.help('{business}'),
  },
  {
    key: 'msg_generic_fallback',
    label: 'Fallback message (when request is unclear)',
    placeholders: [],
    defaultText: M.genericFallback(),
  },
  {
    key: 'msg_error_fallback',
    label: 'Error apology message',
    placeholders: [],
    defaultText: 'Sorry, something went wrong at our end. Please send that again, or reply *list* to start over.',
  },
  {
    key: 'msg_btn_price_header',
    label: 'Price list header (max 60 chars)',
    placeholders: [],
    defaultText: 'Choose a price',
    short: true,
  },
  {
    key: 'msg_btn_price',
    label: 'Price list button text (max 20 chars)',
    placeholders: [],
    defaultText: 'See prices',
    short: true,
  },
  {
    key: 'msg_btn_box_header',
    label: 'Box list header (max 60 chars)',
    placeholders: [],
    defaultText: 'Available boxes',
    short: true,
  },
  {
    key: 'msg_btn_box',
    label: 'Box list button text (max 20 chars)',
    placeholders: [],
    defaultText: 'See boxes',
    short: true,
  },
  {
    key: 'msg_btn_language_header',
    label: 'Language list header (max 60 chars)',
    placeholders: [],
    defaultText: 'Language',
    short: true,
  },
  {
    key: 'msg_btn_language',
    label: 'Language list button text (max 20 chars)',
    placeholders: [],
    defaultText: 'Choose',
    short: true,
  },
];

const WORDING_KEYS = WORDING_FIELDS.map((f) => f.key);
const PLACEHOLDERS = Object.fromEntries(WORDING_FIELDS.map((f) => [f.key, f.placeholders]));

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

async function hasCustom(key) {
  const custom = await store.getSetting(key, '');
  return Boolean(custom && custom.trim());
}

async function label(key, fallback) {
  return override(key, {}, fallback);
}

/* ------------------------------------------------------------- messages */

async function greeting(business) {
  return override('msg_greeting', { business }, M.greeting(business));
}

async function welcomeBack() {
  return override('msg_welcome_back', {}, M.welcomeBack());
}

async function noBoxes() {
  return override('msg_no_boxes', {}, M.noBoxes());
}

async function priceMenuBody(count) {
  return override('msg_price_menu_body', { count }, M.priceMenuBody(count));
}

async function priceMenuFallback(tiers) {
  const list = tiers
    .map((t, i) => {
      const boxes = Number(t.boxes);
      return `${i + 1}. ${M.money(t.price)} - ${boxes} ${boxes === 1 ? 'box' : 'boxes'}`;
    })
    .join('\n');
  return override('msg_price_menu_fallback', { list }, M.priceMenuFallback(tiers));
}

async function previewPins(locations) {
  const pins = locations
    .map((l, i) => (l.preview_maps_url ? `${i + 1}. ${l.name}\n${l.preview_maps_url}` : null))
    .filter(Boolean)
    .join('\n\n');
  return override('msg_preview_pins', { pins }, M.previewPins(locations));
}

async function menuBody(count) {
  return override('msg_menu_body', { count }, M.menuBody(count));
}

async function menuFallback(locations) {
  const list = locations
    .map((l, i) => `${i + 1}. ${l.name}${l.area ? ` (${l.area})` : ''} - ${M.money(l.price)}`)
    .join('\n');
  return override('msg_menu_fallback', { list }, M.menuFallback(locations));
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

async function alreadyReserved(location) {
  return override('msg_already_reserved', { box: location.name }, M.alreadyReserved(location));
}

async function alreadyHaveOrder(location, reference, minutes) {
  return override(
    'msg_already_have_order',
    { box: location.name, reference, minutes },
    M.alreadyHaveOrder(location, reference, minutes)
  );
}

async function paymentInfoNoOrder() {
  return override('msg_payment_info_no_order', {}, M.paymentInfoNoOrder());
}

async function screenshotReceived() {
  return override('msg_screenshot_received', {}, M.screenshotReceived());
}

async function screenshotNoOrder() {
  return override('msg_screenshot_no_order', {}, M.screenshotNoOrder());
}

async function duplicateScreenshot() {
  return override('msg_duplicate_screenshot', {}, M.duplicateScreenshot());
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

async function rejected(reason) {
  return override('msg_rejected', { reason: reason || '' }, M.rejected(reason));
}

async function expired(location) {
  return override(
    'msg_expired',
    { box: location.name, minutes: config.reservationMinutes },
    M.expired(location)
  );
}

async function cancelled(location) {
  return override('msg_cancelled', { box: location.name }, M.cancelled(location));
}

async function nothingToCancel() {
  return override('msg_nothing_to_cancel', {}, M.nothingToCancel());
}

async function thanks() {
  return override('msg_thanks', {}, M.thanks());
}

async function couldNotHear() {
  return override('msg_could_not_hear', {}, M.couldNotHear());
}

async function languagePrompt() {
  return override('msg_language_prompt', {}, M.languagePrompt());
}

async function whichLanguage() {
  return override('msg_which_language', {}, M.whichLanguage());
}

async function languageSet(native) {
  return override('msg_language_set', { language: native }, M.languageSet(native));
}

async function help(business) {
  return override('msg_help', { business }, M.help(business));
}

async function genericFallback() {
  return override('msg_generic_fallback', {}, M.genericFallback());
}

async function errorFallback() {
  return override(
    'msg_error_fallback',
    {},
    'Sorry, something went wrong at our end. Please send that again, or reply *list* to start over.'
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
  WORDING_FIELDS,
  WORDING_KEYS,
  PLACEHOLDERS,
  manyInLanguage,
  nativeName,
  offeredLanguages,
  defaultLanguage,
  hasCustom,
  label,
  greeting,
  welcomeBack,
  noBoxes,
  priceMenuBody,
  priceMenuFallback,
  previewPins,
  menuBody,
  menuFallback,
  reserved,
  alreadyReserved,
  alreadyHaveOrder,
  paymentInfoNoOrder,
  screenshotReceived,
  screenshotNoOrder,
  duplicateScreenshot,
  approved,
  rejected,
  expired,
  cancelled,
  nothingToCancel,
  thanks,
  couldNotHear,
  languagePrompt,
  whichLanguage,
  languageSet,
  help,
  genericFallback,
  errorFallback,
  inLanguage,
};
