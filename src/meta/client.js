'use strict';

/**
 * Every call to WhatsApp goes through this file.
 *
 * This talks to Meta's Cloud API directly - no provider in between,
 * no subscription, and no plan that can switch webhooks off.
 *
 *   send:     POST https://graph.facebook.com/v26.0/{PHONE_NUMBER_ID}/messages
 *   upload:   POST https://graph.facebook.com/v26.0/{PHONE_NUMBER_ID}/media
 *   download: GET  https://graph.facebook.com/v26.0/{MEDIA_ID}  -> then GET its url
 *
 * All of them authenticate with the permanent access token.
 */

const axios = require('axios');
const FormData = require('form-data');
const { config } = require('../config');
const { isExpired } = require('../expiry');

const http = axios.create({ timeout: 20000 });

const META_SETTING_KEYS = [
  'meta_phone_number_id',
  'meta_waba_id',
  'meta_access_token',
  'meta_app_secret',
];

/**
 * Active Meta credentials: dashboard override first, Render env fallback.
 * Reading here lets the owner switch WhatsApp numbers without a redeploy.
 */
async function getMetaConfig() {
  const store = require('../bot/store');
  const saved = await store.getSettings(META_SETTING_KEYS);
  const phoneNumberId = (saved.meta_phone_number_id || '').trim();
  const wabaId = (saved.meta_waba_id || '').trim();
  const accessToken = (saved.meta_access_token || '').trim();
  const appSecret = (saved.meta_app_secret || '').trim();

  return {
    phoneNumberId: phoneNumberId || config.meta.phoneNumberId,
    wabaId: wabaId || config.meta.wabaId,
    accessToken: accessToken || config.meta.accessToken,
    appSecret: appSecret || config.meta.appSecret,
    hasCustomPhoneNumberId: Boolean(phoneNumberId),
    hasCustomWabaId: Boolean(wabaId),
    hasCustomAccessToken: Boolean(accessToken),
    hasCustomAppSecret: Boolean(appSecret),
  };
}

function authHeader(token) {
  return { Authorization: `Bearer ${token}` };
}

function graph(path) {
  return `${config.meta.apiBase}/${config.meta.apiVersion}/${path}`;
}

/**
 * Meta returns real error detail in body.error. Pull out the useful part
 * instead of logging a wall of JSON.
 */
function describeError(err) {
  const apiError = err.response && err.response.data && err.response.data.error;
  if (apiError) {
    const bits = [apiError.code && `code ${apiError.code}`, apiError.message];
    const detail = apiError.error_data && apiError.error_data.details;
    if (detail) bits.push(detail);
    return bits.filter(Boolean).join(' - ');
  }
  if (err.response) {
    return `${err.response.status} ${JSON.stringify(err.response.data).slice(0, 300)}`;
  }
  return err.message;
}

/**
 * A short readable version of what we just sent, for the Inbox.
 * Required lazily so this file and the store can import each other freely.
 */
function outgoingSummary(payload) {
  if (payload.type === 'text') return (payload.text && payload.text.body) || '';
  if (payload.type === 'audio') return '[voice note]';
  if (payload.type === 'template') {
    return `[template: ${payload.template && payload.template.name}]`;
  }
  if (payload.type === 'interactive') {
    const body = payload.interactive && payload.interactive.body;
    return (body && body.text) || '[menu]';
  }
  return `[${payload.type}]`;
}

function logOutgoing(payload, logBody) {
  try {
    // Lazy require avoids a load-order cycle, and logging must never
    // be able to break an actual send.
    const store = require('../bot/store');
    store
      .logMessage({
        waId: payload.to,
        direction: 'out',
        type: payload.type,
        // For a voice note this is the text we spoke, so the Inbox can
        // show the words rather than just "[voice note]".
        body: logBody || outgoingSummary(payload),
        raw: payload,
      })
      .catch(() => {});
  } catch (err) {
    /* ignore */
  }
}

