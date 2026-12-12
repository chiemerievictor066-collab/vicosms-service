
// Vico SMS database: standard PostgreSQL.
// Works with Neon (testing) and PostgreSQL on your Oracle server (production).
// All accounts, wallets, subscriptions, OTPs and payments live here.

const { Pool, types } = require("pg");

types.setTypeParser(1700, v => parseFloat(v)); // NUMERIC -> number
types.setTypeParser(20, v => parseInt(v, 10));  // BIGINT -> number

const raw = process.env.DATABASE_URL;

if (!raw) {
  console.error(
    "\nDATABASE_URL is not set. Add your Neon connection string as DATABASE_URL (it starts with postgresql://).\n"
  );
  process.exit(1);
}

// Extract the PostgreSQL URL, ignoring surrounding quotes and spaces.
const m = String(raw).match(/postgres(?:ql)?:\/\/[^\s'"]+/i);

if (!m) {
  console.error(
    "\nDATABASE_URL does not contain a valid PostgreSQL connection string.\n"
  );
  process.exit(1);
}

let parsed;

try {
  parsed = new URL(m[0]);
} catch (e) {
  console.error(
    "\nDATABASE_URL could not be parsed. Check the connection string and URL-encode special characters in the password.\n"
  );
  process.exit(1);
}

// Detect Neon.
const isNeon = /\.neon\.tech$/i.test(parsed.hostname);

const sslInUrl =
  /(?:^|[?&])sslmode=(require|verify-full|verify-ca|prefer)/i.test(
    parsed.search
  );

// Neon always requires SSL.
const pgSslSetting = String(process.env.PGSSL || "")
  .trim()
  .toLowerCase();

const wantSsl = isNeon
  ? true
  : pgSslSetting === "true"
    ? true
    : pgSslSetting === "false"
      ? false
      : sslInUrl || /\.render\.com$/i.test(parsed.hostname);

// Display safe database information only.
console.log(
  "Database host: " +
  parsed.hostname +
  ":" +
  (parsed.port || 5432) +
  " | db: " +
  parsed.pathname.slice(1) +
  " | ssl: " +
  wantSsl
);

// PostgreSQL connection pool.
const pool = new Pool({
  host: parsed.hostname,
  port: Number(parsed.port || 5432),
  user: decodeURIComponent(parsed.username),
  password: decodeURIComponent(parsed.password),
  database: decodeURIComponent(parsed.pathname.slice(1)),

  // Secure SSL connection for Neon.
  ssl: wantSsl
    ? { rejectUnauthorized: true }
    : false,

  max: Number(process.env.PG_POOL_MAX || 8),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 20000
});

pool.on("error", err => {
  console.error("Database pool error:", err.message);
});

const q = (text, params) => pool.query(text, params);

// Create and update the Vico SMS database tables.
async function init() {

  // Users table.
  await q(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    project_id TEXT UNIQUE NOT NULL,
    api_key TEXT UNIQUE NOT NULL,
    wallet NUMERIC(18,4) NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    daily_date TEXT,
    daily_count INT NOT NULL DEFAULT 0,
    trial_subscription_id TEXT
  )`);

  // IMPORTANT:
  // Upgrade an older users table.
  // CREATE TABLE IF NOT EXISTS does not add missing columns.
  await q(`
    ALTER TABLE users
    ADD COLUMN IF NOT EXISTS password_hash TEXT
  `);

  // Subscriptions table.
  await q(`CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    subscription JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (project_id, endpoint)
  )`);

  // Messages table.
  await q(`CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    subscription_id TEXT,
    title TEXT,
    body TEXT,
    country TEXT,
    cost NUMERIC(18,4) NOT NULL DEFAULT 0,
    charged BOOLEAN NOT NULL DEFAULT false,
    sent_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);

  await q(`
    CREATE INDEX IF NOT EXISTS messages_user_idx
    ON messages (user_id, sent_at DESC)
  `);

  // OTP requests table.
  await q(`CREATE TABLE IF NOT EXISTS otp_requests (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    subscription_id TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    attempts INT NOT NULL DEFAULT 0,
    used BOOLEAN NOT NULL DEFAULT false,
    superseded BOOLEAN NOT NULL DEFAULT false,
    charged BOOLEAN NOT NULL DEFAULT false,
    verified_at TIMESTAMPTZ
  )`);

  await q(`
    CREATE INDEX IF NOT EXISTS otp_sub_idx
    ON otp_requests (subscription_id, created_at DESC)
  `);

  await q(`
    CREATE INDEX IF NOT EXISTS otp_user_idx
    ON otp_requests (user_id, created_at DESC)
  `);

  // Payments table.
  await q(`CREATE TABLE IF NOT EXISTS payments (
    reference TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    amount INT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    paid_at TIMESTAMPTZ
  )`);

  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'NGN'`);

  // API tokens: 7-day test tokens (one country, one test number) and real tokens (wallet funded).
  await q(`CREATE TABLE IF NOT EXISTS api_tokens (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, country TEXT NOT NULL,
    dial TEXT, test_phone TEXT, token_hash TEXT UNIQUE NOT NULL, token_hint TEXT,
    uses INT NOT NULL DEFAULT 0, revoked BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), expires_at TIMESTAMPTZ
  )`);
  await q(`CREATE INDEX IF NOT EXISTS api_tokens_user_idx ON api_tokens (user_id, created_at DESC)`);

  // Multi-channel OTP (sms / email).
  await q(`CREATE TABLE IF NOT EXISTS otp_codes (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_id TEXT, channel TEXT NOT NULL, destination_hash TEXT NOT NULL,
    country TEXT, code_hash TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL, attempts INT NOT NULL DEFAULT 0, used BOOLEAN NOT NULL DEFAULT false,
    superseded BOOLEAN NOT NULL DEFAULT false, cost NUMERIC(18,4) NOT NULL DEFAULT 0, mode TEXT NOT NULL DEFAULT 'live'
  )`);
  await q(`CREATE INDEX IF NOT EXISTS otp_codes_dest_idx ON otp_codes (destination_hash, created_at DESC)`);

  // Vico Developer Platform: customer-managed outbound webhooks and API usage ledger.
  await q(`CREATE TABLE IF NOT EXISTS developer_webhooks (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL,
    events TEXT[] NOT NULL DEFAULT ARRAY['*']::TEXT[],
    secret TEXT NOT NULL,
    active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await q(`CREATE INDEX IF NOT EXISTS developer_webhooks_user_idx ON developer_webhooks(user_id, created_at DESC)`);
  await q(`CREATE TABLE IF NOT EXISTS developer_usage (
    id BIGSERIAL PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    service TEXT NOT NULL,
    action TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await q(`CREATE INDEX IF NOT EXISTS developer_usage_user_idx ON developer_usage(user_id, created_at DESC)`);
  await q(`CREATE TABLE IF NOT EXISTS developer_chat_messages (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await q(`CREATE INDEX IF NOT EXISTS developer_chat_room_idx ON developer_chat_messages(user_id, room_id, created_at DESC)`);
  await q(`CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id TEXT PRIMARY KEY, webhook_id TEXT REFERENCES developer_webhooks(id) ON DELETE SET NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, event TEXT NOT NULL,
    payload JSONB NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INT NOT NULL DEFAULT 0,
    response_code INT, response_excerpt TEXT, next_attempt_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), delivered_at TIMESTAMPTZ
  )`);
  await q(`CREATE INDEX IF NOT EXISTS webhook_delivery_user_idx ON webhook_deliveries(user_id, created_at DESC)`);
  await q(`CREATE TABLE IF NOT EXISTS developer_billing (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plan_code TEXT NOT NULL, plan_name TEXT NOT NULL, paystack_customer_code TEXT,
    paystack_subscription_code TEXT, email_token TEXT, status TEXT NOT NULL DEFAULT 'pending',
    reference TEXT UNIQUE, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await q(`CREATE INDEX IF NOT EXISTS developer_billing_user_idx ON developer_billing(user_id, created_at DESC)`);
  await q(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'NGN'`);
  await q(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS charge_minor BIGINT`);
  await q(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS credit_ngn NUMERIC(18,4)`);
  // ---- v2.0 admin controls: account status, quota override, security events, audit trail ----
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS account_status TEXT NOT NULL DEFAULT 'active'`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS monthly_limit BIGINT`);
  await q(`CREATE INDEX IF NOT EXISTS users_account_status_idx ON users(account_status)`);
  await q(`CREATE TABLE IF NOT EXISTS developer_security_events (
    id BIGSERIAL PRIMARY KEY, user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    event_type TEXT NOT NULL, detail TEXT, ip_address TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await q(`CREATE INDEX IF NOT EXISTS developer_security_events_created_idx ON developer_security_events(created_at DESC)`);
  await q(`CREATE TABLE IF NOT EXISTS admin_audit_logs (
    id BIGSERIAL PRIMARY KEY, action TEXT NOT NULL,
    target_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    detail TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await q(`CREATE INDEX IF NOT EXISTS admin_audit_logs_created_idx ON admin_audit_logs(created_at DESC)`);

  // ---- v2.1 admin messaging: messages the admin sends to Vico account holders ----
  await q(`CREATE TABLE IF NOT EXISTS admin_messages (
    id BIGSERIAL PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL,
    audience TEXT NOT NULL, audience_detail TEXT,
    send_inapp BOOLEAN NOT NULL DEFAULT true, send_email BOOLEAN NOT NULL DEFAULT false, send_push BOOLEAN NOT NULL DEFAULT false,
    recipients INT NOT NULL DEFAULT 0,
    email_sent INT NOT NULL DEFAULT 0, email_failed INT NOT NULL DEFAULT 0,
    push_sent INT NOT NULL DEFAULT 0, push_failed INT NOT NULL DEFAULT 0, push_skipped INT NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'sending',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), finished_at TIMESTAMPTZ
  )`);
  await q(`CREATE INDEX IF NOT EXISTS admin_messages_created_idx ON admin_messages(created_at DESC)`);
  await q(`CREATE TABLE IF NOT EXISTS user_notifications (
    id BIGSERIAL PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    message_id BIGINT REFERENCES admin_messages(id) ON DELETE CASCADE,
    title TEXT NOT NULL, body TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), read_at TIMESTAMPTZ
  )`);
  await q(`CREATE INDEX IF NOT EXISTS user_notifications_user_idx ON user_notifications(user_id, created_at DESC)`);
  await q(`UPDATE admin_messages SET status='interrupted' WHERE status='sending'`);
}

module.exports = { pool, q, init };
