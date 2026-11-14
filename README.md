# Mystery Box Bot

WhatsApp automation for a mystery box business. A customer messages the
business number, hears a voice note, picks a hidden box location, pays,
sends the receipt, and once the owner approves it the bot sends the exact
Google Maps pin.

Stack: Node.js + Express, Wati (official WhatsApp Business API), OpenAI,
Supabase Postgres. Runs on Render.

---

## How the conversation works

| Step | Customer | Bot |
|------|----------|-----|
| 1 | "hi" (text or voice note, any language) | Voice note greeting, then the list of available boxes |
| 2 | Picks a box | Reserves it for 15 minutes, sends payment details and a unique reference code |
| 3 | Sends the payment screenshot | Confirms receipt, alerts the owner on WhatsApp |
| 4 | — | Owner taps Approve in the dashboard |
| 5 | — | Exact Maps pin sent, box marked sold |

If the customer never pays, the reservation expires after 15 minutes and
the box goes back on the menu automatically.

---

## Setup

### 1. Supabase

1. Create a free project at supabase.com (Singapore region is closest).
2. Project Settings → Database → Connection string → URI.
3. Use the **pooled** connection (port 6543) for Render.

### 2. Wati

1. Connectors → API → **Create API Token**. Tick the contacts,
   conversations and message-template scopes.
2. Note your API host (e.g. `https://live-mt-server.wati.io`) and tenant id.
3. Create the owner alert template: Broadcast → Templates → Add Template,
   category **Utility**, with exactly three variables:

   ```
   New payment received. Customer: {{1}}. Box: {{2}}. Amount: {{3}}.
   Open your dashboard to approve or reject.
   ```

   Meta approval takes 1–2 days. Until it is approved, alerts appear in
   the Render logs instead and the dashboard still works.

### 3. Environment

```bash
cp .env.example .env    # fill in every value
npm install
npm run migrate         # creates the tables
npm start
```

### 4. Render

1. New → Web Service → connect this repo.
2. Build command `npm install`, start command `npm start`.
3. Add every variable from `.env.example` under Environment.
4. Set `PUBLIC_URL` to the Render URL once it is assigned.
5. Run the migration once from the Render shell: `npm run migrate`.

### 5. Point Wati at the bot

Connectors → Webhooks → Add Webhook:

- URL: `https://YOUR-APP.onrender.com/webhook/wati?token=YOUR_WATI_WEBHOOK_TOKEN`
- Status: **Enabled**
- Event: **Message Received**

Open the same URL in a browser first — it should say the endpoint is live.

### 6. Fill in the business details

Open `/dashboard`, log in with `DASHBOARD_PASSWORD`, then:

- **Settings** — business name, payment details, greeting voice note URL
- **Boxes** — add each location with its price and Maps pin

---

## Layout

```
src/
  index.js              Express app, health check, graceful shutdown
  config.js             env loading, fails fast on anything missing
  db/
    schema.sql          tables and the indexes that prevent double-selling
    migrate.js          applies schema.sql, safe to re-run
    pool.js             pg pool + transaction helper
  wati/client.js        every Wati API call lives here
  ai/understand.js      OpenAI intent detection + voice transcription
  bot/
    webhook.js          receives and normalises Wati's webhook
    flow.js             the conversation state machine
    store.js            all SQL
    messages.js         every line the customer sees
  alerts/notify.js      owner alert via approved template
  jobs/
    expireReservations.js   releases unpaid boxes every minute
  dashboard/
    routes.js           login + JSON API
    public/             dashboard and login pages
```

---

## Things worth knowing

**Double-selling is blocked in three places.** The box row is locked with
`SELECT ... FOR UPDATE` during reservation, the status is re-checked inside
the transaction, and a partial unique index on `orders` allows only one
live order per location. Two customers tapping the same box at the same
instant cannot both get it.

**The same receipt cannot be reused.** Every screenshot is hashed with
SHA-256 and the hash has a unique index. Sending a friend's old receipt
is rejected automatically.

**The exact location is only ever sent after approval.** `maps_url` is
never included in the menu or the payment message.

**Owner alerts need an approved template.** WhatsApp only allows free
text to someone who messaged you in the last 24 hours. The owner's number
has not, so the alert must be a template. This is a WhatsApp rule, not a
Wati one.

**Wati's media field is undocumented.** Wati publishes the webhook's
top-level fields but not where an image or audio URL sits inside `data`.
`webhook.js` checks the likely paths and logs the whole payload when none
match, so the first real screenshot pins it down. If the log shows a
different field, add it to `extractMediaUrl`.

**Render's free plan sleeps** after 15 minutes of no traffic and takes
about a minute to wake. A customer messaging at 3am waits that minute for
the greeting. Render's cheapest paid instance removes this.

**Do not use Render's free Postgres** — it is deleted after 30 days.
Supabase is used here for exactly that reason.
