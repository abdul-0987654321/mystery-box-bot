'use strict';

/**
 * Receives Wati's webhook and normalises it before handing it to the flow.
 *
 * Set this up in Wati: Connectors -> Webhooks -> Add Webhook
 *   URL:    {PUBLIC_URL}/webhook/wati?token={WATI_WEBHOOK_TOKEN}
 *   Status: Enabled
 *   Event:  Message Received
 */

const express = require('express');
const { config } = require('../config');
const store = require('./store');
const flow = require('./flow');

const router = express.Router();

/**
 * Wati documents the top-level fields (waId, text, type, owner, ...) but
 * NOT where a media file's url sits for image and audio messages - it is
 * somewhere inside `data`, whose shape they do not publish.
 *
 * So: look through the likely places, and if none match, log the whole
 * payload once so the exact field can be pinned down from a real message.
 */
function extractMediaUrl(body) {
  const candidates = [
    body.data,
    body.data && body.data.url,
    body.data && body.data.fileUrl,
    body.data && body.data.mediaUrl,
    body.data && body.data.file,
    body.data && body.data.filename,
    body.data && body.data.fileName,
    body.sourceUrl,
    body.mediaUrl,
    body.fileUrl,
  ];

  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

function normalise(body) {
  const type = (body.type || 'text').toLowerCase();

  return {
    waId: String(body.waId || '').replace(/\D/g, ''),
    senderName: body.senderName || null,
    type,
    text: body.text || '',
    whatsappMessageId: body.whatsappMessageId || body.id || null,
    mediaUrl: extractMediaUrl(body),
    // A tapped interactive list row arrives in one of these three.
    listReplyTitle:
      (body.listReply && (body.listReply.title || body.listReply.text)) ||
      (body.interactiveButtonReply && body.interactiveButtonReply.title) ||
      (body.buttonReply && body.buttonReply.text) ||
      null,
  };
}

router.post('/wati', async (req, res) => {
  // Wati has no signing secret, so a shared token in the query string
  // is what stops anyone posting fake customer messages to the bot.
  if (req.query.token !== config.wati.webhookToken) {
    console.warn('[webhook] rejected call with bad token from', req.ip);
    return res.status(401).json({ ok: false });
  }

  // Without Wati credentials the bot can receive but never reply, so
  // say so loudly instead of swallowing the customer's message.
  if (!config.features.wati) {
    console.error(
      '[webhook] message received but WhatsApp is not configured ' +
      '(WATI_API_TOKEN / WATI_TENANT_ID missing) - cannot reply to ' +
      (req.body && req.body.waId ? req.body.waId : 'unknown sender')
    );
    return res.status(503).json({ ok: false, error: 'whatsapp not configured' });
  }

  // Always answer immediately. Wati retries on a slow or failed reply,
  // which would make the bot answer the same customer twice.
  res.status(200).json({ ok: true });

  const body = req.body || {};

  try {
    // Ignore our own outgoing messages, or the bot would reply to itself.
    if (body.owner === true) return;

    // Only act on real inbound messages.
    const event = body.eventType || '';
    if (event && !['message', 'newContactMessageReceived'].includes(event)) return;

    const msg = normalise(body);
    if (!msg.waId) return;

    await store.logMessage({
      waId: msg.waId,
      direction: 'in',
      type: msg.type,
      body: msg.text || `[${msg.type}]`,
      raw: body,
    });

    // One-time aid for pinning down Wati's undocumented media field.
    if (['image', 'audio', 'voice', 'document'].includes(msg.type) && !msg.mediaUrl) {
      console.log(
        '[webhook] media message with no url found. Full payload:',
        JSON.stringify(body)
      );
    }

    await flow.handleMessage(msg);
  } catch (err) {
    console.error('[webhook] handler error:', err.stack || err.message);
  }
});

// Lets you confirm the URL is reachable from a browser before wiring Wati up.
router.get('/wati', (req, res) => {
  if (req.query.token !== config.wati.webhookToken) {
    return res.status(401).send('bad token');
  }
  res.send('Webhook endpoint is live. Point Wati at this same URL using POST.');
});

module.exports = router;
