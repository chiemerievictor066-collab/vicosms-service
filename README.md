# Vico SMS v2.1 (merged build)

This package merges the v1.5 site (Naira/Dollar switch, SMS + email OTP, test/real tokens, per-country pricing) with the v2.0 developer platform administration (account suspend/reactivate, monthly quotas, key rotation, security events, audit log) and adds **admin messaging**.

## What is new in v2.1
- **Admin messaging**: open `/admin.html`, sign in with `ADMIN_TOKEN`, then use the **Send messages** tab. Choose a title and message, pick the audience (all users, a plan, active/suspended accounts, or specific emails), preview how many accounts will receive it, and send.
  - Delivery: always to each user's **From Vico** inbox in their dashboard (with an unread badge). Optionally also by **email** (needs `RESEND_API_KEY`) and by **browser push** to the browser the user registered on their own account (needs VAPID keys). Push never goes to a customer's end-user browsers.
  - Email goes out in the background about two per second to respect provider limits. The Sent messages table shows read counts and email/push totals.
  - Endpoints (header `X-Admin-Token`): `POST /api/admin/messages/preview`, `POST /api/admin/messages`, `GET /api/admin/messages`. Users read their inbox with `GET /api/notifications` and `POST /api/notifications/read` (logged-in session). Each send is written to `admin_audit_logs`.
  - Limits: title 120 characters, message 2,000 characters, up to 5,000 accounts per send (500 when choosing by email).
- **Email OTP price: $0.0002 per message, the same in every country** (about ₦0.30 at ₦1,500/$). Change with `EMAIL_PRICE_USD`. The home page, pricing page and wallet charges all follow it.
- Merge notes: suspended accounts and accounts over their monthly quota are now also blocked on the `/v1/...` token routes (OTP and security), not only the `/api/...` key routes. Webhook retries that cannot run no longer stay stuck on "retrying". Production startup now says clearly when `SESSION_SECRET` or `ADMIN_TOKEN` is missing. `npm run vapid` now works (`generate-vapid.js` was missing from both builds).
- New tables `admin_messages` and `user_notifications` are created automatically at startup. No new npm packages: run `npm install` as usual.

OTP codes and messages delivered as **browser / web-app push notifications**. This is NOT phone-number SMS: the recipient's browser must have subscribed first.

## What changed in v1.2
- FIX: dashboard never showed your API key (it was missing from /api/me).
- FIX: OTP limit was 5 per whole project per 10 min. Now 5 per recipient + 60 per project (OTP_PROJECT_LIMIT).
- FIX: sessions broke behind Render's proxy (trust proxy added).
- FIX: if the trial browser unsubscribed, the free trial was locked forever. Slot is now freed.
- FIX: customer websites on other domains were blocked by CORS; added, plus public sdk.js.
- FIX: OTP push now expires with the code (5 min) and is high priority; new code cancels the older one; old OTP records are pruned by time, not by count.
- NEW: per-country pricing (rates.json, Infobip price minus DISCOUNT_PERCENT), public /pricing.html, wallet in ₦ charged per message.
- NEW: Paystack wallet top-up with webhook + verification (no double credit, amount checked).
- NEW: brand/country/purpose fields on OTP request, rate limits on login/register/subscribe.

## Pricing
rates.json holds Infobip's USD price per country. Vico price = Infobip - 5% (0.0037 -> 0.0035). Fill it in bulk from a CSV (columns: iso code, name, price):
    npm run import-rates infobip-prices.csv            (add --multiplier 1.08 if the CSV is in EUR)
Then restart, or POST /api/admin/reload-rates with header X-Admin-Token. Countries not listed use FALLBACK_PRICE_USD.

## Database (Neon for testing, Oracle for production)
Any PostgreSQL works. Tables are created automatically on first start, so there is nothing to import. Only DATABASE_URL changes between environments:
- Testing (Neon + Render): the Neon connection string.
- Production (Oracle server): `postgresql://vico:PASSWORD@localhost:5432/vico`

Install PostgreSQL on the Oracle server (Ubuntu):
    sudo apt update && sudo apt install -y postgresql
    sudo -u postgres psql -c "CREATE USER vico WITH PASSWORD 'YOUR_PASSWORD';"
    sudo -u postgres psql -c "CREATE DATABASE vico OWNER vico;"
Keep PostgreSQL private (do not open port 5432 in the Oracle firewall). Only the app on the same server connects to it.
Back up daily: `pg_dump -U vico -h localhost vico > vico-backup.sql`
Move Neon data to Oracle later (optional): `pg_dump "NEON_URL" --no-owner > neon.sql` then `psql "ORACLE_URL" < neon.sql`

