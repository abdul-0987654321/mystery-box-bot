'use strict';

/**
 * All database reads and writes the bot and dashboard need.
 * Keeping them here means the SQL is in one place, not scattered
 * through the conversation logic.
 */

const crypto = require('crypto');
const { query, withTransaction } = require('../db/pool');
const { config } = require('../config');

// ---------------------------------------------------------------- settings

async function getSetting(key, fallback = '') {
  const { rows } = await query('SELECT value FROM settings WHERE key = $1', [key]);
  return rows.length ? rows[0].value : fallback;
}

async function getSettings(keys) {
  if (!Array.isArray(keys) || !keys.length) return {};
  const { rows } = await query('SELECT key, value FROM settings WHERE key = ANY($1)', [keys]);
  const out = {};
  for (const key of keys) out[key] = '';
  for (const row of rows) out[row.key] = row.value;
  return out;
}

async function setSetting(key, value) {
  await query(
    `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = now()`,
    [key, value]
  );
}

// --------------------------------------------------------------- locations

/**
 * Boxes still for sale. Pass a price to get only the boxes at that price,
 * which is what the customer sees after picking a price from the menu.
 */
async function availableLocations(limit = 10, price = null) {
  const where = price === null ? '' : 'AND price = $2';
  const params = price === null ? [limit] : [limit, price];
  const { rows } = await query(
    `SELECT id, name, area, price, maps_url, preview_maps_url, photo_url, photo_urls, status
       FROM locations
      WHERE status = 'available' ${where}
      ORDER BY id
      LIMIT $1`,
    params
  );
  return rows;
}

/**
 * The distinct prices that still have a box behind them, cheapest first.
 * This is the first menu the customer sees: pick a price, then a spot.
 */
async function availablePrices() {
  const { rows } = await query(
    `SELECT price, COUNT(*)::int AS boxes
       FROM locations
      WHERE status = 'available'
      GROUP BY price
      ORDER BY price`
  );
  return rows;
}

async function allLocations() {
  const { rows } = await query(
    `SELECT l.*,
            (SELECT COUNT(*) FROM orders o
              WHERE o.location_id = l.id AND o.status = 'approved') AS sold_count
       FROM locations l
      ORDER BY l.status, l.id`
  );
  return rows;
}

async function getLocation(id) {
  const { rows } = await query('SELECT * FROM locations WHERE id = $1', [id]);
  return rows[0] || null;
}

async function createLocation({ name, area, price, maps_url, preview_maps_url, photo_url }) {
  const { rows } = await query(
    `INSERT INTO locations (name, area, price, maps_url, preview_maps_url, photo_url)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [name, area || null, price, maps_url, preview_maps_url || null, photo_url || null]
  );
  return rows[0];
}

async function updateLocation(id, fields) {
  const allowed = [
    'name', 'area', 'price', 'maps_url', 'preview_maps_url', 'photo_url', 'status',
  ];
  const sets = [];
  const values = [];
  for (const key of allowed) {
    if (fields[key] !== undefined) {
      values.push(fields[key]);
      sets.push(`${key} = $${values.length}`);
    }
  }
  if (!sets.length) return getLocation(id);
  values.push(id);
  const { rows } = await query(
    `UPDATE locations SET ${sets.join(', ')}, updated_at = now()
      WHERE id = $${values.length} RETURNING *`,
    values
  );
  return rows[0] || null;
}

async function deleteLocation(id) {
  // ON DELETE RESTRICT protects any location that already has orders,
  // so hide it instead of losing the sales history.
  const { rows } = await query(
    `SELECT COUNT(*)::int AS n FROM orders WHERE location_id = $1`,
    [id]
  );
  if (rows[0].n > 0) {
    await updateLocation(id, { status: 'hidden' });
    return { deleted: false, hidden: true };
  }
  await query('DELETE FROM locations WHERE id = $1', [id]);
  return { deleted: true, hidden: false };
}

// ------------------------------------------------------------------ orders

function makeReference() {
  // Short, unambiguous, easy to type into a bank payment note.
  // No 0/O or 1/I so customers cannot mistype it.
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i += 1) {
    out += alphabet[crypto.randomInt(0, alphabet.length)];
  }
  return `MB-${out}`;
}

/**
 * Reserves a box for a customer.
 *
 * This is the function that stops two people buying the same box.
 * The row is locked with FOR UPDATE, the status is re-checked inside
 * the transaction, and a partial unique index on orders is the final
 * backstop if two requests somehow arrive at the same instant.
 */
/**
 * Puts a box back on sale, properly.
 *
 * Setting the row to available on its own is not enough: an order
 * still holding the box blocks every new reservation, so the box is
 * advertised and then refused, over and over. Whatever is holding it
 * is released first.
 */
async function releaseLocation(id) {
  return withTransaction(async (client) => {
    const { rowCount } = await client.query(
      `UPDATE orders SET status = 'expired', updated_at = now()
        WHERE location_id = $1 AND status IN ('awaiting_payment', 'awaiting_approval')`,
      [id]
    );
    if (rowCount) {
      console.log(`[store] released ${rowCount} live order(s) still holding box #${id}`);
    }

    const { rows } = await client.query(
      `UPDATE locations SET status = 'available', updated_at = now()
        WHERE id = $1 RETURNING *`,
      [id]
    );
    return rows[0] || null;
  });
}