async function send(payload, label, logBody) {
  if (isExpired()) {
    console.warn(`[meta] blocked ${label} - service expired after February 2027`);
    return { ok: false, error: 'Service expired after February 2027' };
  }
  try {
    const meta = await getMetaConfig();
    if (!meta.accessToken || !meta.phoneNumberId) {
      return { ok: false, error: 'WhatsApp is not configured (missing token or phone number ID)' };
    }
    const res = await http.post(
      graph(`${meta.phoneNumberId}/messages`),
      {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        ...payload,
      },
      { headers: authHeader(meta.accessToken) }
    );
    logOutgoing(payload, logBody);
    return { ok: true, data: res.data };
  } catch (err) {
    const reason = describeError(err);
    console.error(`[meta] ${label} to ${payload.to} failed: ${reason}`);
    return { ok: false, error: reason };
  }
}

/**
 * Plain text. Allowed whenever the customer messaged us in the last 24
 * hours, which is always true when we are replying to them.
 */
async function sendText(to, body) {
  return send(
    { to, type: 'text', text: { preview_url: false, body: String(body).slice(0, 4096) } },
    'sendText'
  );
}

/**
 * Interactive list - the location menu.
 *
 * Meta's limits, enforced here so a long menu degrades instead of erroring:
 *   header   60 chars      body    1024 chars
 *   button   20 chars      rows    10 in total
 *   row.title 24 chars     row.description 72 chars
 *
 * Each row carries its own id, so when the customer taps one we get the
 * exact location back rather than having to match on the title text.
 */
async function sendList(to, { header, body, buttonText, rows }) {
  const section = {
    title: String(header || 'Options').slice(0, 24),
    rows: rows.slice(0, 10).map((r) => ({
      id: String(r.id).slice(0, 200),
      title: String(r.title).slice(0, 24),
      ...(r.description ? { description: String(r.description).slice(0, 72) } : {}),
    })),
  };

  return send(
    {
      to,
      type: 'interactive',
      interactive: {
        type: 'list',
        header: { type: 'text', text: String(header || 'Menu').slice(0, 60) },
        body: { text: String(body).slice(0, 1024) },
        action: {
          button: String(buttonText || 'View options').slice(0, 20),
          sections: [section],
        },
      },
    },
    'sendList'
  );
}

/**
 * Reply buttons - up to three, shown right under the message with
 * nothing to open first. A list hides its options behind a button,
 * which is one tap too many when there are only three to show.
 *
 * Meta's limits: 3 buttons, 20 characters per title, ids up to 256.
 */
async function sendButtons(to, { body, buttons }) {
  return send(
    {
      to,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: String(body).slice(0, 1024) },
        action: {
          buttons: buttons.slice(0, 3).map((b) => ({
            type: 'reply',
            reply: { id: String(b.id).slice(0, 256), title: String(b.title).slice(0, 20) },
          })),
        },
      },
    },
    'sendButtons'
  );
}

/**
 * Uploads a file to Meta and returns its media id.
 * Audio uploaded as audio/ogg with opus is delivered as a true voice note;
 * other formats arrive as a playable attachment instead.
 */
async function uploadMedia(buffer, filename, mimeType) {
  if (isExpired()) {
    console.warn('[meta] blocked uploadMedia - service expired after February 2027');
    return { ok: false, error: 'Service expired after February 2027' };
  }
  try {
    const meta = await getMetaConfig();
    if (!meta.accessToken || !meta.phoneNumberId) {
      return { ok: false, error: 'WhatsApp is not configured (missing token or phone number ID)' };
    }
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', mimeType);
    form.append('file', buffer, { filename, contentType: mimeType });

    const res = await http.post(graph(`${meta.phoneNumberId}/media`), form, {
      headers: { ...form.getHeaders(), ...authHeader(meta.accessToken) },
    });
    return { ok: true, id: res.data.id };
  } catch (err) {
    const reason = describeError(err);
    console.error(`[meta] uploadMedia failed: ${reason}`);
    return { ok: false, error: reason };
  }
}