## Go live
Environment variables: NODE_ENV=production, BASE_URL, SESSION_SECRET, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT, ADMIN_TOKEN, USD_NGN_RATE, PAYSTACK_SECRET_KEY, DATABASE_URL.
Generate VAPID keys once with `npm run vapid` and never change them (changing them breaks every existing subscription).
Paystack webhook URL: https://YOUR-VICO-URL/api/paystack/webhook

## Connect a website
1. Host /vico-sw.js on the website with: importScripts("https://YOUR-VICO-URL/sw.js");
2. Add <script src="https://YOUR-VICO-URL/sdk.js"></script>, call Vico.subscribe({projectId}) from a button click, store the returned subscriptionId.
3. From the website's server: POST /api/otp/request, then POST /api/otp/verify (header X-Vico-API-Key). Examples are on the dashboard.

## v1.4: tokens, SMS + email OTP, chat, security tools
- NEW: free **test token** per country (valid 7 days, sends only to your test number/email). After expiry the API answers 402 "Your test OTP has expired. Proceed to payment to get a real-time token." and the dashboard shows Pay.
- NEW: **real token** (all countries) needs a funded wallet (REAL_TOKEN_MIN_NGN, default 1000). Each OTP is charged from the wallet.
- NEW: **Vico OTP URL** `BASE_URL/v1/otp` shown on Connect website and Services pages. Endpoints: `/v1/otp/send` (channel sms|email), `/v1/otp/verify`, `/v1/security/*`. Auth: `X-Vico-Token` (or `X-Vico-API-Key`).
- rates.json holds your price table as `usdPer100` (price per 100 OTP). One OTP costs usdPer100 / 100. Countries without a price use FALLBACK_PRICE_USD.
- Delivery providers (env vars): SMS via Infobip (INFOBIP_BASE_URL, INFOBIP_API_KEY, SMS_SENDER_ID), email via Resend (RESEND_API_KEY, MAIL_FROM). Without them, test sends are simulated and live sends return 503.

## Vico Developer Services (initial foundation)

The dashboard now includes a **Developer services** area. It adds:
- A service catalogue for Vico Security, Webhooks, Chat, QR, Email, AI and Cloud Storage.
- Customer-owned HTTPS webhook registration and deletion. The signing secret is shown once when created; store it securely.
- A basic project-isolated chat message API:
  - `POST /api/developer/chat` with `roomId`, `sender`, and `message`.
  - `GET /api/developer/chat/:roomId`.
  - Authenticate both endpoints with `X-Vico-API-Key` from the customer's server.

The new database tables are created automatically by `db.init()` on startup. No SMS gateway, email provider, AI provider, or storage provider is connected by this initial update. Email, AI and cloud storage show as requiring provider setup. Webhook endpoints can be registered now, but event delivery/signature verification still needs to be implemented before treating webhooks as production-ready. The chat API is a storage/API foundation, not yet a complete live-chat widget.

No new paid provider is required just to deploy these code changes. Your existing PostgreSQL database and hosting still need to be available. External provider usage may cost money when those integrations are enabled.


## Vico Developer Platform v1.4 stage

New APIs:
- `POST /api/developer/qr` (API key): `{ "value":"https://example.com", "format":"png" }`; returns a PNG data URL, or `format:"svg"` returns SVG markup.
- `GET /api/developer/usage?days=30` (dashboard session): service totals and daily action counts.
- `GET /api/developer/webhook-deliveries?limit=30` (dashboard session): delivery log.
- `POST /api/developer/webhooks/:id/retry` (dashboard session): manually retry a failed delivery.
- Chat history now accepts `?limit=50&before=<ISO timestamp>` for pagination. New messages emit `chat.message.created` webhooks.

Webhook event delivery signs the exact JSON request body with HMAC-SHA256 and sends `X-Vico-Signature: sha256=<hex>`, `X-Vico-Event`, and `X-Vico-Delivery`. A successful 2xx response is marked delivered; non-2xx/network errors are logged. Delivery attempts and response excerpts are retained in `webhook_deliveries`.

Monthly subscription checkout:
- Choose your own monthly prices, create matching monthly plans in Paystack, and configure their amounts in kobo with `VICO_STARTER_AMOUNT_KOBO`, `VICO_GROWTH_AMOUNT_KOBO`, and `VICO_SCALE_AMOUNT_KOBO`.
- Set `PAYSTACK_STARTER_PLAN`, `PAYSTACK_GROWTH_PLAN`, and `PAYSTACK_SCALE_PLAN` to their matching Paystack plan codes. A plan remains disabled until both amount and plan code are configured.
- Keep `PAYSTACK_SECRET_KEY` configured and point Paystack webhooks to `/api/paystack/webhook`. Subscription lifecycle events update local status.