/** The one-live-order-per-box index refusing a second one. */
function isDuplicate(err) {
  return Boolean(
    err &&
      (err.code === '23505' ||
        /duplicate key|orders_one_(live|open)_per_location/i.test(err.message || ''))
  );
}

async function reserveLocation(locationId, waId, customerName) {
  try {
    return await reserveLocationOnce(locationId, waId, customerName);
  } catch (err) {
    // 23505 is the one-live-order-per-box index refusing a second one.
    // It means the box is spoken for even though its row says
    // available - the two can drift apart if orders are edited by
    // hand. Treat it as taken: the customer gets told and is shown
    // the menu again, which is always better than a reply that never
    // arrives because this threw.
    if (isDuplicate(err)) {
      console.warn(`[store] box #${locationId} says available but already has a live order`);

      // Most often the live order is simply one whose fifteen minutes
      // ran out while the box row was put back by hand. Clear those
      // and try once more - the customer gets the box and never knows.
      await expireStaleReservations();
      try {
        return await reserveLocationOnce(locationId, waId, customerName);
      } catch (retryErr) {
        if (!isDuplicate(retryErr)) throw retryErr;
      }

      // Genuinely held by someone else. Correct the box row so the
      // dashboard stops saying available when it is not.
      const { rows } = await query(
        `UPDATE locations SET status = 'reserved', updated_at = now()
          WHERE id = $1 AND status = 'available'
          RETURNING *`,
        [locationId]
      );
      const location =
        rows[0] || (await query('SELECT * FROM locations WHERE id = $1', [locationId])).rows[0];
      return { ok: false, reason: 'taken', location: location || { name: 'that box' } };
    }
    throw err;
  }
}

async function reserveLocationOnce(locationId, waId, customerName) {
  return withTransaction(async (client) => {
    const { rows: locks } = await client.query(
      `SELECT * FROM locations WHERE id = $1 FOR UPDATE`,
      [locationId]
    );
    const location = locks[0];
    if (!location) return { ok: false, reason: 'not_found' };
    if (location.status !== 'available') return { ok: false, reason: 'taken', location };

    const reference = makeReference();
    const reservedUntil = new Date(Date.now() + config.reservationMinutes * 60 * 1000);

    const { rows: orderRows } = await client.query(
      `INSERT INTO orders
         (location_id, customer_wa, customer_name, reference_code, amount, status, reserved_until)
       VALUES ($1, $2, $3, $4, $5, 'awaiting_payment', $6)
       RETURNING *`,
      [locationId, waId, customerName || null, reference, location.price, reservedUntil]
    );

    await client.query(
      `UPDATE locations SET status = 'reserved', updated_at = now() WHERE id = $1`,
      [locationId]
    );

    return { ok: true, order: orderRows[0], location };
  });
}

/** The customer's one live order, if any. */
async function liveOrderFor(waId) {
  const { rows } = await query(
    `SELECT o.*, l.name AS location_name, l.area AS location_area, l.maps_url
       FROM orders o
       JOIN locations l ON l.id = o.location_id
      WHERE o.customer_wa = $1
        AND o.status IN ('awaiting_payment', 'awaiting_approval')
      ORDER BY o.created_at DESC
      LIMIT 1`,
    [waId]
  );
  return rows[0] || null;
}

