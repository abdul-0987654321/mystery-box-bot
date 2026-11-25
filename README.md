# Mystery Box Bot

WhatsApp automation for a mystery box business. A customer messages the
business number, hears a voice note, picks a hidden box location, pays,
sends the receipt, and once the owner approves it the bot sends the exact
Google Maps pin.

Stack: Node.js + Express, Meta WhatsApp Cloud API (no provider in
between), OpenAI, Supabase Postgres. Runs on Render.

---

## How the conversation works

| Step | Customer | Bot |
|------|----------|-----|
| 1 | "hi" (text or voice note, any language) | Voice note greeting, then the list of available boxes |
| 2 | Taps a box | Reserves it for 15 minutes, sends payment details and a unique reference code |
| 3 | Sends the payment screenshot | Confirms receipt, alerts the owner on WhatsApp |
| 4 | — | Owner taps Approve in the dashboard |
| 5 | — | Exact Maps pin sent, box marked sold |

If the customer never pays, the reservation expires after 15 minutes and
the box goes back on the menu automatically.

---

## Setup

### 1. Supabase

1. Create a free project at supabase.com (Singapore region is closest).
2. Project Settings → Database → Connection string.
3. Use the **Transaction pooler** (port **6543**). The direct connection
   is IPv6 only and Render cannot reach it.
4. Replace `[YOUR-PASSWORD]`, brackets included, with the real password.
   Avoid symbols in the password or they must be URL encoded.

### 2. Meta app

The client does this in their own Meta account:

1. business.facebook.com → Settings → Accounts → WhatsApp accounts,
   confirm the number is listed there.
2. developers.facebook.com → create an app, type **Business**.
3. Add the **WhatsApp** product and connect the existing number.
4. Add a payment method. Without one, sends fail with error 131042.
5. Business Settings → System Users → create one → generate a
   **permanent** token with `whatsapp_business_messaging` and
   `whatsapp_business_management`.

Then collect: access token, WABA ID, App ID, App Secret.

Missing the Phone Number ID? Set `META_ACCESS_TOKEN` and `META_WABA_ID`
and run:

```bash
npm run whoami
```

It prints the `META_PHONE_NUMBER_ID` line ready to paste.

### 3. The owner alert template

In the Meta dashboard → WhatsApp → Message Templates, create one named
`new_payment_alert`, category **Utility**, with exactly three variables:

```
New payment received. Customer: {{1}}. Box: {{2}}. Amount: {{3}}.
Open your dashboard to approve or reject.
```

Approval takes 1–2 days. Until then alerts appear in the Render logs
instead, and the dashboard still works normally.

### 4. Run it

```bash
cp .env.example .env    # fill in every value
npm install
npm start               # the schema is applied automatically on boot
```

### 5. Render

1. New → Web Service → connect this repo.
2. Build command `npm install`, start command `npm start`.
3. Add every variable from `.env.example` under Environment.
4. Set `PUBLIC_URL` to the Render URL once assigned.

There is no migration step. Render's free plan has no Shell tab, so the
schema is applied on every boot instead.

### 6. Point Meta at the bot

Meta dashboard → WhatsApp → Configuration → Webhook → Edit:

- Callback URL: `https://YOUR-APP.onrender.com/webhook/whatsapp`
- Verify token: the value of `META_VERIFY_TOKEN`

Save. Meta sends a one-off GET handshake, which the bot answers
automatically. Then under **Webhook fields**, subscribe to **messages**.

Nothing arrives until that subscription is ticked. This is the step
people forget.

### 7. Fill in the business details

Open `/dashboard`, log in with `DASHBOARD_PASSWORD`, then:

- **Settings** — business name, payment details, greeting voice note URL
- **Boxes** — add each location with its price and Maps pin

---

## Layout

```
src/
  index.js              Express app, health check, graceful shutdown
  config.js             env loading, feature report, fails fast when broken
  db/
    schema.sql          tables and the indexes that prevent double-selling
    migrate.js          applies schema.sql, runs on boot, safe to re-run
    pool.js             pg pool + transaction helper
  meta/client.js        every WhatsApp API call lives here
  ai/understand.js      OpenAI intent detection + voice transcription
  bot/
    webhook.js          verification handshake, signature check, payload parsing
    flow.js             the conversation state machine
    store.js            all SQL
    messages.js         every line the customer sees
  alerts/notify.js      owner alert via approved template
  jobs/
    expireReservations.js   releases unpaid boxes every minute
  dashboard/
    routes.js           login, JSON API, screenshot proxy
    public/             dashboard and login pages
  tools/whoami.js       prints the Phone Number ID from the WABA ID
```

---

## Things worth knowing

**Double-selling is blocked in three places.** The box row is locked with
`SELECT ... FOR UPDATE` during reservation, the status is re-checked
inside the transaction, and a partial unique index on `orders` allows
only one live order per location. Two customers tapping the same box at
the same instant cannot both get it.

**The same receipt cannot be reused.** Every screenshot is hashed with
SHA-256 and the hash has a unique index. Sending a friend's old receipt
is rejected automatically.

**The exact location is only ever sent after approval.** `maps_url` is
never included in the menu or the payment message.

**Menu taps carry the real location id.** Each interactive list row has
`id: "loc_<id>"`, so when a customer taps one the bot knows exactly which
box was chosen. No text matching and no AI guessing on the step where a
mistake would cost money.

**Webhooks are signature checked.** Every POST from Meta carries
`X-Hub-Signature-256`, an HMAC of the raw body keyed with the app secret.
`index.js` keeps the untouched bytes on `req.rawBody` because
re-serialising the JSON would change them and break the hash. Without
`META_APP_SECRET` the bot still runs but logs a warning on every request.

**Screenshots are proxied, not linked.** Meta media URLs need the access
token, which must never reach a browser, so the dashboard loads receipts
through `/dashboard/api/media/:id` behind the login.

**Owner alerts need an approved template.** WhatsApp only allows free
text to someone who messaged you in the last 24 hours. The owner's number
has not, so the alert must be a template. This is a WhatsApp rule.

**Service messages are billable.** Since 1 October 2026 Meta charges for
service messages, though the first 1,000 per month per number are still
free. Most of this bot's traffic is service messages, because the
customer always writes first.

**Render's free plan sleeps** after 15 minutes of no traffic and takes
about a minute to wake. A customer messaging at 3am waits that minute for
the greeting. Render's cheapest paid instance removes this.

**Do not use Render's free Postgres** — it is deleted after 30 days.
Supabase is used here for exactly that reason.