Install dependencies with `npm install` after deploying this version. Existing database tables are upgraded automatically by startup migrations. Subscription billing should be tested in Paystack test mode before live mode.

## v1.5: merged site, Naira/Dollar, per-OTP pricing
- Developer-stage build (webhooks, chat, QR, usage, subscriptions) and the v1.4 token/OTP build are now ONE site. Chat lives at `/api/developer/chat`; OTP and security calls at `/v1/...` also feed usage totals and `otp.sent` / `otp.verified` webhooks.
- **Vico SMS preferred currency**: Naira / Dollar switch on the home page (and in every header). It applies to all pages, is remembered in the browser and saved to the account (`users.currency`). Amounts are marked `data-ngn` / `data-usd` and shown by `/currency.js`.
- **Paystack in naira or dollars**: the wallet is stored in naira. Paying in dollars credits dollars x USD_NGN_RATE. Set `PAYSTACK_USD_ENABLED=true` only if your Paystack account can charge USD; otherwise Paystack charges the naira equivalent and the dashboard says so.
- **Prices**: OTP by SMS = your table / 100 per country. Email OTP = $0.010 (EMAIL_PRICE_USD). Plain notifications use their own price (MESSAGE_PRICE_USD, default $0.002), NOT the OTP table. Chat, QR, webhooks and security checks are not charged per call.
- Fixes found while merging: webhooks could be pointed at private/internal addresses (now blocked); retrying a webhook delivery left the old row "pending" forever (now "retried").
- Run `npm install` after deploying (adds `qrcode`).


## Vico Developer Command Center (admin)
Open `/admin.html` and enter the server-side `ADMIN_TOKEN` to view platform-wide developer account totals, API usage, webhook delivery health, subscription status, top developers and recent API activity. The data endpoint is `GET /api/admin/developer/overview` and requires the `X-Admin-Token` header. The token is held only in the page's JavaScript memory; clear it or close the page to discard it. Keep `ADMIN_TOKEN` private and use HTTPS. This is a read-only monitoring dashboard; it does not expose API keys, webhook secrets, message bodies or OTP codes.


## Vico Developer Platform v2.0 – consolidated release

This release consolidates the developer API and administration work in one package:
- QR API (PNG data URL and SVG), project-scoped Chat API and paginated chat history.
- HTTPS webhook registration, HMAC-SHA256 signatures, delivery records, retry endpoint and scheduled retry worker.
- Per-developer API usage ledger and monthly usage limits.
- Starter/Growth/Scale monthly Paystack plan checkout; configure matching monthly plans and plan codes in Paystack.
- Admin command center with account search, suspend/reactivate, per-account monthly quota override, API-key rotation/revocation, security-event history and billing status monitoring.
- Database startup migrations create the new account-status, quota, security-event and admin-audit tables.

### New environment variables
- `VICO_FREE_MONTHLY_LIMIT=1000`
- `VICO_STARTER_MONTHLY_LIMIT=10000`
- `VICO_GROWTH_MONTHLY_LIMIT=100000`
- `VICO_SCALE_MONTHLY_LIMIT=1000000`
- Existing `VICO_*_AMOUNT_KOBO` and `PAYSTACK_*_PLAN` values must match real monthly plans configured in Paystack.

### Production checklist
1. Copy `.env.example` to `.env`; set strong random `SESSION_SECRET` and `ADMIN_TOKEN` values (at least 32 characters). Production startup now refuses to run without them.
2. Set `NODE_ENV=production`, `BASE_URL` to the HTTPS domain, `DATABASE_URL`, VAPID keys and Paystack live credentials only after test-mode acceptance.
3. Configure Paystack's webhook URL as `/api/paystack/webhook`; validate recurring subscription lifecycle events in test mode.
4. Run `npm install`, then `npm start`; the DB migrations run at startup.
5. Confirm `/health`, register a test developer, test QR/Chat, receive a signed webhook, verify retry history, and test a monthly subscription renewal/failure.
6. Back up PostgreSQL before deployment and keep database port private.

### Important integration boundaries
- This application is Vico SMS / Vico Developer Platform, not a complete VicoPay live-streaming backend.
- Push notifications are browser/web push, not carrier SMS. A real SMS gateway is not included.
- Email, AI and cloud storage catalogue entries remain provider-dependent and are not falsely represented as connected.
- Paystack recurring billing requires real plan codes and webhook configuration in the Paystack account. This code package cannot provision credentials or verify production callbacks on its own.
- Usage metering counts API usage records generated by the current Vico developer endpoints. The quota check runs before API-key-authenticated requests; any future endpoints must use `requireApiKey` and call `recordUsage`.
- Admin controls are protected by `ADMIN_TOKEN`; deploy only behind HTTPS and restrict administrator access at the hosting/network layer where possible.
