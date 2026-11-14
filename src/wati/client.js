'use strict';

/**
 * Every call to Wati lives in this file.
 *
 * Wati has two generations of API:
 *   v3     {host}/api/ext/v3/...            - newer, needs a conversationId
 *   legacy {host}/{tenantId}/api/v1/...     - takes the plain whatsapp number
 *
 * The legacy v1 send endpoints are used here because they accept the
 * customer's number directly, which is all the bot ever has.
 *
 * If Wati retires v1 on your account, only this file needs changing.
 */

const axios = require('axios');
const FormData = require('form-data');
const { config } = require('../config');

const http = axios.create({
  timeout: 20000,
  headers: {
    Authorization: `Bearer ${config.wati.token}`,
  },
});

function legacyUrl(pathAfterV1) {
  return `${config.wati.host}/${config.wati.tenantId}/api/v1/${pathAfterV1}`;
}

function describeError(err) {
  if (err.response) {
    return `${err.response.status} ${JSON.stringify(err.response.data).slice(0, 400)}`;
  }
  return err.message;
}

/**
 * Plain text reply. Only works inside the 24 hour window, which is
 * always true when we are replying to a customer who just messaged us.
 */
async function sendText(waId, text) {
  try {
    const res = await http.post(
      legacyUrl(`sendSessionMessage/${encodeURIComponent(waId)}`),
      null,
      { params: { messageText: text } }
    );
    return { ok: true, data: res.data };
  } catch (err) {
    console.error(`[wati] sendText to ${waId} failed: ${describeError(err)}`);
    return { ok: false, error: describeError(err) };
  }
}

/**
 * Sends a file (used for the greeting voice note).
 * `buffer` is the raw audio, `filename` decides how WhatsApp shows it.
 * An .ogg/.opus file is delivered as a real voice note; an .mp3 shows
 * as an audio attachment instead.
 */
async function sendFile(waId, buffer, filename, caption) {
  try {
    const form = new FormData();
    form.append('file', buffer, { filename });
    if (caption) form.append('caption', caption);

    const res = await http.post(
      legacyUrl(`sendSessionFile/${encodeURIComponent(waId)}`),
      form,
      { headers: form.getHeaders() }
    );
    return { ok: true, data: res.data };
  } catch (err) {
    console.error(`[wati] sendFile to ${waId} failed: ${describeError(err)}`);
    return { ok: false, error: describeError(err) };
  }
}

/**
 * Interactive list - the location menu.
 * WhatsApp allows at most 10 rows in a single list, so callers must
 * slice longer lists themselves.
 */
async function sendList(waId, { header, body, buttonText, rows }) {
  try {
    const res = await http.post(
      `${config.wati.host}/${config.wati.tenantId}/api/v2/sendInteractiveListMessage`,
      {
        header: header || '',
        body,
        footer: '',
        buttonText: buttonText || 'View options',
        sections: [{ title: header || 'Options', rows }],
      },
      { params: { whatsappNumber: waId } }
    );
    return { ok: true, data: res.data };
  } catch (err) {
    console.error(`[wati] sendList to ${waId} failed: ${describeError(err)}`);
    return { ok: false, error: describeError(err) };
  }
}

/**
 * Approved template message. This is the ONLY way to message a number
 * that has not written to the bot in the last 24 hours, which is why
 * the owner alert uses it.
 *
 * `params` is an ordered array of strings for {{1}}, {{2}}, {{3}}...
 */
async function sendTemplate(waId, templateName, params) {
  try {
    const res = await http.post(
      legacyUrl('sendTemplateMessage'),
      {
        template_name: templateName,
        broadcast_name: `${templateName}_${Date.now()}`,
        parameters: params.map((value, i) => ({
          name: String(i + 1),
          value: String(value),
        })),
      },
      { params: { whatsappNumber: waId } }
    );
    return { ok: true, data: res.data };
  } catch (err) {
    console.error(`[wati] sendTemplate to ${waId} failed: ${describeError(err)}`);
    return { ok: false, error: describeError(err) };
  }
}

/**
 * Downloads an incoming media file (payment screenshot, voice note).
 *
 * Wati does not publicly document where the media URL sits in the
 * webhook payload, so this takes whatever the webhook gave us and
 * tries the shapes that actually occur:
 *   - a full https URL  -> fetched directly with the bearer token
 *   - a bare file path  -> resolved against the Wati host
 *   - nothing useful    -> falls back to the media-by-message-id route
 */
async function downloadMedia({ url, messageId }) {
  const attempts = [];

  if (url && /^https?:\/\//i.test(url)) {
    attempts.push(url);
  } else if (url) {
    attempts.push(`${config.wati.host}/${config.wati.tenantId}/api/v1/getMedia?fileName=${encodeURIComponent(url)}`);
  }

  if (messageId) {
    attempts.push(legacyUrl(`getMessageMedia/${encodeURIComponent(messageId)}`));
  }

  for (const attempt of attempts) {
    try {
      const res = await http.get(attempt, { responseType: 'arraybuffer' });
      if (res.data && res.data.byteLength > 0) {
        return {
          ok: true,
          buffer: Buffer.from(res.data),
          contentType: res.headers['content-type'] || 'application/octet-stream',
          source: attempt,
        };
      }
    } catch (err) {
      console.warn(`[wati] media fetch failed (${attempt.slice(0, 80)}): ${describeError(err)}`);
    }
  }

  return { ok: false, error: 'could not download media from any known Wati route' };
}

module.exports = {
  sendText,
  sendFile,
  sendList,
  sendTemplate,
  downloadMedia,
};
