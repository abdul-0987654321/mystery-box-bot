-- Mystery Box Bot schema
-- One box per location: a row in "locations" IS one box.

CREATE TABLE IF NOT EXISTS locations (
  id            SERIAL PRIMARY KEY,
  name          TEXT        NOT NULL,          -- shown in the menu, e.g. "Saddar Bazaar"
  area          TEXT,                          -- optional extra hint, e.g. "near Metro station"
  price         NUMERIC(12,2) NOT NULL,
  maps_url      TEXT        NOT NULL,          -- exact Google Maps pin, only sent after approval
  status        TEXT        NOT NULL DEFAULT 'available',
                                               -- available | reserved | sold | hidden
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT locations_status_check
    CHECK (status IN ('available', 'reserved', 'sold', 'hidden'))
);

CREATE INDEX IF NOT EXISTS locations_status_idx ON locations (status);

-- A box has TWO pins.
--   preview_maps_url  the rough spot, shown to anyone browsing. It sits a
--                     short walk from the real one, so it tells a customer
--                     which part of town the box is in without giving it away.
--   maps_url          the exact pin. Only ever sent after a payment is approved.
-- photo_url goes out with the exact pin so the customer knows what to look for.
ALTER TABLE locations ADD COLUMN IF NOT EXISTS preview_maps_url TEXT;
ALTER TABLE locations ADD COLUMN IF NOT EXISTS photo_url        TEXT;
-- Several photos per box, newest last. photo_url above is the old
-- single-photo field and is still honoured when this is empty.
ALTER TABLE locations ADD COLUMN IF NOT EXISTS photo_urls JSONB NOT NULL DEFAULT '[]'::jsonb;