/**
 * Sends an already uploaded audio file as a voice note.
 * `spokenText` is what the audio says, kept only for the Inbox.
 */
async function sendAudioById(to, mediaId, spokenText) {
  return send({ to, type: 'audio', audio: { id: mediaId } }, 'sendAudio', spokenText);
}

/**
 * Sends a picture by its public URL - the payment details image and the
 * photo of a box location. Meta fetches the file itself, so the URL has
 * to be reachable from the internet, not a private link.
 */
async function sendImageByUrl(to, url, caption, label) {
  return send(
    {
      to,
      type: 'image',
      image: { link: url, ...(caption ? { caption: String(caption).slice(0, 1024) } : {}) },
    },
    'sendImage',
    // What the Inbox shows for this message. There is no media id on an
    // image sent by link, so without a label the bubble would be blank.
    caption || label || 'Picture'
  );
}

/**
 * Approved template. The only way to message a number that has NOT
 * written to us in the last 24 hours, which is why the owner alert
 * uses it.
 *
 * `params` is an ordered array of strings for {{1}}, {{2}}, {{3}}...
 */
async function sendTemplate(to, templateName, languageCode, params) {
  return send(
    {
      to,
      type: 'template',
      template: {
        name: templateName,
        language: { policy: 'deterministic', code: languageCode || 'en' },
        components: params && params.length
          ? [
              {
                type: 'body',
                parameters: params.map((value) => ({
                  type: 'text',
                  text: String(value).slice(0, 1024),
                })),
              },
            ]
          : [],
      },
    },
    'sendTemplate'
  );
}

/**
 * Downloads an inbound file (payment screenshot, voice note).
 *
 * Two steps, both needing the token:
 *   1. GET /{MEDIA_ID}   -> { url, mime_type, file_size, ... }
 *   2. GET that url      -> the bytes
 *
 * The url is short lived, so it is fetched immediately and never stored.
 */
async function downloadMedia(mediaId) {
  if (!mediaId) return { ok: false, error: 'no media id given' };

  try {
    const active = await getMetaConfig();
    if (!active.accessToken) return { ok: false, error: 'WhatsApp access token is missing' };

    const meta = await http.get(graph(mediaId), { headers: authHeader(active.accessToken) });
    const url = meta.data && meta.data.url;
    if (!url) return { ok: false, error: 'media lookup returned no url' };

    const file = await http.get(url, {
      responseType: 'arraybuffer',
      headers: authHeader(active.accessToken),
    });
    return {
      ok: true,
      buffer: Buffer.from(file.data),
      mimeType: meta.data.mime_type || 'application/octet-stream',
      sha256: meta.data.sha256 || null,
    };
  } catch (err) {
    const reason = describeError(err);
    console.error(`[meta] downloadMedia ${mediaId} failed: ${reason}`);
    return { ok: false, error: reason };
  }
}

/**
 * Looks up the phone numbers on the WhatsApp Business Account.
 * Used by `npm run whoami` and the dashboard so the Phone Number ID
 * never has to be hunted for by hand in the Meta dashboard.
 */
async function listPhoneNumbers(wabaId, accessTokenOverride) {
  try {
    const active = await getMetaConfig();
    const targetWaba = String(wabaId || active.wabaId || '').trim();
    const token = String(accessTokenOverride || active.accessToken || '').trim();
    if (!targetWaba || !token) {
      return { ok: false, error: 'WABA ID and Access Token are required to list numbers' };
    }
    const res = await http.get(graph(`${targetWaba}/phone_numbers`), {
      params: { fields: 'id,display_phone_number,verified_name,quality_rating' },
      headers: authHeader(token),
    });
    return { ok: true, data: res.data.data || [] };
  } catch (err) {
    return { ok: false, error: describeError(err) };
  }
}

module.exports = {
  getMetaConfig,
  sendText,
  sendList,
  sendButtons,
  sendAudioById,
  sendImageByUrl,
  sendTemplate,
  uploadMedia,
  downloadMedia,
  listPhoneNumbers,
};
