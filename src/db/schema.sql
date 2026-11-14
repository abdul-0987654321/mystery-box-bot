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

CREATE TABLE IF NOT EXISTS orders (
  id               SERIAL PRIMARY KEY,
  location_id      INTEGER     NOT NULL REFERENCES locations (id) ON DELETE RESTRICT,
  customer_wa      TEXT        NOT NULL,       -- waId, country code without +
  customer_name    TEXT,
  reference_code   TEXT        NOT NULL UNIQUE,
  amount           NUMERIC(12,2) NOT NULL,
  status           TEXT        NOT NULL DEFAULT 'awaiting_payment',
                   -- awaiting_payment | awaiting_approval | approved | rejected | expired
  screenshot_url   TEXT,                       -- Wati media url / message id of the receipt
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

-- A location can only have ONE live order at a time. This is the
-- database-level guard against two customers buying the same box.
CREATE UNIQUE INDEX IF NOT EXISTS orders_one_live_per_location
  ON orders (location_id)
  WHERE status IN ('awaiting_payment', 'awaiting_approval', 'approved');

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
  ('business_name', 'Mystery Box')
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
