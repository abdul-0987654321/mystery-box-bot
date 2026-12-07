'use strict';

/**
 * The owner's dashboard: add and remove boxes, approve or reject
 * payments, see the sales history.
 *
 * Login is a single shared password (DASHBOARD_PASSWORD) held in a
 * signed cookie. That is the right weight for one owner; if he ever
 * needs separate staff logins, replace this file with real accounts.
 */

const crypto = require('crypto');
const express = require('express');
const path = require('path');
const { config } = require('../config');
const store = require('../bot/store');
const flow = require('../bot/flow');
const T = require('../bot/text');
const wa = require('../meta/client');
const { isExpired } = require('../expiry');

const router = express.Router();

const COOKIE = 'mb_session';
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function signToken(expiresAt) {
  const payload = String(expiresAt);
  const sig = crypto
    .createHmac('sha256', config.dashboard.sessionSecret)
    .update(payload)
    .digest('hex');
  return `${payload}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return false;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return false;

  const expected = crypto
    .createHmac('sha256', config.dashboard.sessionSecret)
    .update(payload)
    .digest('hex');

  // Fixed-time compare so the signature cannot be guessed byte by byte.
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;

  return Number(payload) > Date.now();
}

function requireAuth(req, res, next) {
  if (verifyToken(req.cookies[COOKIE])) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'not logged in' });
  return res.redirect('/dashboard/login');
}

// ------------------------------------------------------------------- login

router.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

router.post('/login', (req, res) => {
  const given = String((req.body && req.body.password) || '');
  const real = config.dashboard.password;

  const a = Buffer.from(given.padEnd(64).slice(0, 64));
  const b = Buffer.from(real.padEnd(64).slice(0, 64));
  const ok = given.length > 0 && crypto.timingSafeEqual(a, b);

  if (!ok) {
    console.warn('[dashboard] failed login from', req.ip);
    return res.status(401).json({ error: 'Wrong password' });
  }

  const expiresAt = Date.now() + MAX_AGE_MS;
  res.cookie(COOKIE, signToken(expiresAt), {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.publicUrl.startsWith('https'),
    maxAge: MAX_AGE_MS,
  });
  res.json({ ok: true });
});

router.post('/logout', (req, res) => {
  res.clearCookie(COOKIE);
  res.json({ ok: true });
});

// -------------------------------------------------------------------- page

router.get('/', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// --------------------------------------------------------------------- API

router.use('/api', requireAuth);

router.get('/api/summary', async (req, res, next) => {
  try {
    res.json(await store.dailySummary());
  } catch (err) {
    next(err);
  }
});

router.get('/api/locations', async (req, res, next) => {
  try {
    res.json(await store.allLocations());
  } catch (err) {
    next(err);
  }
});

router.post('/api/locations', async (req, res, next) => {
  try {
    const { name, area, price, maps_url, preview_maps_url, photo_url } = req.body || {};

    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'Name is required' });
    }
    const amount = Number(price);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Price must be a number above zero' });
    }
    if (!maps_url || !/^https?:\/\//i.test(String(maps_url))) {
      return res.status(400).json({ error: 'Exact maps link must start with http' });
    }
    // Both optional, but a typo here would send customers nowhere.
    for (const [label, value] of [
      ['Public maps link', preview_maps_url],
      ['Photo link', photo_url],
    ]) {
      if (value && String(value).trim() && !/^https?:\/\//i.test(String(value))) {
        return res.status(400).json({ error: `${label} must start with http` });
      }
    }

    const created = await store.createLocation({
      name: String(name).trim(),
      area: area ? String(area).trim() : null,
      price: amount,
      maps_url: String(maps_url).trim(),
      preview_maps_url: preview_maps_url ? String(preview_maps_url).trim() : null,
      photo_url: photo_url ? String(photo_url).trim() : null,
    });

    // Photos uploaded on the form go on straight after it is created.
    const photos = (req.body && req.body.photo_urls) || [];
    if (Array.isArray(photos) && photos.length) {
      const fresh = await store.addLocationPhotos(created.id, photos.slice(0, 10));
      if (fresh) return res.json(fresh);
    }
    res.json(created);
  } catch (err) {
    next(err);
  }
});

router.patch('/api/locations/:id', async (req, res, next) => {
  try {
    const fields = req.body || {};

    // "Make available" has to mean available. Changing only the row
    // leaves whatever is holding the box in place, and the next
    // customer to tap it is told it is taken.
    if (fields.status === 'available' && Object.keys(fields).length === 1) {
      const freed = await store.releaseLocation(Number(req.params.id));
      if (!freed) return res.status(404).json({ error: 'Not found' });
      return res.json(freed);
    }

    const updated = await store.updateLocation(Number(req.params.id), fields);
    if (!updated) return res.status(404).json({ error: 'Not found' });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

router.delete('/api/locations/:id', async (req, res, next) => {
  try {
    const result = await store.deleteLocation(Number(req.params.id));
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.get('/api/orders/pending', async (req, res, next) => {
  try {
    res.json(await store.pendingOrders());
  } catch (err) {
    next(err);
  }
});

router.get('/api/orders', async (req, res, next) => {
  try {
    res.json(await store.recentOrders(100));
  } catch (err) {
    next(err);
  }
});

router.post('/api/orders/:id/approve', async (req, res, next) => {
  try {
    if (isExpired()) {
      return res.status(403).json({
        error: 'Automation stopped after February 2027. WhatsApp messages are disabled.',
      });
    }
    const result = await flow.deliverApproved(Number(req.params.id));
    if (!result.ok) {
      return res.status(409).json({ error: 'This order is no longer awaiting approval' });
    }
    res.json({ ok: true, order: result.order });
  } catch (err) {
    next(err);
  }
});

router.post('/api/orders/:id/reject', async (req, res, next) => {
  try {
    if (isExpired()) {
      return res.status(403).json({
        error: 'Automation stopped after February 2027. WhatsApp messages are disabled.',
      });
    }
    const reason = req.body && req.body.reason ? String(req.body.reason).slice(0, 200) : null;
    const result = await flow.deliverRejected(Number(req.params.id), reason);
    if (!result.ok) {
      return res.status(409).json({ error: 'This order is no longer awaiting approval' });
    }
    res.json({ ok: true, order: result.order });
  } catch (err) {
    next(err);
  }
});

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;

/**
 * Takes an uploaded picture as base64 and returns the link to it.
 *
 * base64 inside JSON rather than a multipart form, so there is no
 * upload library to add and nothing to configure. The browser shrinks
 * each picture before sending, so these arrive small.
 */
router.post('/api/images', async (req, res, next) => {
  try {
    const { data, mime } = req.body || {};
    if (!data) return res.status(400).json({ error: 'No image was sent' });
    if (!IMAGE_TYPES.includes(mime)) {
      return res.status(400).json({ error: 'Only JPG, PNG and WebP pictures can be used' });
    }

    const buffer = Buffer.from(String(data), 'base64');
    if (!buffer.length) return res.status(400).json({ error: 'That picture could not be read' });
    if (buffer.length > MAX_IMAGE_BYTES) {
      return res.status(413).json({ error: 'That picture is too large, keep it under 6MB' });
    }

    const id = await store.saveImage(buffer, mime);
    const base = config.publicUrl || '';
    res.json({ url: `${base}/i/${id}`, id });
  } catch (err) {
    next(err);
  }
});

/** Adds photos to a box without disturbing the ones already on it. */
router.post('/api/locations/:id/photos', async (req, res, next) => {
  try {
    const urls = (req.body && req.body.urls) || [];
    if (!Array.isArray(urls) || !urls.length) {
      return res.status(400).json({ error: 'No photos were sent' });
    }
    for (const u of urls) {
      if (typeof u !== 'string' || !/^https?:\/\//i.test(u)) {
        return res.status(400).json({ error: 'Every photo link must start with http' });
      }
    }
    const updated = await store.addLocationPhotos(Number(req.params.id), urls.slice(0, 10));
    if (!updated) return res.status(404).json({ error: 'That box no longer exists' });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

/**
 * The Inbox: every customer who has ever written in, newest first.
 */
router.get('/api/conversations', async (req, res, next) => {
  try {
    res.json({ conversations: await store.conversationList(100) });
  } catch (err) {
    next(err);
  }
});

/** One full thread, oldest message first. */
router.get('/api/conversations/:waId', async (req, res, next) => {
  try {
    const waId = String(req.params.waId).replace(/[^\d]/g, '');
    if (!waId) return res.status(400).json({ error: 'Not a valid WhatsApp number' });
    res.json({ waId, messages: await store.conversationMessages(waId, 300) });
  } catch (err) {
    next(err);
  }
});

/**
 * Serves an inbound payment screenshot.
 *
 * Meta's media files are not public - fetching one needs the access
 * token, which must never reach the browser. So the dashboard asks for
 * it here and the server fetches it on the owner's behalf.
 *
 * Behind requireAuth, so only the logged-in owner can view receipts.
 */
router.get('/api/media/:id', async (req, res, next) => {
  try {
    const media = await wa.downloadMedia(req.params.id);
    if (!media.ok) {
      return res.status(404).json({ error: 'Could not load this image from WhatsApp' });
    }
    res.set('Cache-Control', 'private, max-age=3600');
    res.type(media.mimeType).send(media.buffer);
  } catch (err) {
    next(err);
  }
});

const SETTING_KEYS = [
  'business_name',
  'payment_details',
  'greeting_audio_url',
  'payment_image_url',
  'alert_numbers',
  'languages',
  'default_language',
  ...T.WORDING_KEYS,
];

router.get('/api/settings', async (req, res, next) => {
  try {
    const out = await store.getSettings(SETTING_KEYS);
    const meta = await wa.getMetaConfig();
    out._wordingMeta = T.WORDING_FIELDS;
    out._meta = {
      activePhoneNumberId: meta.phoneNumberId || '',
      activeWabaId: meta.wabaId || '',
      hasCustomPhoneNumberId: meta.hasCustomPhoneNumberId,
      hasCustomWabaId: meta.hasCustomWabaId,
      hasCustomAccessToken: meta.hasCustomAccessToken,
      hasCustomAppSecret: meta.hasCustomAppSecret,
      hasToken: Boolean(meta.accessToken),
      hasAppSecret: Boolean(meta.appSecret),
      isConfigured: Boolean(meta.accessToken && meta.phoneNumberId),
    };
    res.json(out);
  } catch (err) {
    next(err);
  }
});

router.post('/api/settings', async (req, res, next) => {
  try {
    const allowed = SETTING_KEYS;
    for (const key of allowed) {
      if (req.body && req.body[key] !== undefined) {
        await store.setSetting(key, String(req.body[key]));
      }
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

router.post('/api/meta/numbers', async (req, res, next) => {
  try {
    const { wabaId, accessToken } = req.body || {};
    const meta = await wa.getMetaConfig();
    const list = await wa.listPhoneNumbers(wabaId, accessToken);
    if (!list.ok) {
      return res.status(400).json({ error: list.error || 'Could not load numbers from Meta' });
    }
    res.json({ ok: true, numbers: list.data, activePhoneNumberId: meta.phoneNumberId || '' });
  } catch (err) {
    next(err);
  }
});

router.post('/api/meta/config', async (req, res, next) => {
  try {
    const body = req.body || {};
    if (body.reset === true) {
      await Promise.all([
        store.setSetting('meta_phone_number_id', ''),
        store.setSetting('meta_waba_id', ''),
        store.setSetting('meta_access_token', ''),
        store.setSetting('meta_app_secret', ''),
      ]);
      return res.json({ ok: true });
    }

    if (body.phoneNumberId !== undefined) {
      await store.setSetting('meta_phone_number_id', String(body.phoneNumberId).trim());
    }
    if (body.wabaId !== undefined) {
      await store.setSetting('meta_waba_id', String(body.wabaId).trim());
    }
    if (typeof body.accessToken === 'string' && body.accessToken.trim()) {
      await store.setSetting('meta_access_token', body.accessToken.trim());
    }
    if (typeof body.appSecret === 'string' && body.appSecret.trim()) {
      await store.setSetting('meta_app_secret', body.appSecret.trim());
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
