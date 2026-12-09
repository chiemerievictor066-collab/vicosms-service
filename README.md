# Vico SMS v1.2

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