-- Pictures the owner uploads from the dashboard.
--
-- They live here rather than on disk because Render's disk is wiped on
-- every deploy, and WhatsApp fetches these by URL, so they have to
-- survive and be reachable without a login.
CREATE TABLE IF NOT EXISTS images (
  id          TEXT PRIMARY KEY,
  mime        TEXT NOT NULL,
  bytes       BYTEA NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS orders (
  id               SERIAL PRIMARY KEY,
  location_id      INTEGER     NOT NULL REFERENCES locations (id) ON DELETE RESTRICT,
  customer_wa      TEXT        NOT NULL,       -- waId, country code without +
  customer_name    TEXT,
  reference_code   TEXT        NOT NULL UNIQUE,
  amount           NUMERIC(12,2) NOT NULL,
  status           TEXT        NOT NULL DEFAULT 'awaiting_payment',
                   -- awaiting_payment | awaiting_approval | approved | rejected | expired
  screenshot_url   TEXT,                       -- Meta media id of the receipt image
  screenshot_hash  TEXT,                       -- stops the same receipt being reused
  reserved_until   TIMESTAMPTZ NOT NULL,
  approved_at      TIMESTAMPTZ,
  rejected_reason  TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT orders_status_check
    CHECK (status IN ('awaiting_payment', 'awaiting_approval', 'approved', 'rejected', 'expired'))
);

CREATE INDEX IF NOT EXISTS orders_status_idx        ON orders (status);
CREATE INDEX IF NOT EXISTS orders_customer_idx      ON orders (customer_wa);
CREATE INDEX IF NOT EXISTS orders_reserved_idx      ON orders (reserved_until)
  WHERE status = 'awaiting_payment';

-- A location can only have ONE OPEN order at a time. This is the
-- database-level guard against two customers buying the same box.
--
-- Approved is deliberately not in here. An approved order is a sale
-- that finished, not a claim on the box, and including it meant a box
-- could never be sold a second time: the old sale blocked every new
-- reservation, Make available could not clear it because the history
-- must be kept, and the box was advertised and then refused forever.
-- Selling twice is already prevented by the box's own status.
DROP INDEX IF EXISTS orders_one_live_per_location;
CREATE UNIQUE INDEX IF NOT EXISTS orders_one_open_per_location
  ON orders (location_id)
  WHERE status IN ('awaiting_payment', 'awaiting_approval');

-- Receipt images can never be reused across orders.
CREATE UNIQUE INDEX IF NOT EXISTS orders_screenshot_hash_unique
  ON orders (screenshot_hash)
  WHERE screenshot_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS conversations (
  wa_id         TEXT        PRIMARY KEY,
  state         TEXT        NOT NULL DEFAULT 'new',
                -- new | browsing | awaiting_payment | awaiting_approval | done
  data          JSONB       NOT NULL DEFAULT '{}'::jsonb,
  last_message  TEXT,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The language this customer writes in, remembered so that the approval
-- message - which the owner triggers hours later from the dashboard -
-- still goes out in the language the customer actually speaks.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS language TEXT;

-- Meta guarantees a webhook is delivered at least once, not exactly
-- once. A slow reply - and a cold Render instance takes close to a
-- minute - makes it retry, and the customer gets every answer twice.
-- Each message id is claimed here before it is acted on.
CREATE TABLE IF NOT EXISTS handled_messages (
  message_id  TEXT PRIMARY KEY,
  seen_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS handled_messages_seen_idx ON handled_messages (seen_at);

-- Free-form settings the client can edit from the dashboard,
-- so changing bank details never needs a redeploy.
CREATE TABLE IF NOT EXISTS settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO settings (key, value) VALUES
  ('payment_details', 'Please set your payment details in the dashboard.'),
  ('greeting_audio_url', ''),
  ('business_name', 'Mystery Box'),
  -- A picture of the account details, sent alongside the payment message.
  ('payment_image_url', ''),
  -- Where the new-payment alert goes. Not the business's own number:
  -- WhatsApp will not deliver a message a number sends to itself.
  ('alert_numbers', ''),
  -- Languages offered on first contact, in English, comma separated.
  -- Empty means do not ask and work it out from what they write.
  ('languages', 'English,Arabic,Urdu'),
  -- Set this and every customer starts in it, with no menu shown.
  ('default_language', ''),
  -- Wording the owner can change without a redeploy. Empty means
  -- "use the built-in text". Placeholders are listed in bot/text.js.
  ('msg_greeting', ''),
  ('msg_welcome_back', ''),
  ('msg_no_boxes', ''),
  ('msg_price_menu_body', ''),
  ('msg_price_menu_fallback', ''),
  ('msg_preview_pins', ''),
  ('msg_menu_body', ''),
  ('msg_menu_fallback', ''),
  ('msg_reserved', ''),
  ('msg_already_reserved', ''),
  ('msg_already_have_order', ''),
  ('msg_payment_info_no_order', ''),
  ('msg_screenshot_received', ''),
  ('msg_screenshot_no_order', ''),
  ('msg_duplicate_screenshot', ''),
  ('msg_approved', ''),
  ('msg_rejected', ''),
  ('msg_expired', ''),
  ('msg_cancelled', ''),
  ('msg_nothing_to_cancel', ''),
  ('msg_thanks', ''),
  ('msg_could_not_hear', ''),
  ('msg_language_prompt', ''),
  ('msg_which_language', ''),
  ('msg_language_set', ''),
  ('msg_help', ''),
  ('msg_generic_fallback', ''),
  ('msg_error_fallback', ''),
  ('msg_btn_price_header', ''),
  ('msg_btn_price', ''),
  ('msg_btn_box_header', ''),
  ('msg_btn_box', ''),
  ('msg_btn_language_header', ''),
  ('msg_btn_language', ''),
  -- WhatsApp Cloud API overrides so the bot number can be switched
  -- from the dashboard without touching Render environment variables.
  ('meta_phone_number_id', ''),
  ('meta_waba_id', ''),
  ('meta_access_token', ''),
  ('meta_app_secret', '')
ON CONFLICT (key) DO NOTHING;

-- Every inbound/outbound message, for debugging and for proof of what was sent.
CREATE TABLE IF NOT EXISTS message_log (
  id          BIGSERIAL PRIMARY KEY,
  wa_id       TEXT,
  direction   TEXT NOT NULL,                   -- in | out
  type        TEXT,
  body        TEXT,
  raw         JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS message_log_wa_idx ON message_log (wa_id, created_at DESC);
