'use strict';

/**
 * Receives Meta's webhook and normalises it before handing it to the flow.
 *
 * Set this up once in the Meta app dashboard:
 *   WhatsApp -> Configuration -> Webhook -> Edit
 *   Callback URL: {PUBLIC_URL}/webhook/whatsapp
 *   Verify token: the value of META_VERIFY_TOKEN
 *   then Manage -> subscribe to the "messages" field
 *
 * Meta first sends a GET with hub.challenge to prove you own the URL.
 * After that every event is a POST signed with the app secret.
 */

const crypto = require('crypto');
const express = require('express');
const { config } = require('../config');
const store = require('./store');
const flow = require('./flow');
const T = require('./text');
const wa = require('../meta/client');
const { isExpired } = require('../expiry');

const router = express.Router();

/* ------------------------------------------------------------------ *
 * 1. Verification handshake - Meta calls this once when you save the
 *    webhook. It must answer with the raw challenge value as plain
 *    text, not JSON, or Meta refuses to save it.
 * ------------------------------------------------------------------ */
router.get('/whatsapp', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === config.meta.verifyToken) {
    console.log('[webhook] verification handshake passed');
    return res.status(200).type('text/plain').send(challenge);
  }

  console.warn('[webhook] verification failed - token did not match');
  return res.sendStatus(403);
});

/* ------------------------------------------------------------------ *
 * 2. Signature check. Meta signs the raw body with the app secret.
 *    index.js keeps the untouched bytes on req.rawBody, because
 *    re-serialising the parsed JSON changes them and breaks the hash.
 * ------------------------------------------------------------------ */
function signatureValid(req, appSecret) {
  const header = req.get('X-Hub-Signature-256') || '';
  const [algorithm, received] = header.split('=');

  if (algorithm !== 'sha256' || !received) return false;
  if (!req.rawBody) return false;

  const expected = crypto
    .createHmac('sha256', appSecret)
    .update(req.rawBody)
    .digest('hex');

  const a = Buffer.from(received, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ------------------------------------------------------------------ *
 * 3. Turn Meta's nested payload into the flat shape the flow expects.
 * ------------------------------------------------------------------ */
function normalise(message, contact) {
  const type = message.type || 'unknown';

  const base = {
    waId: String(message.from || '').replace(/\D/g, ''),
    senderName: (contact && contact.profile && contact.profile.name) || null,
    messageId: message.id || null,
    type,
    text: '',
    mediaId: null,
    listReplyId: null,
    listReplyTitle: null,
  };

  switch (type) {
    case 'text':
      base.text = (message.text && message.text.body) || '';
      break;

    case 'image':
      base.mediaId = message.image && message.image.id;
      base.text = (message.image && message.image.caption) || '';
      break;

    case 'document':
      base.mediaId = message.document && message.document.id;
      base.text = (message.document && message.document.caption) || '';
      break;

    case 'audio':
    case 'voice':
      base.mediaId = message.audio && message.audio.id;
      break;

    case 'interactive': {
      const i = message.interactive || {};
      if (i.type === 'list_reply' && i.list_reply) {
        base.listReplyId = i.list_reply.id || null;
        base.listReplyTitle = i.list_reply.title || null;
      } else if (i.type === 'button_reply' && i.button_reply) {
        base.listReplyId = i.button_reply.id || null;
        base.listReplyTitle = i.button_reply.title || null;
      }
      break;
    }

    case 'button':
      base.text = (message.button && message.button.text) || '';
      break;

    default:
      break;
  }

  return base;
}

/* ------------------------------------------------------------------ *
 * 4. The event itself.
 * ------------------------------------------------------------------ */
router.post('/whatsapp', async (req, res) => {
  const meta = await wa.getMetaConfig();

  // Reject anything that is not genuinely from Meta. Without the app
  // secret we cannot check, so say so loudly rather than pretending.
  if (meta.appSecret) {
    if (!signatureValid(req, meta.appSecret)) {
      console.warn('[webhook] rejected: bad or missing signature from', req.ip);
      return res.sendStatus(401);
    }
  } else {
    console.warn('[webhook] accepting unsigned request - META_APP_SECRET is not set');
  }

  // Answer immediately. Meta retries anything slow or failed, which
  // would make the bot reply to the same customer twice.
  res.sendStatus(200);

  if (isExpired()) {
    console.warn('[webhook] service expired after February 2027 - ignoring incoming message');
    return;
  }

  const body = req.body || {};
  if (body.object !== 'whatsapp_business_account') return;

  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      if (change.field !== 'messages') continue;

      const value = change.value || {};

      // Delivery and read receipts for our own outgoing messages.
      // Nothing to do with customers, so skip them.
      if (value.statuses) continue;

      const contacts = value.contacts || [];

      for (const message of value.messages || []) {
        const contact = contacts.find((c) => c.wa_id === message.from) || contacts[0];
        const msg = normalise(message, contact);

        if (!msg.waId) continue;

        try {
          // Meta delivers at least once, so the same message can turn up
          // again. Only the first copy is answered.
          const fresh = await store.claimMessage(msg.messageId);
          if (!fresh) {
            console.log(`[webhook] ignoring repeat delivery of ${msg.messageId}`);
            continue;
          }

          await store.logMessage({
            waId: msg.waId,
            direction: 'in',
            type: msg.type,
            body: msg.text || msg.listReplyTitle || `[${msg.type}]`,
            raw: message,
          });

          if (!meta.accessToken || !meta.phoneNumberId) {
            console.error(
              `[webhook] message from ${msg.waId} but WhatsApp is not configured ` +
              '(META_ACCESS_TOKEN / META_PHONE_NUMBER_ID missing) - cannot reply'
            );
            continue;
          }

          await flow.handleMessage(msg);
        } catch (err) {
          // One bad message must never stop the rest of the batch.
          console.error(`[webhook] handling ${msg.waId} failed:`, err.stack || err.message);

          // And it must never leave the customer staring at nothing.
          // Silence looks like a dead number: they wait, send "?", get
          // nothing again, and give up. A reply at least tells them to
          // try once more.
          try {
            const wa = require('../meta/client');
            let fallbackText =
              'Sorry, something went wrong at our end. Please send that again, ' +
              'or reply *list* to start over.';
            try {
              fallbackText = await T.errorFallback();
            } catch (e) {
              /* database may be down; keep default apology */
            }
            await wa.sendText(msg.waId, fallbackText);
          } catch (tellErr) {
            console.error('[webhook] could not even apologise:', tellErr.message);
          }
        }
      }
    }
  }
});

module.exports = router;
