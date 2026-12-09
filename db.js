// Vico SMS database: standard PostgreSQL. Works with Neon (testing) and with PostgreSQL on your Oracle server (production).
// All accounts, wallets, subscriptions, OTPs and payments live here. Set DATABASE_URL to the connection string.
const { Pool, types } = require("pg");
types.setTypeParser(1700, v => parseFloat(v)); // NUMERIC -> number (wallet, prices)
types.setTypeParser(20, v => parseInt(v, 10));  // BIGINT -> number (counts)

let url = process.env.DATABASE_URL;
if (!url) {
  console.error("\nDATABASE_URL is not set. Add your Neon connection string as DATABASE_URL (it starts with postgresql://).\n");
  process.exit(1);
}
// Neon adds channel_binding=require to its URLs; the pg driver does not need it.
// Clean the value: Render/Neon copy-paste often adds quotes, spaces or a "psql " prefix.
url = url.trim().replace(/^psql\s+/i, "").replace(/^['"]+|['"]+$/g, "");
// We set SSL ourselves below, so drop sslmode/channel_binding from the URL. Otherwise newer pg versions
// read sslmode=require as verify-full and override our ssl settings.
const sslInUrl = /sslmode=(require|verify|prefer)/i.test(url);
url = url.replace(/([?&])(channel_binding|sslmode|uselibpqcompat)=[^&]*/gi, "$1").replace(/\?&/, "?").replace(/&&+/g, "&").replace(/[?&]$/, "");
// One code, any PostgreSQL: Neon and Render need SSL; a Postgres on your own Oracle server usually does not.
// Auto-detected from the URL. Force it with PGSSL=true or PGSSL=false if needed.
const wantSsl = process.env.PGSSL
  ? process.env.PGSSL === "true"
  : sslInUrl || /neon\.tech|\.render\.com/i.test(url);

const pool = new Pool({
  connectionString: url,
  ssl: wantSsl ? { rejectUnauthorized: false } : undefined,
  max: Number(process.env.PG_POOL_MAX || 8),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 20000                            // Neon may need a moment to wake after being idle
});
pool.on("error", err => console.error("Database pool error:", err.message));

const q = (text, params) => pool.query(text, params);

async function init() {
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
  await q(`CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    subscription JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (project_id, endpoint)
  )`);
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
  await q(`CREATE INDEX IF NOT EXISTS messages_user_idx ON messages (user_id, sent_at DESC)`);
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
  await q(`CREATE INDEX IF NOT EXISTS otp_sub_idx ON otp_requests (subscription_id, created_at DESC)`);
  await q(`CREATE INDEX IF NOT EXISTS otp_user_idx ON otp_requests (user_id, created_at DESC)`);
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