async function attachScreenshot(orderId, { url, hash }) {
  try {
    const { rows } = await query(
      `UPDATE orders
          SET screenshot_url = $2,
              screenshot_hash = $3,
              status = 'awaiting_approval',
              updated_at = now()
        WHERE id = $1
        RETURNING *`,
      [orderId, url || null, hash || null]
    );
    return { ok: true, order: rows[0] };
  } catch (err) {
    // The unique index on screenshot_hash fired: this exact image
    // has already been used to claim another box.
    if (err.code === '23505') return { ok: false, reason: 'duplicate' };
    throw err;
  }
}

async function pendingOrders() {
  const { rows } = await query(
    `SELECT o.*, l.name AS location_name, l.area AS location_area
       FROM orders o
       JOIN locations l ON l.id = o.location_id
      WHERE o.status = 'awaiting_approval'
      ORDER BY o.updated_at ASC`
  );
  return rows;
}

async function recentOrders(limit = 50) {
  const { rows } = await query(
    `SELECT o.*, l.name AS location_name
       FROM orders o
       JOIN locations l ON l.id = o.location_id
      ORDER BY o.created_at DESC
      LIMIT $1`,
    [limit]
  );
  return rows;
}

async function getOrder(id) {
  const { rows } = await query(
    `SELECT o.*, l.name AS location_name, l.area AS location_area, l.maps_url
       FROM orders o
       JOIN locations l ON l.id = o.location_id
      WHERE o.id = $1`,
    [id]
  );
  return rows[0] || null;
}

async function approveOrder(id) {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE orders SET status = 'approved', approved_at = now(), updated_at = now()
        WHERE id = $1 AND status = 'awaiting_approval'
        RETURNING *`,
      [id]
    );
    if (!rows.length) return { ok: false, reason: 'not_pending' };

    await client.query(
      `UPDATE locations SET status = 'sold', updated_at = now() WHERE id = $1`,
      [rows[0].location_id]
    );

    const { rows: locs } = await client.query('SELECT * FROM locations WHERE id = $1', [
      rows[0].location_id,
    ]);
    return { ok: true, order: rows[0], location: locs[0] };
  });
}

async function rejectOrder(id, reason) {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE orders
          SET status = 'rejected', rejected_reason = $2, updated_at = now()
        WHERE id = $1 AND status IN ('awaiting_approval', 'awaiting_payment')
        RETURNING *`,
      [id, reason || null]
    );
    if (!rows.length) return { ok: false, reason: 'not_pending' };

    // Put the box back on the menu.
    await client.query(
      `UPDATE locations SET status = 'available', updated_at = now() WHERE id = $1`,
      [rows[0].location_id]
    );
    return { ok: true, order: rows[0] };
  });
}

/**
 * Stores an uploaded picture and returns the id it is served under.
 *
 * Ids are random rather than sequential: the serving route has no
 * login on it, because WhatsApp has to be able to fetch the file, so
 * the id is the only thing keeping it from being walked through.
 */
async function saveImage(buffer, mime) {
  const id = crypto.randomBytes(16).toString('hex');
  await query('INSERT INTO images (id, mime, bytes) VALUES ($1, $2, $3)', [id, mime, buffer]);
  return id;
}

async function getImage(id) {
  const { rows } = await query('SELECT mime, bytes FROM images WHERE id = $1', [id]);
  return rows[0] || null;
}

/** Appends photos to a box, keeping the ones already there. */
async function addLocationPhotos(id, urls) {
  const { rows } = await query(
    `UPDATE locations
        SET photo_urls = photo_urls || $2::jsonb, updated_at = now()
      WHERE id = $1
      RETURNING *`,
    [id, JSON.stringify(urls)]
  );
  return rows[0] || null;
}

/** Every photo on a box, old single field included. */
function photosOf(location) {
  const many = Array.isArray(location.photo_urls) ? location.photo_urls : [];
  const all = many.filter((u) => typeof u === 'string' && u.trim());
  if (!all.length && location.photo_url) all.push(location.photo_url);
  return all;
}

/**
 * Lets a customer give up the box they are holding, so they can pick a
 * different one instead of waiting out the reservation.
 */
async function cancelOwnOrder(waId) {
  const live = await liveOrderFor(waId);
  if (!live) return { ok: false, reason: 'no_order' };

  const result = await rejectOrder(live.id, 'cancelled by the customer');
  if (!result.ok) return result;

  return { ok: true, order: result.order, location: { name: live.location_name } };
}

