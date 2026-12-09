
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
}

module.exports = { pool, q, init };