/**
 * Releases boxes whose reservation ran out without a payment screenshot.
 * Returns the expired orders so the customer can be told.
 */
async function expireStaleReservations() {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE orders
          SET status = 'expired', updated_at = now()
        WHERE status = 'awaiting_payment'
          AND reserved_until < now()
        RETURNING *`
    );
    if (!rows.length) return [];

    const ids = rows.map((r) => r.location_id);
    await client.query(
      `UPDATE locations SET status = 'available', updated_at = now()
        WHERE id = ANY($1::int[]) AND status = 'reserved'`,
      [ids]
    );

    const { rows: locs } = await client.query(
      `SELECT id, name FROM locations WHERE id = ANY($1::int[])`,
      [ids]
    );
    const byId = new Map(locs.map((l) => [l.id, l]));

    return rows.map((order) => ({ order, location: byId.get(order.location_id) }));
  });
}

// ----------------------------------------------------------- conversations

async function getConversation(waId) {
  const { rows } = await query('SELECT * FROM conversations WHERE wa_id = $1', [waId]);
  return rows[0] || { wa_id: waId, state: 'new', data: {} };
}

async function saveConversation(waId, state, data, lastMessage) {
  await query(
    `INSERT INTO conversations (wa_id, state, data, last_message, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (wa_id) DO UPDATE
       SET state = $2, data = $3, last_message = $4, updated_at = now()`,
    [waId, state, data || {}, (lastMessage || '').slice(0, 500)]
  );
}

// ------------------------------------------------------------------- stats

/**
 * Claims a webhook message id, returning false if it was already taken.
 *
 * Meta retries anything it thinks failed, so the same message can arrive
 * two or three times. Whoever inserts the row first does the work; the
 * rest return false and are dropped. The insert is atomic, so two copies
 * arriving at the same moment cannot both win.
 *
 * Without a message id we have nothing to compare, so it is allowed
 * through rather than silently dropped.
 */
async function claimMessage(messageId) {
  if (!messageId) return true;
  try {
    const { rows } = await query(
      `INSERT INTO handled_messages (message_id) VALUES ($1)
       ON CONFLICT (message_id) DO NOTHING
       RETURNING message_id`,
      [messageId]
    );
    return rows.length > 0;
  } catch (err) {
    // A failure here must not silence the bot - better a rare double
    // reply than no reply at all.
    console.error('[store] could not claim message id:', err.message);
    return true;
  }
}

/** Keeps the dedupe table from growing forever. */
async function forgetOldMessages(days = 3) {
  await query(`DELETE FROM handled_messages WHERE seen_at < now() - ($1 || ' days')::interval`, [
    String(days),
  ]);
}

/** Remembers which language this customer writes in. */
async function rememberLanguage(waId, language) {
  if (!language) return;
  await query(
    `INSERT INTO conversations (wa_id, language) VALUES ($1, $2)
     ON CONFLICT (wa_id) DO UPDATE SET language = EXCLUDED.language`,
    [waId, language]
  );
}

/** Has this customer's language been settled yet? */
async function languageChosen(waId) {
  const { rows } = await query('SELECT language FROM conversations WHERE wa_id = $1', [waId]);
  return Boolean(rows[0] && rows[0].language);
}

/** What language to answer this customer in. English when unknown. */
async function conversationLanguage(waId) {
  const { rows } = await query('SELECT language FROM conversations WHERE wa_id = $1', [waId]);
  return (rows[0] && rows[0].language) || 'English';
}

async function dailySummary() {
  const { rows } = await query(
    `SELECT
        COUNT(*) FILTER (WHERE status = 'approved' AND approved_at::date = current_date)        AS sold_today,
        COALESCE(SUM(amount) FILTER (WHERE status = 'approved' AND approved_at::date = current_date), 0) AS revenue_today,
        COUNT(*) FILTER (WHERE status = 'approved')                                            AS sold_total,
        COALESCE(SUM(amount) FILTER (WHERE status = 'approved'), 0)                            AS revenue_total,
        COUNT(*) FILTER (WHERE status = 'awaiting_approval')                                   AS pending,
        COUNT(*) FILTER (WHERE status = 'awaiting_payment')                                    AS reserved
      FROM orders`
  );
  const { rows: locRows } = await query(
    `SELECT COUNT(*) FILTER (WHERE status = 'available') AS available FROM locations`
  );
  return { ...rows[0], ...locRows[0] };
}

// --------------------------------------------------------------- debug log

async function logMessage({ waId, direction, type, body, raw }) {
  try {
    await query(
      `INSERT INTO message_log (wa_id, direction, type, body, raw)
       VALUES ($1, $2, $3, $4, $5)`,
      [waId || null, direction, type || null, (body || '').slice(0, 2000), raw || null]
    );
  } catch (err) {
    // Logging must never break the conversation.
    console.warn('[store] message log failed:', err.message);
  }
}

/**
 * Writes what a voice note actually said back onto its log row, so the
 * Inbox shows the words instead of "[audio]".
 *
 * Matched on Meta's own message id, which is kept inside raw.
 */
async function attachTranscript(waId, messageId, text) {
  if (!messageId || !text) return;
  try {
    await query(
      `UPDATE message_log
          SET body = $3
        WHERE wa_id = $1 AND raw->>'id' = $2`,
      [waId, messageId, String(text).slice(0, 2000)]
    );
  } catch (err) {
    console.warn('[store] transcript update failed:', err.message);
  }
}

/**
 * One row per customer for the Inbox list: who they are, what they last
 * said, and how many messages are in the thread.
 *
 * The name comes from their most recent order, because that is the only
 * place WhatsApp gives us a profile name we have stored.
 */
async function conversationList(limit = 100) {
  const { rows } = await query(
    `SELECT m.wa_id,
            MAX(m.created_at)                                   AS last_at,
            COUNT(*)                                            AS message_count,
            (SELECT body FROM message_log x
              WHERE x.wa_id = m.wa_id
              ORDER BY x.created_at DESC LIMIT 1)               AS last_body,
            (SELECT direction FROM message_log x
              WHERE x.wa_id = m.wa_id
              ORDER BY x.created_at DESC LIMIT 1)               AS last_direction,
            (SELECT customer_name FROM orders o
              WHERE o.customer_wa = m.wa_id AND o.customer_name IS NOT NULL
              ORDER BY o.created_at DESC LIMIT 1)               AS customer_name,
            (SELECT state FROM conversations c WHERE c.wa_id = m.wa_id) AS state
       FROM message_log m
      WHERE m.wa_id IS NOT NULL
      GROUP BY m.wa_id
      ORDER BY last_at DESC
      LIMIT $1`,
    [limit]
  );
  return rows;
}

/** The full thread with one customer, oldest first, as it reads on a phone. */
async function conversationMessages(waId, limit = 300) {
  const { rows } = await query(
    `SELECT id, direction, type, body, raw, created_at
       FROM message_log
      WHERE wa_id = $1
      ORDER BY created_at ASC
      LIMIT $2`,
    [waId, limit]
  );

  // Pull the media id out so the dashboard can show the actual image
  // through our own /api/media proxy.
  return rows.map((r) => {
    let mediaId = null;
    if (r.raw && typeof r.raw === 'object') {
      const r2 = r.raw;
      mediaId =
        r2.mediaId ||
        (r2.image && r2.image.id) ||
        (r2.document && r2.document.id) ||
        (r2.audio && r2.audio.id) ||
        null;
    }
    return {
      id: r.id,
      direction: r.direction,
      type: r.type,
      body: r.body,
      mediaId,
      createdAt: r.created_at,
    };
  });
}

module.exports = {
  getSetting,
  getSettings,
  setSetting,
  availableLocations,
  saveImage,
  getImage,
  addLocationPhotos,
  photosOf,
  availablePrices,
  allLocations,
  getLocation,
  createLocation,
  updateLocation,
  releaseLocation,
  deleteLocation,
  reserveLocation,
  liveOrderFor,
  attachScreenshot,
  pendingOrders,
  recentOrders,
  getOrder,
  approveOrder,
  rejectOrder,
  cancelOwnOrder,
  expireStaleReservations,
  getConversation,
  saveConversation,
  rememberLanguage,
  conversationLanguage,
  languageChosen,
  claimMessage,
  forgetOldMessages,
  dailySummary,
  logMessage,
  attachTranscript,
  conversationList,
  conversationMessages,
  makeReference,
};
