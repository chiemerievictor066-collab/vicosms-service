require("dotenv").config();
const express = require("express");
const session = require("express-session");
const PgSession = require("connect-pg-simple")(session);
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const webpush = require("web-push");
const QRCode = require("qrcode");
const { pool, q, init } = require("./db");

const app = express();
// Render / Oracle proxies sit in front of the app. Without this, secure cookies/sessions break online.
app.set("trust proxy", 1);

const PORT = Number(process.env.PORT || 3000);
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
const RATES_FILE = path.join(__dirname, "rates.json");

// ---------- Pricing settings ----------
const USD_NGN = Number(process.env.USD_NGN_RATE || 1500);            // set to today's rate
const DISCOUNT_PERCENT = Number(process.env.DISCOUNT_PERCENT || 5);  // how far below Infobip you price
const FALLBACK_PRICE_USD = Number(process.env.FALLBACK_PRICE_USD || 0.004); // used until a country is in rates.json
const EMAIL_USD = Number(process.env.EMAIL_PRICE_USD || 0.0002);    // email OTP: flat $0.0002 each, same in every country (also shown in naira)
const MESSAGE_USD = Number(process.env.MESSAGE_PRICE_USD || 0.002); // plain notifications: NOT priced from the OTP table
const PAYSTACK_USD = String(process.env.PAYSTACK_USD_ENABLED || "") === "true"; // true only if your Paystack account can charge in USD
const DEFAULT_COUNTRY = (process.env.DEFAULT_COUNTRY || "NG").toUpperCase();
const OTP_PROJECT_LIMIT = Number(process.env.OTP_PROJECT_LIMIT || 60); // per project per 10 minutes
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY || "";
// Accounts that never pay or use the trial (your own sites, e.g. VicoPay). Comma-separated login emails.
const FREE_ACCOUNTS = String(process.env.FREE_ACCOUNTS || "").split(",").map(x => x.trim().toLowerCase()).filter(Boolean);

const round4 = n => Math.round(n * 1e4) / 1e4;
const round6 = n => Math.round(n * 1e6) / 1e6;

let rates = { countries: {} };
function loadRates() {
  try { rates = JSON.parse(fs.readFileSync(RATES_FILE, "utf8")); if (!rates.countries) rates.countries = {}; }
  catch { rates = { countries: {} }; }
}
loadRates();

// Vico price = Infobip price minus DISCOUNT_PERCENT (at least 0.0001 less). 0.0037 -> 0.0035.
function vicoUsd(entry) {
  if (!entry) return null;
  if (typeof entry.usdPer100 === "number") return Math.round(entry.usdPer100 / 100 * 1e8) / 1e8; // your table is the price per 100 OTP
  if (typeof entry.vicoUsd === "number") return entry.vicoUsd;
  if (typeof entry.infobipUsd !== "number" || entry.infobipUsd <= 0) return null;
  const cut = Math.max(0.0001, round4(entry.infobipUsd * DISCOUNT_PERCENT / 100));
  return Math.max(0.0001, round4(entry.infobipUsd - cut));
}
function priceFor(country) {
  const code = String(country || DEFAULT_COUNTRY).toUpperCase().slice(0, 2);
  let usd = vicoUsd(rates.countries[code]);
  const fallback = usd === null;
  if (fallback) usd = FALLBACK_PRICE_USD;
  return { country: code, usd, ngn: round4(usd * USD_NGN), fallback };
}

const publicKey = process.env.VAPID_PUBLIC_KEY || "";
const privateKey = process.env.VAPID_PRIVATE_KEY || "";
const hasPushKeys = Boolean(publicKey && privateKey);
if (hasPushKeys) webpush.setVapidDetails(process.env.VAPID_SUBJECT || "mailto:admin@example.com", publicKey, privateKey);

// ---------- Helpers ----------
// Every route answers in JSON, even when something unexpected fails (so the pages show a real message).
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(err => {
  console.error(req.method, req.path, err);
  if (!res.headersSent) res.status(err.status || 500).json({ error: err.status ? err.message : "Server error. Please try again in a moment." });
});
const mapUser = r => r && ({
  id: r.id, email: r.email, passwordHash: r.password_hash, projectId: r.project_id, apiKey: r.api_key,
  wallet: Number(r.wallet), createdAt: new Date(r.created_at).toISOString(),
  dailyDate: r.daily_date, dailyCount: r.daily_count, trialSubscriptionId: r.trial_subscription_id, currency: r.currency === "USD" ? "USD" : "NGN",
  accountStatus: r.account_status || "active", monthlyLimit: r.monthly_limit == null ? null : Number(r.monthly_limit)
});
const mapSub = r => r && ({ id: r.id, projectId: r.project_id, endpoint: r.endpoint, subscription: r.subscription });
const getUserBy = async (col, val) => mapUser((await q(`SELECT * FROM users WHERE ${col} = $1`, [val])).rows[0]);
const getSub = async (id, projectId) => mapSub((await q("SELECT * FROM subscriptions WHERE id = $1 AND project_id = $2", [String(id || ""), projectId])).rows[0]);

const dayMs = 24 * 60 * 60 * 1000;
const trialDays = 10;
const freePerDay = 10;
const uid = () => crypto.randomBytes(16).toString("hex");
const secret = () => "vico_" + crypto.randomBytes(32).toString("hex");
const todayKey = () => new Date().toISOString().slice(0, 10);
const cleanEmail = v => String(v || "").trim().toLowerCase();
const safeUser = u => ({ id: u.id, email: u.email, projectId: u.projectId, wallet: round4(u.wallet || 0), createdAt: u.createdAt, currency: u.currency });

function trialStatus(user) {
  const daysPassed = Math.max(0, Math.floor((Date.now() - new Date(user.createdAt).getTime()) / dayMs));
  const active = daysPassed < trialDays;
  const usedToday = user.dailyDate === todayKey() ? user.dailyCount : 0;
  return { active, daysRemaining: Math.max(0, trialDays - daysPassed), freeRemainingToday: active ? Math.max(0, freePerDay - usedToday) : 0 };
}

// ---------- Middleware ----------
app.use(express.json({ limit: "1mb", verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true }));
app.use(session({
  store: new PgSession({ pool, tableName: "session", createTableIfMissing: true }),
  secret: process.env.SESSION_SECRET || "change-this-development-secret",
  resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: 7 * 24 * 60 * 60 * 1000 }
}));

// Customer websites run on other domains, so the browser-facing endpoints must allow cross-origin calls.
app.use(["/api/push/subscribe", "/api/config", "/api/pricing", "/api/countries"], (req, res, next) => {
  res.set({ "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Allow-Methods": "GET,POST,OPTIONS" });
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
// Website files are served straight from this folder (no "public" folder). Server/private files are blocked.
const PRIVATE_FILES = /^\/(server\.js|db\.js|import-rates\.js|generate-vapid\.js|rates\.json|package(-lock)?\.json|readme\.md|\.env.*|node_modules|\.git)(\/|$)/i;
app.use((req, res, next) => PRIVATE_FILES.test(req.path) ? res.status(404).end() : next());
app.use("/icons", express.static(__dirname));   // pages ask for /icons/xxx.png; the icons sit in the same folder
app.use(express.static(__dirname, { index: "index.html", extensions: ["html"], dotfiles: "ignore" }));

const hits = new Map();
function limit(name, max, windowMs) {
  return (req, res, next) => {
    const key = name + ":" + req.ip, now = Date.now();
    const arr = (hits.get(key) || []).filter(t => now - t < windowMs);
    if (arr.length >= max) return res.status(429).json({ error: "Too many attempts. Please wait and try again." });
    arr.push(now); hits.set(key, arr); next();
  };
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > 3600000) hits.delete(k); }, 600000).unref();

const requireLogin = wrap(async (req, res, next) => {
  const user = req.session.userId && await getUserBy("id", req.session.userId);
  if (!user) return res.status(401).json({ error: "Please log in." });
  req.user = user; next();
});
// ---------- Monthly API quota + security log (v2.0) ----------
const PLAN_LIMITS = {
  starter: Number(process.env.VICO_STARTER_MONTHLY_LIMIT || 10000),
  growth: Number(process.env.VICO_GROWTH_MONTHLY_LIMIT || 100000),
  scale: Number(process.env.VICO_SCALE_MONTHLY_LIMIT || 1000000)
};
async function monthlyQuota(user) {
  const count = Number((await q("SELECT count(*)::int AS n FROM developer_usage WHERE user_id=$1 AND created_at >= date_trunc('month',now())", [user.id])).rows[0].n || 0);
  const sub = (await q("SELECT plan_code,status FROM developer_billing WHERE user_id=$1 AND status='active' ORDER BY updated_at DESC LIMIT 1", [user.id])).rows[0];
  const planLimit = sub ? (PLAN_LIMITS[sub.plan_code] || PLAN_LIMITS.starter) : Number(process.env.VICO_FREE_MONTHLY_LIMIT || 1000);
  const limitValue = user.monthlyLimit == null ? planLimit : user.monthlyLimit;
  return { used: count, limit: limitValue, remaining: Math.max(0, limitValue - count), plan: sub ? sub.plan_code : "free" };
}
async function recordSecurityEvent(userId, eventType, detail, ip) {
  await q("INSERT INTO developer_security_events(user_id,event_type,detail,ip_address) VALUES($1,$2,$3,$4)", [userId, eventType, String(detail || "").slice(0, 500), String(ip || "").slice(0, 100)]);
}
// Suspended accounts and accounts over their monthly quota are stopped here. Returns true when the request may continue.
async function apiGate(user, req, res) {
  if (user.accountStatus !== "active") { res.status(403).json({ error: "This Vico developer account is suspended. Contact support." }); return false; }
  const quota = await monthlyQuota(user);
  if (quota.limit !== null && quota.used >= quota.limit) {
    await recordSecurityEvent(user.id, "usage_limit_reached", "Monthly API usage limit reached", req.ip);
    res.status(429).json({ error: "Monthly API usage limit reached for this subscription.", quota }); return false;
  }
  req.monthlyQuota = quota; return true;
}
const requireApiKey = wrap(async (req, res, next) => {
  const key = req.get("x-vico-api-key") || "";
  const user = key && await getUserBy("api_key", key);
  if (!user) return res.status(401).json({ error: "Invalid Vico API key." });
  if (!(await apiGate(user, req, res))) return;
  req.user = user; next();
});

// ---------- Charging ----------
// Free trial: only to the first browser registered on the account. Everything else is charged from the wallet.
// Each step is ONE atomic SQL statement, so two requests at once can never overspend a wallet or the daily quota.
async function charge(user, subscriptionId, country, flatNgn) {
  if (FREE_ACCOUNTS.includes(user.email)) return { ok: true, charged: false, cost: 0, free: true };
  const trial = trialStatus(user);
  if (trial.active && user.trialSubscriptionId === subscriptionId) {
    const r = await q(
      `UPDATE users SET daily_count = CASE WHEN daily_date = $1 THEN daily_count + 1 ELSE 1 END, daily_date = $1
       WHERE id = $2 AND (CASE WHEN daily_date = $1 THEN daily_count ELSE 0 END) < $3 RETURNING daily_count`,
      [todayKey(), user.id, freePerDay]);
    if (r.rowCount) return { ok: true, charged: false, cost: 0 };
  }
  const price = flatNgn != null ? { ngn: flatNgn } : priceFor(country);
  const w = await q("UPDATE users SET wallet = wallet - $1 WHERE id = $2 AND wallet >= $1 RETURNING wallet", [price.ngn, user.id]);
  if (w.rowCount) { user.wallet = Number(w.rows[0].wallet); return { ok: true, charged: true, cost: price.ngn }; }
  let error;
  if (!trial.active) error = "Your free trial has ended. Add wallet funds to keep sending.";
  else if (user.trialSubscriptionId !== subscriptionId) error = "Free trial messages only go to the first browser registered on your account. Add wallet funds to send to other devices.";
  else error = "Today's 10 free messages are used up. They reset tomorrow, or add wallet funds.";
  return { ok: false, status: 402, error, priceNgn: price.ngn };
}
async function refund(user, usage) {
  if (usage.free) return;
  if (usage.charged) await q("UPDATE users SET wallet = wallet + $1 WHERE id = $2", [usage.cost, user.id]);
  else await q("UPDATE users SET daily_count = GREATEST(0, daily_count - 1) WHERE id = $1", [user.id]);
}
async function dropSubscription(sub) {
  await q("DELETE FROM subscriptions WHERE id = $1", [sub.id]);
  // If the dead browser was the trial device, free the slot so the owner can re-subscribe.
  await q("UPDATE users SET trial_subscription_id = NULL WHERE trial_subscription_id = $1", [sub.id]);
}

// Charge, push, and refund automatically if delivery fails.
async function chargeAndPush(user, sub, payload, country, ttl, flatNgn) {
  if (!hasPushKeys) return { ok: false, status: 503, error: "Browser push is not configured on the server (VAPID keys missing)." };
  const usage = await charge(user, sub.id, country, flatNgn);
  if (!usage.ok) return usage;
  try {
    await webpush.sendNotification(sub.subscription, JSON.stringify(payload), { TTL: ttl, urgency: "high" });
    return { ok: true, usage };
  } catch (err) {
    await refund(user, usage);
    if (err.statusCode === 404 || err.statusCode === 410) await dropSubscription(sub);
    return { ok: false, status: 502, error: "The browser could not receive this notification. It may have unsubscribed or be offline.", detail: err.statusCode || "delivery_failed" };
  }
}
const iconUrl = BASE_URL + "/icons/icon-192.png";
const logMessage = (user, sub, title, body, usage, country) =>
  q("INSERT INTO messages (id, user_id, subscription_id, title, body, country, cost, charged) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
    [uid(), user.id, sub.id, title, body, priceFor(country).country, usage.cost, usage.charged]);

// ---------- Public info ----------
app.get("/api/config", (req, res) => res.json({ pushEnabled: hasPushKeys, vapidPublicKey: publicKey }));
app.get("/api/pricing", (req, res) => {
  const countries = Object.entries(rates.countries)
    .map(([code, e]) => ({ code, name: e.name || code, usd: vicoUsd(e) }))
    .filter(c => c.usd !== null)
    .map(c => ({ ...c, ngn: round4(c.usd * USD_NGN) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const fb = priceFor("ZZ");
  res.json({ usdToNgn: USD_NGN, discountPercent: DISCOUNT_PERCENT, fallbackUsd: fb.usd, fallbackNgn: fb.ngn, emailUsd: EMAIL_USD, emailNgn: round4(EMAIL_USD * USD_NGN), messageUsd: MESSAGE_USD, messageNgn: round4(MESSAGE_USD * USD_NGN), perOtp: true, countries });
});

// ---------- Accounts ----------
app.get("/api/me", requireLogin, wrap(async (req, res) => {
  const t = trialStatus(req.user);
  const rows = (await q("SELECT sent_at, title, country, cost, charged FROM messages WHERE user_id = $1 ORDER BY sent_at DESC LIMIT 10", [req.user.id])).rows;
  const recent = rows.map(m => ({ sentAt: new Date(m.sent_at).toISOString(), title: m.title, country: m.country, cost: Number(m.cost), charged: m.charged }));
  res.json({ user: { ...safeUser(req.user), apiKey: req.user.apiKey }, trial: t, pushEnabled: hasPushKeys, paymentsEnabled: Boolean(PAYSTACK_SECRET), paystackUsd: PAYSTACK_USD, usdToNgn: USD_NGN, recent, baseUrl: BASE_URL });
}));
app.post("/api/me/currency", requireLogin, wrap(async (req, res) => {
  const c = String(req.body.currency || "").toUpperCase() === "USD" ? "USD" : "NGN";
  await q("UPDATE users SET currency = $1 WHERE id = $2", [c, req.user.id]);
  res.json({ ok: true, currency: c });
}));
app.post("/api/register", limit("register", 10, 60 * 60 * 1000), wrap(async (req, res) => {
  const email = cleanEmail(req.body.email);
  const password = String(req.body.password || "");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 8)
    return res.status(400).json({ error: "Enter a valid email and a password of at least 8 characters." });
  const id = uid();
  try {
    await q("INSERT INTO users (id, email, password_hash, project_id, api_key) VALUES ($1,$2,$3,$4,$5)",
      [id, email, await bcrypt.hash(password, 12), "vp_" + crypto.randomBytes(8).toString("hex"), secret()]);
  } catch (err) {
    if (err.code === "23505") return res.status(409).json({ error: "That email is already registered." });
    throw err;
  }
  req.session.userId = id;
  res.json({ ok: true });
}));
app.post("/api/login", limit("login", 15, 15 * 60 * 1000), wrap(async (req, res) => {
  const user = await getUserBy("email", cleanEmail(req.body.email));
  if (!user || !(await bcrypt.compare(String(req.body.password || ""), user.passwordHash)))
    return res.status(401).json({ error: "Email or password is incorrect." });
  req.session.userId = user.id; res.json({ ok: true });
}));
app.post("/api/logout", (req, res) => req.session.destroy(() => res.json({ ok: true })));
app.post("/api/key/regenerate", requireLogin, wrap(async (req, res) => {
  const key = secret();
  await q("UPDATE users SET api_key = $1 WHERE id = $2", [key, req.user.id]);
  res.json({ ok: true, apiKey: key });
}));

// ---------- Vico Developer Platform (no SMS provider required) ----------

// Webhooks may only call public internet addresses (blocks localhost, private networks and cloud metadata addresses).
function privateIp(ip) {
  const m = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i); if (m) ip = m[1];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  return /^(::1?|fc|fd|fe[89ab])/i.test(ip);
}
async function assertPublicHost(endpoint) {
  const host = new URL(endpoint).hostname.replace(/^\[|\]$/g, "");
  const addrs = require("net").isIP(host) ? [{ address: host }] : await require("dns").promises.lookup(host, { all: true });
  if (!addrs.length || addrs.some(a => privateIp(a.address))) throw new Error("Webhook URL must point to a public internet address.");
}
const DEVELOPER_SERVICES = [
  { id: "security", name: "Vico Security", description: "Login protection, request limits and security event logging.", mode: "Built-in foundation", status: "available", cost: "No external provider required" },
  { id: "webhooks", name: "Vico Webhooks", description: "Send signed event notifications from Vico to another website.", mode: "Built-in foundation", status: "available", cost: "No external provider required" },
  { id: "chat", name: "Vico Chat", description: "Project-isolated chat rooms, message pagination, history and webhook events.", mode: "Built-in API", status: "available", cost: "Uses your Vico server and database" },
  { id: "qr", name: "Vico QR", description: "Generate PNG data URLs and SVG QR codes from text or URLs.", mode: "Built-in API", status: "available", cost: "Uses your Vico server resources" },
  { id: "email", name: "Vico Email", description: "Transactional email delivery through an email provider.", mode: "Provider connection required", status: "needs_setup", cost: "Provider free tier or paid usage" },
  { id: "ai", name: "Vico AI", description: "AI-powered customer support and text assistance.", mode: "Provider connection required", status: "needs_setup", cost: "Provider free tier or paid usage" },
  { id: "storage", name: "Vico Cloud Storage", description: "Store files and images for connected websites.", mode: "Provider connection required", status: "needs_setup", cost: "Free tier or paid storage usage" }
];
app.get("/api/developer/catalog", requireLogin, wrap(async (req, res) => {
  const usage = (await q(
    "SELECT service, count(*)::int AS requests FROM developer_usage WHERE user_id=$1 AND created_at >= now()-interval '30 days' GROUP BY service",
    [req.user.id])).rows;
  const webhooks = (await q("SELECT id, endpoint, events, active, created_at FROM developer_webhooks WHERE user_id=$1 ORDER BY created_at DESC", [req.user.id])).rows;
  res.json({ services: DEVELOPER_SERVICES, usage, webhooks, projectId: req.user.projectId, baseUrl: BASE_URL });
}));
app.post("/api/developer/webhooks", requireLogin, limit("developer-webhook", 20, 60 * 60 * 1000), wrap(async (req, res) => {
  const endpoint = String(req.body.endpoint || "").trim();
  const events = Array.isArray(req.body.events) ? req.body.events.map(x => String(x).slice(0, 60)).filter(x => /^[a-z0-9.*_-]+$/i.test(x)).slice(0, 20) : ["*"];
  let parsed;
  try { parsed = new URL(endpoint); } catch { return res.status(400).json({ error: "Enter a valid HTTPS webhook URL." }); }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || ["localhost","127.0.0.1","::1"].includes(parsed.hostname))
    return res.status(400).json({ error: "Webhook URL must use HTTPS and cannot point to localhost." });
  try { await assertPublicHost(endpoint); } catch (e) { return res.status(400).json({ error: e.code === "ENOTFOUND" ? "That webhook address could not be found." : e.message }); }
  const id = uid(), signingSecret = "whsec_" + crypto.randomBytes(32).toString("hex");
  await q("INSERT INTO developer_webhooks (id,user_id,endpoint,events,secret) VALUES ($1,$2,$3,$4,$5)", [id, req.user.id, endpoint, events.length ? events : ["*"], signingSecret]);
  res.json({ ok: true, webhook: { id, endpoint, events, secret: signingSecret, active: true } });
}));
app.delete("/api/developer/webhooks/:id", requireLogin, wrap(async (req, res) => {
  const r = await q("DELETE FROM developer_webhooks WHERE id=$1 AND user_id=$2", [req.params.id, req.user.id]);
  res.json({ ok: Boolean(r.rowCount) });
}));
app.post("/api/developer/chat", requireApiKey, wrap(async (req, res) => {
  const roomId = String(req.body.roomId || "").trim().slice(0, 100);
  const sender = String(req.body.sender || "visitor").trim().slice(0, 40);
  const message = String(req.body.message || "").trim().slice(0, 2000);
  if (!roomId || !message) return res.status(400).json({ error: "roomId and message are required." });
  const id = uid();
  await q("INSERT INTO developer_chat_messages (id,user_id,room_id,sender,message) VALUES ($1,$2,$3,$4,$5)", [id, req.user.id, roomId, sender, message]);
  await recordUsage(req.user,"chat","message.create");
  await emitDeveloperEvent(req.user.id,"chat.message.created",{id,roomId,sender,message});
  res.status(201).json({ ok: true, id, roomId, sender, message, createdAt: new Date().toISOString() });
}));
app.get("/api/developer/chat/:roomId", requireApiKey, wrap(async (req, res) => {
  const roomId = String(req.params.roomId || "").slice(0, 100);
  const n=Math.min(100,Math.max(1,Number(req.query.limit)||50));
  const before=req.query.before?new Date(req.query.before):null;
  if(before&&!Number.isFinite(before.getTime()))return res.status(400).json({error:"before must be a valid ISO date."});
  const rows=(await q("SELECT id,sender,message,created_at FROM developer_chat_messages WHERE user_id=$1 AND room_id=$2 AND ($3::timestamptz IS NULL OR created_at<$3) ORDER BY created_at DESC LIMIT $4",[req.user.id,roomId,before,n])).rows.reverse();
  await recordUsage(req.user,"chat","message.list");
  res.json({ok:true,roomId,messages:rows.map(x=>({id:x.id,sender:x.sender,message:x.message,createdAt:x.created_at})),nextBefore:rows.length?rows[0].created_at:null});
}));


// ---------- Developer platform: event delivery, QR, usage, billing ----------
async function recordUsage(user, service, action) {
  await q("INSERT INTO developer_usage(user_id,service,action) VALUES($1,$2,$3)", [user.id, service, action]);
}
async function deliverOne(webhook, event, payload) {
  const state = await q("SELECT account_status FROM users WHERE id=$1", [webhook.user_id]);
  if (!state.rowCount || state.rows[0].account_status !== "active") throw Object.assign(new Error("Developer account is suspended."), { status: 403 });
  const deliveryId=uid();
  await q(`INSERT INTO webhook_deliveries(id,webhook_id,user_id,event,payload,status,attempts,next_attempt_at)
    VALUES($1,$2,$3,$4,$5,'pending',0,now())`,
    [deliveryId,webhook.id,webhook.user_id,event,JSON.stringify(payload)]);
  try {
    await assertPublicHost(webhook.endpoint);
    const body=JSON.stringify({id:deliveryId,type:event,createdAt:new Date().toISOString(),data:payload});
    const signature=crypto.createHmac("sha256",webhook.secret).update(body).digest("hex");
    const controller=new AbortController(), timer=setTimeout(()=>controller.abort(),8000);
    let response;
    try { response=await fetch(webhook.endpoint,{method:"POST",headers:{"Content-Type":"application/json",
      "X-Vico-Event":event,"X-Vico-Delivery":deliveryId,"X-Vico-Signature":"sha256="+signature,
      "User-Agent":"Vico-Webhooks/1.0"},body,signal:controller.signal,redirect:"manual"}); }
    finally { clearTimeout(timer); }
    const excerpt=(await response.text()).slice(0,500), ok=response.status>=200&&response.status<300;
    await q(`UPDATE webhook_deliveries SET status=$1,attempts=1,response_code=$2,response_excerpt=$3,
      delivered_at=CASE WHEN $1='delivered' THEN now() ELSE NULL END,
      next_attempt_at=CASE WHEN $1='failed' THEN now()+interval '1 minute' ELSE NULL END WHERE id=$4`,
      [ok?"delivered":"failed",response.status,excerpt,deliveryId]);
  } catch(err) {
    await q("UPDATE webhook_deliveries SET status='failed',attempts=1,response_excerpt=$1,next_attempt_at=now()+interval '1 minute' WHERE id=$2",
      [String(err.message||"Delivery error").slice(0,500),deliveryId]);
  }
}
async function emitDeveloperEvent(userId,event,data) {
  const hooks=(await q("SELECT * FROM developer_webhooks WHERE user_id=$1 AND active=true AND (events @> ARRAY[$2]::text[] OR events @> ARRAY['*']::text[])",[userId,event])).rows;
  for(const hook of hooks) deliverOne(hook,event,data).catch(e=>console.error("Webhook dispatch:",e.message));
}
app.post("/api/developer/qr",requireApiKey,limit("developer-qr",120,60000),wrap(async(req,res)=>{
  const value=String(req.body.value||"").trim();
  if(!value||value.length>2048)return res.status(400).json({error:"value is required and must be at most 2048 characters."});
  const format=String(req.body.format||"png").toLowerCase();
  if(!["png","svg"].includes(format))return res.status(400).json({error:"format must be png or svg."});
  const options={errorCorrectionLevel:"M",margin:2,width:512};
  const qr=format==="svg"?await QRCode.toString(value,{...options,type:"svg"}):await QRCode.toDataURL(value,options);
  await recordUsage(req.user,"qr","code.generate");
  res.json({ok:true,format,qr});
}));
app.get("/api/developer/usage",requireLogin,wrap(async(req,res)=>{
  const days=Math.min(90,Math.max(1,Number(req.query.days)||30));
  const totals=(await q("SELECT service,count(*)::int AS requests FROM developer_usage WHERE user_id=$1 AND created_at>=now()-($2::text||' days')::interval GROUP BY service ORDER BY service",[req.user.id,days])).rows;
  const history=(await q("SELECT service,action,count(*)::int AS requests,date_trunc('day',created_at) AS day FROM developer_usage WHERE user_id=$1 AND created_at>=now()-($2::text||' days')::interval GROUP BY service,action,day ORDER BY day DESC",[req.user.id,days])).rows;
  res.json({ok:true,days,totals,history});
}));
app.get("/api/developer/webhook-deliveries",requireLogin,wrap(async(req,res)=>{
  const n=Math.min(100,Math.max(1,Number(req.query.limit)||30));
  const deliveries=(await q("SELECT id,event,status,attempts,response_code,response_excerpt,created_at,delivered_at FROM webhook_deliveries WHERE user_id=$1 ORDER BY created_at DESC LIMIT $2",[req.user.id,n])).rows;
  res.json({ok:true,deliveries});
}));
app.post("/api/developer/webhooks/:id/retry",requireLogin,wrap(async(req,res)=>{
  const row=(await q("SELECT d.*,w.endpoint,w.secret,w.active FROM webhook_deliveries d JOIN developer_webhooks w ON w.id=d.webhook_id WHERE d.id=$1 AND d.user_id=$2",[req.params.id,req.user.id])).rows[0];
  if(!row)return res.status(404).json({error:"Delivery not found."});
  if(!row.active)return res.status(409).json({error:"Webhook is inactive."});
  await q("UPDATE webhook_deliveries SET status='retried' WHERE id=$1",[row.id]);
  deliverOne({id:row.webhook_id,user_id:req.user.id,endpoint:row.endpoint,secret:row.secret},row.event,row.payload).catch(()=>{});
  res.json({ok:true,message:"Retry queued."});
}));
const BUSINESS_PLANS=[
 {id:"starter",name:"Starter",amount:Number(process.env.VICO_STARTER_AMOUNT_KOBO||0),currency:"NGN",interval:"monthly",features:["QR and Chat APIs","Webhook delivery history"]},
 {id:"growth",name:"Growth",amount:Number(process.env.VICO_GROWTH_AMOUNT_KOBO||0),currency:"NGN",interval:"monthly",features:["Higher API usage allowance (configure limits)","QR and Chat APIs","Webhook delivery history"]},
 {id:"scale",name:"Scale",amount:Number(process.env.VICO_SCALE_AMOUNT_KOBO||0),currency:"NGN",interval:"monthly",features:["Custom API usage allowance","QR and Chat APIs","Webhook delivery history"]}
];
app.get("/api/developer/billing/plans",(req,res)=>res.json({usdToNgn:USD_NGN,plans:BUSINESS_PLANS.map(x=>({...x,configured:Boolean(PAYSTACK_SECRET&&x.amount>0&&process.env["PAYSTACK_"+x.id.toUpperCase()+"_PLAN"])}))}));
app.post("/api/developer/billing/subscribe",requireLogin,limit("developer-billing",5,3600000),wrap(async(req,res)=>{
  if(!PAYSTACK_SECRET)return res.status(503).json({error:"Paystack billing is not configured."});
  const plan=BUSINESS_PLANS.find(x=>x.id===String(req.body.planId));
  const planCode=process.env["PAYSTACK_"+String(req.body.planId||"").toUpperCase()+"_PLAN"];
  if(!plan||!planCode||!Number.isSafeInteger(plan.amount)||plan.amount<=0)return res.status(400).json({error:"This monthly plan is not configured yet."});
  const reference="vico_sub_"+uid();
  const initPay=await paystack("POST","/transaction/initialize",{email:req.user.email,amount:plan.amount,currency:"NGN",reference,plan:planCode,callback_url:BASE_URL+"/dashboard.html#developer"});
  if(!initPay.status)return res.status(502).json({error:initPay.message||"Paystack could not initialize subscription."});
  await q("INSERT INTO developer_billing(id,user_id,plan_code,plan_name,status,reference) VALUES($1,$2,$3,$4,'pending',$5)",[uid(),req.user.id,plan.id,plan.name,reference]);
  res.json({ok:true,url:initPay.data.authorization_url,reference,plan:plan.name});
}));
app.get("/api/developer/billing/status",requireLogin,wrap(async(req,res)=>{
 const subscriptions=(await q("SELECT plan_code,plan_name,status,reference,created_at,updated_at FROM developer_billing WHERE user_id=$1 ORDER BY created_at DESC LIMIT 5",[req.user.id])).rows;
 res.json({ok:true,subscriptions});
}));

// ---------- Browser subscription ----------
const subscribeLimit = limit("subscribe", 40, 60 * 60 * 1000);
// A customer's own server (sending its API key) subscribes many users from ONE address, so it is not limited like an anonymous visitor.
const trustedOrLimited = wrap(async (req, res, next) => {
  const key = req.get("x-vico-api-key") || "";
  const owner = key && await getUserBy("api_key", key);
  return owner && owner.projectId === (req.body || {}).projectId ? next() : subscribeLimit(req, res, next);
});
app.post("/api/push/subscribe", trustedOrLimited, wrap(async (req, res) => {
  const { projectId, subscription } = req.body || {};
  const user = await getUserBy("project_id", String(projectId || ""));
  if (!user) return res.status(404).json({ error: "Unknown Vico project ID." });
  if (!hasPushKeys) return res.status(503).json({ error: "Browser push is not configured yet. Add VAPID keys to the server environment and restart." });
  if (!subscription || !subscription.endpoint || !subscription.keys || !subscription.keys.p256dh || !subscription.keys.auth)
    return res.status(400).json({ error: "Invalid browser subscription." });
  const r = await q(
    `INSERT INTO subscriptions (id, project_id, endpoint, subscription) VALUES ($1,$2,$3,$4)
     ON CONFLICT (project_id, endpoint) DO UPDATE SET subscription = EXCLUDED.subscription RETURNING id`,
    [uid(), projectId, String(subscription.endpoint), JSON.stringify(subscription)]);
  const subId = r.rows[0].id;
  await q("UPDATE users SET trial_subscription_id = $1 WHERE id = $2 AND trial_subscription_id IS NULL", [subId, user.id]);
  const now = await getUserBy("id", user.id);
  res.json({ ok: true, subscriptionId: subId, trialDevice: now.trialSubscriptionId === subId });
}));

// ---------- Sending ----------
app.post("/api/messages/send", requireApiKey, wrap(async (req, res) => {
  const { subscriptionId, title, body, url, country } = req.body || {};
  const sub = await getSub(subscriptionId, req.user.projectId);
  if (!sub) return res.status(404).json({ error: "Recipient browser is not subscribed to this Vico project." });
  const msgTitle = String(title || "Vico notification").slice(0, 80);
  const msgBody = String(body || "").slice(0, 500);
  if (!msgBody) return res.status(400).json({ error: "Message body is required." });
  const out = await chargeAndPush(req.user, sub, { title: msgTitle, body: msgBody, url: String(url || "/").slice(0, 500), icon: iconUrl }, country, 86400, round4(MESSAGE_USD * USD_NGN));
  if (!out.ok) return res.status(out.status).json({ error: out.error, detail: out.detail, priceNgn: out.priceNgn });
  await logMessage(req.user, sub, msgTitle, msgBody, out.usage, country);
  await recordUsage(req.user,"notifications","message.send");
  const fresh = await getUserBy("id", req.user.id);
  res.json({ ok: true, charged: out.usage.charged, cost: out.usage.cost, remainingFreeToday: trialStatus(fresh).freeRemainingToday, wallet: round4(fresh.wallet) });
}));

// ---------- OTP ----------
app.post("/api/otp/request", requireApiKey, wrap(async (req, res) => {
  const { subscriptionId, purpose, brand, country } = req.body || {};
  const sub = await getSub(subscriptionId, req.user.projectId);
  if (!sub) return res.status(404).json({ error: "Recipient browser is not subscribed to this Vico project." });
  // Limit per recipient (5 / 10 min) AND a generous cap per project, so one busy site isn't blocked by 5 total codes.
  const c = (await q(
    `SELECT (SELECT count(*) FROM otp_requests WHERE subscription_id = $1 AND created_at > now() - interval '10 minutes') AS sub_count,
            (SELECT count(*) FROM otp_requests WHERE user_id = $2 AND created_at > now() - interval '10 minutes') AS project_count`,
    [sub.id, req.user.id])).rows[0];
  if (c.sub_count >= 5) return res.status(429).json({ error: "Too many OTP requests for this recipient. Wait 10 minutes and try again." });
  if (c.project_count >= OTP_PROJECT_LIMIT) return res.status(429).json({ error: "Project OTP rate limit reached. Try again shortly." });

  const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  const requestId = uid();
  const label = String(purpose || "verification").replace(/[^\w .-]/g, "").slice(0, 40) || "verification";
  const brandName = String(brand || "Vico").replace(/[^\w .&-]/g, "").slice(0, 30) || "Vico";
  const payload = {
    title: `${brandName} verification code`,
    body: `${code} is your ${brandName} ${label} code. It expires in 5 minutes. Never share it.`,
    url: "/", icon: iconUrl, tag: "vico-otp", renotify: true, code
  };
  const out = await chargeAndPush(req.user, sub, payload, country, 300);
  if (!out.ok) return res.status(out.status).json({ error: out.error, detail: out.detail, priceNgn: out.priceNgn });
  // A new code cancels any older unused code for the same recipient.
  await q("UPDATE otp_requests SET superseded = true WHERE subscription_id = $1 AND used = false", [sub.id]);
  await q("INSERT INTO otp_requests (id, user_id, subscription_id, code_hash, expires_at, charged) VALUES ($1,$2,$3,$4,now() + interval '5 minutes',$5)",
    [requestId, req.user.id, sub.id, crypto.createHash("sha256").update(code).digest("hex"), out.usage.charged]);
  await logMessage(req.user, sub, `${brandName} verification code`, `[OTP for ${label}]`, out.usage, country);
  await recordUsage(req.user,"otp","code.request");
  const fresh = await getUserBy("id", req.user.id);
  res.json({ ok: true, requestId, expiresInSeconds: 300, charged: out.usage.charged, cost: out.usage.cost, freeRemainingToday: trialStatus(fresh).freeRemainingToday, wallet: round4(fresh.wallet) });
}));

app.post("/api/otp/verify", requireApiKey, wrap(async (req, res) => {
  const requestId = String((req.body || {}).requestId || "");
  const code = String((req.body || {}).code || "").trim();
  if (!requestId || !/^\d{6}$/.test(code)) return res.status(400).json({ error: "Provide the requestId and the 6-digit code." });
  const rec = (await q("SELECT * FROM otp_requests WHERE id = $1 AND user_id = $2", [requestId, req.user.id])).rows[0];
  if (!rec) return res.status(404).json({ error: "OTP request not found or too old. Request a new code." });
  if (rec.used) return res.status(409).json({ error: "This OTP has already been used." });
  if (rec.superseded) return res.status(410).json({ error: "A newer code was sent. Use the latest code." });
  if (Date.now() > new Date(rec.expires_at).getTime()) return res.status(410).json({ error: "This OTP has expired. Request a new code." });
  // Count this attempt atomically; refuses once 5 tries are used.
  const a = await q("UPDATE otp_requests SET attempts = attempts + 1 WHERE id = $1 AND used = false AND attempts < 5 RETURNING attempts", [requestId]);
  if (!a.rowCount) return res.status(429).json({ error: "Too many incorrect attempts. Request a new code." });
  const expected = Buffer.from(rec.code_hash, "hex");
  const actual = crypto.createHash("sha256").update(code).digest();
  if (!crypto.timingSafeEqual(expected, actual))
    return res.status(400).json({ error: "Incorrect verification code.", attemptsRemaining: Math.max(0, 5 - a.rows[0].attempts) });
  // Mark used atomically so the same code can never succeed twice, even with simultaneous requests.
  const u = await q("UPDATE otp_requests SET used = true, verified_at = now() WHERE id = $1 AND used = false RETURNING id", [requestId]);
  if (!u.rowCount) return res.status(409).json({ error: "This OTP has already been used." });
  await recordUsage(req.user,"otp","code.verify");
  res.json({ ok: true, verified: true, message: "OTP verified successfully." });
}));

app.post("/api/test-send", requireLogin, wrap(async (req, res) => {
  const sub = req.user.trialSubscriptionId && await getSub(req.user.trialSubscriptionId, req.user.projectId);
  if (!sub) return res.status(400).json({ error: "First enable browser notifications on this device." });
  const title = String(req.body.title || "Welcome to Vico SMS").slice(0, 80);
  const body = String(req.body.body || "Your Vico SMS service is connected.").slice(0, 500);
  const out = await chargeAndPush(req.user, sub, { title, body, url: "/", icon: iconUrl }, DEFAULT_COUNTRY, 86400, round4(MESSAGE_USD * USD_NGN));
  if (!out.ok) return res.status(out.status).json({ error: out.error });
  await logMessage(req.user, sub, title, body, out.usage, DEFAULT_COUNTRY);
  const fresh = await getUserBy("id", req.user.id);
  res.json({ ok: true, charged: out.usage.charged, trial: trialStatus(fresh), wallet: round4(fresh.wallet) });
}));

// ---------- Wallet top-up (Paystack, naira or dollar) ----------
async function paystack(method, endpoint, body) {
  const r = await fetch("https://api.paystack.co" + endpoint, {
    method, headers: { Authorization: `Bearer ${PAYSTACK_SECRET}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  });
  return r.json();
}
// Credits the wallet (always stored in naira) once per reference, only after Paystack confirms the exact amount and currency.
async function settlePayment(reference) {
  const payment = (await q("SELECT * FROM payments WHERE reference = $1", [reference])).rows[0];
  if (!payment) return { ok: false, error: "Unknown payment reference." };
  if (payment.status === "success") return { ok: true, already: true, amount: Number(payment.credit_ngn ?? payment.amount) };
  const v = await paystack("GET", "/transaction/verify/" + encodeURIComponent(reference));
  if (!v.status || !v.data) return { ok: false, error: "Could not verify payment with Paystack." };
  if (v.data.status !== "success") return { ok: false, error: "Payment not completed (" + v.data.status + ")." };
  const expectMinor = Number(payment.charge_minor ?? payment.amount * 100), expectCur = payment.currency || "NGN";
  // requested_amount stays at our price even when Paystack adds its fee on top for the customer.
  if (Number(v.data.requested_amount ?? v.data.amount) !== expectMinor || v.data.currency !== expectCur) return { ok: false, error: "Payment amount mismatch." };
  const credit = Number(payment.credit_ngn ?? payment.amount);
  await q(
    `WITH p AS (UPDATE payments SET status = 'success', paid_at = now() WHERE reference = $1 AND status <> 'success' RETURNING user_id)
     UPDATE users u SET wallet = u.wallet + $2 FROM p WHERE u.id = p.user_id`, [reference, credit]);
  return { ok: true, amount: credit };
}
app.post("/api/wallet/topup", requireLogin, wrap(async (req, res) => {
  if (!PAYSTACK_SECRET) return res.status(503).json({ error: "Payments are not configured yet (PAYSTACK_SECRET_KEY missing)." });
  const usd = String(req.body.currency || "").toUpperCase() === "USD";
  const amt = Number(req.body.amount);
  let creditNgn, chargeCur, chargeMinor;
  if (usd) {
    const dollars = Math.round(amt * 100) / 100;
    if (!Number.isFinite(dollars) || dollars < 1 || dollars > 330) return res.status(400).json({ error: "Enter an amount between $1 and $330." });
    creditNgn = round4(dollars * USD_NGN);
    if (PAYSTACK_USD) { chargeCur = "USD"; chargeMinor = Math.round(dollars * 100); }
    else { chargeCur = "NGN"; chargeMinor = Math.round(creditNgn * 100); } // account cannot charge dollars: charge the naira equivalent
  } else {
    const n = Math.floor(amt);
    if (!Number.isFinite(n) || n < 100 || n > 500000) return res.status(400).json({ error: "Enter an amount between ₦100 and ₦500,000." });
    creditNgn = n; chargeCur = "NGN"; chargeMinor = n * 100;
  }
  const reference = "vico_" + uid();
  let d;
  try { d = await paystack("POST", "/transaction/initialize", { email: req.user.email, amount: chargeMinor, currency: chargeCur, reference, callback_url: BASE_URL + "/recharge.html" }); }
  catch { return res.status(502).json({ error: "Could not reach Paystack. Try again." }); }
  if (!d.status) return res.status(502).json({ error: d.message || "Paystack could not start the payment." });
  await q("INSERT INTO payments (reference, user_id, amount, currency, charge_minor, credit_ngn) VALUES ($1,$2,$3,$4,$5,$6)", [reference, req.user.id, Math.round(creditNgn), chargeCur, chargeMinor, creditNgn]);
  res.json({ ok: true, url: d.data.authorization_url, chargedIn: chargeCur, creditNgn });
}));
app.get("/api/wallet/verify", requireLogin, wrap(async (req, res) => {
  const reference = String(req.query.reference || "");
  const p = (await q("SELECT 1 FROM payments WHERE reference = $1 AND user_id = $2", [reference, req.user.id])).rows[0];
  if (!p) return res.status(404).json({ error: "Payment not found." });
  let r;
  try { r = await settlePayment(reference); } catch { return res.status(502).json({ error: "Could not verify payment right now." }); }
  const fresh = await getUserBy("id", req.user.id);
  res.status(r.ok ? 200 : 400).json({ ...r, wallet: round4(fresh.wallet) });
}));
// Green/red button and recharge page. First re-checks recent unfinished payments, so money is credited
// even if the Paystack webhook is not set or the customer closed the page before returning.
app.get("/api/credit", requireLogin, wrap(async (req, res) => {
  const pending = (await q("SELECT reference FROM payments WHERE user_id = $1 AND status <> 'success' AND created_at > now() - interval '3 days' ORDER BY created_at DESC LIMIT 5", [req.user.id])).rows;
  for (const p of pending) {
    try { await settlePayment(p.reference); } catch (e) { console.error("Payment re-check failed:", e.message); }
  }
  const user = await getUserBy("id", req.user.id);
  const free = FREE_ACCOUNTS.includes(user.email);
  res.set("Cache-Control", "no-store").json({ canSend: free || user.wallet >= priceFor(DEFAULT_COUNTRY).ngn, wallet: round4(user.wallet), freeAccount: free, freeToday: trialStatus(user).freeRemainingToday });
}));
// Set this URL in Paystack Dashboard > Settings > API Keys & Webhooks: https://YOUR-VICO-URL/api/paystack/webhook
app.post("/api/paystack/webhook", wrap(async (req, res) => {
  if (!PAYSTACK_SECRET || !req.rawBody) return res.sendStatus(400);
  const sig = crypto.createHmac("sha512", PAYSTACK_SECRET).update(req.rawBody).digest("hex");
  if (sig !== req.get("x-paystack-signature")) return res.sendStatus(401);
  if (req.body.event === "charge.success" && req.body.data && req.body.data.reference) {
    try {
      const ref=req.body.data.reference;
      const bill=(await q("SELECT id FROM developer_billing WHERE reference=$1",[ref])).rows[0];
      if(bill) await q("UPDATE developer_billing SET status='active',updated_at=now() WHERE id=$1",[bill.id]);
      else await settlePayment(ref);
    } catch(e) { console.error("Webhook settle failed:",e.message); }
  }
  if(req.body.event==="subscription.create"&&req.body.data){
    const d=req.body.data;
    await q("UPDATE developer_billing SET status='active',paystack_customer_code=$1,paystack_subscription_code=$2,email_token=$3,updated_at=now() WHERE reference=$4",
      [d.customer&&d.customer.customer_code||null,d.subscription_code||null,d.email_token||null,d.reference||""]);
  }
  if(req.body.event==="subscription.disable"&&req.body.data&&req.body.data.subscription_code)
    await q("UPDATE developer_billing SET status='cancelled',updated_at=now() WHERE paystack_subscription_code=$1",[req.body.data.subscription_code]);
  if(req.body.event==="invoice.payment_failed"&&req.body.data&&req.body.data.subscription)
    await q("UPDATE developer_billing SET status='past_due',updated_at=now() WHERE paystack_subscription_code=$1",[req.body.data.subscription.subscription_code]);
  res.sendStatus(200);
}));

// ---------- Admin ----------
const adminOk = req => process.env.ADMIN_TOKEN && req.get("x-admin-token") === process.env.ADMIN_TOKEN;
app.post("/api/admin/credit", wrap(async (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Admin token is not configured or is incorrect." });
  const amount = Number(req.body.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000)
    return res.status(400).json({ error: "Provide an existing customer email and an amount in NGN (up to 1,000,000)." });
  const r = await q("UPDATE users SET wallet = wallet + $1 WHERE email = $2 RETURNING wallet", [amount, cleanEmail(req.body.email)]);
  if (!r.rowCount) return res.status(400).json({ error: "Provide an existing customer email and an amount in NGN (up to 1,000,000)." });
  res.json({ ok: true, wallet: Number(r.rows[0].wallet) });
}));
app.post("/api/admin/reload-rates", (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Admin token is not configured or is incorrect." });
  loadRates(); res.json({ ok: true, countries: Object.keys(rates.countries).length });
});


// Read-only developer command center. Protected by the same server-side admin token.
app.get("/api/admin/developer/overview", limit("admin-developer-overview", 60, 60000), wrap(async (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Admin token is not configured or is incorrect." });
  const [accounts, usage, hooks, billing, top, recent, daily] = await Promise.all([
    q(`SELECT count(*)::int AS total, count(*) FILTER (WHERE created_at >= now()-interval '30 days')::int AS new_30d FROM users`),
    q(`SELECT count(*)::int AS total, count(*) FILTER (WHERE created_at >= now()-interval '24 hours')::int AS last_24h, count(*) FILTER (WHERE created_at >= now()-interval '30 days')::int AS last_30d, count(DISTINCT user_id)::int AS active_developers FROM developer_usage`),
    q(`SELECT count(*)::int AS endpoints, count(*) FILTER (WHERE active=true)::int AS active_endpoints FROM developer_webhooks`),
    q(`SELECT count(*)::int AS total, count(*) FILTER (WHERE status='active')::int AS active, count(*) FILTER (WHERE status='past_due')::int AS past_due, count(*) FILTER (WHERE status='cancelled')::int AS cancelled, count(*) FILTER (WHERE status='pending')::int AS pending FROM developer_billing`),
    q(`SELECT u.email, u.project_id, count(du.id)::int AS requests, max(du.created_at) AS last_request FROM users u LEFT JOIN developer_usage du ON du.user_id=u.id AND du.created_at >= now()-interval '30 days' GROUP BY u.id ORDER BY requests DESC, last_request DESC NULLS LAST LIMIT 10`),
    q(`SELECT du.service, du.action, du.created_at, u.email, u.project_id FROM developer_usage du JOIN users u ON u.id=du.user_id ORDER BY du.created_at DESC LIMIT 25`),
    q(`SELECT date_trunc('day',created_at)::date AS day, count(*)::int AS requests FROM developer_usage WHERE created_at >= now()-interval '13 days' GROUP BY 1 ORDER BY 1`)
  ]);
  const delivery = (await q(`SELECT count(*)::int AS total, count(*) FILTER (WHERE status='delivered')::int AS delivered, count(*) FILTER (WHERE status IN ('failed','retrying'))::int AS attention FROM webhook_deliveries`)).rows[0];
  res.set("Cache-Control", "no-store");
  res.json({ ok:true, generatedAt:new Date().toISOString(), accounts:accounts.rows[0], usage:usage.rows[0], webhooks:hooks.rows[0], billing:billing.rows[0], deliveries:delivery, topDevelopers:top.rows, recentActivity:recent.rows, dailyUsage:daily.rows });
}));


// Admin controls: account lifecycle, key rotation, quotas, security and billing.
app.get("/api/admin/developer/accounts", limit("admin-developer-accounts", 60, 60000), wrap(async (req,res)=>{
  if(!adminOk(req)) return res.status(403).json({error:"Admin token is not configured or is incorrect."});
  const term=String(req.query.q||"").trim().toLowerCase().slice(0,120);
  const rows=(await q(`SELECT u.id,u.email,u.project_id,u.account_status,u.monthly_limit,u.created_at,
    (SELECT count(*)::int FROM developer_usage du WHERE du.user_id=u.id AND du.created_at>=date_trunc('month',now())) AS month_usage,
    (SELECT status FROM developer_billing b WHERE b.user_id=u.id ORDER BY b.updated_at DESC LIMIT 1) AS billing_status,
    (SELECT plan_code FROM developer_billing b WHERE b.user_id=u.id ORDER BY b.updated_at DESC LIMIT 1) AS plan_code
    FROM users u WHERE ($1='' OR lower(u.email) LIKE '%'||$1||'%' OR lower(u.project_id) LIKE '%'||$1||'%')
    ORDER BY u.created_at DESC LIMIT 100`,[term])).rows;
  res.set("Cache-Control","no-store"); res.json({ok:true,accounts:rows});
}));
app.post("/api/admin/developer/accounts/:id/status", wrap(async(req,res)=>{
  if(!adminOk(req)) return res.status(403).json({error:"Admin token is not configured or is incorrect."});
  const status=String(req.body.status||"");
  if(!["active","suspended"].includes(status)) return res.status(400).json({error:"Status must be active or suspended."});
  const r=await q("UPDATE users SET account_status=$1 WHERE id=$2 RETURNING id,email,account_status",[status,req.params.id]);
  if(!r.rowCount) return res.status(404).json({error:"Developer account not found."});
  await q("INSERT INTO admin_audit_logs(action,target_user_id,detail) VALUES($1,$2,$3)",[status==="suspended"?"developer.suspend":"developer.reactivate",req.params.id,"Account status changed from command center"]);
  await recordSecurityEvent(req.params.id,status==="suspended"?"account_suspended":"account_reactivated","Administrator changed account status",req.ip);
  res.json({ok:true,account:r.rows[0]});
}));
app.post("/api/admin/developer/accounts/:id/quota", wrap(async(req,res)=>{
  if(!adminOk(req)) return res.status(403).json({error:"Admin token is not configured or is incorrect."});
  const value=req.body.monthlyLimit===null?null:Number(req.body.monthlyLimit);
  if(value!==null&&(!Number.isSafeInteger(value)||value<0||value>1000000000)) return res.status(400).json({error:"Monthly limit must be a whole number from 0 to 1,000,000,000, or null to use the plan default."});
  const r=await q("UPDATE users SET monthly_limit=$1 WHERE id=$2 RETURNING id,email,monthly_limit",[value,req.params.id]);
  if(!r.rowCount) return res.status(404).json({error:"Developer account not found."});
  await q("INSERT INTO admin_audit_logs(action,target_user_id,detail) VALUES('developer.quota.update',$1,$2)",[req.params.id,`monthly_limit=${value===null?"plan default":value}`]);
  res.json({ok:true,account:r.rows[0]});
}));
app.post("/api/admin/developer/accounts/:id/key", wrap(async(req,res)=>{
  if(!adminOk(req)) return res.status(403).json({error:"Admin token is not configured or is incorrect."});
  const action=String(req.body.action||"");
  if(!["rotate","revoke"].includes(action)) return res.status(400).json({error:"Action must be rotate or revoke."});
  const replacement=secret();
  const key=action==="rotate"?replacement:null;
  const r=await q("UPDATE users SET api_key=$1 WHERE id=$2 RETURNING id,email",[replacement,req.params.id]);
  if(!r.rowCount) return res.status(404).json({error:"Developer account not found."});
  await q("INSERT INTO admin_audit_logs(action,target_user_id,detail) VALUES($1,$2,$3)",[`developer.key.${action}`,req.params.id,"API credential changed by administrator"]);
  await recordSecurityEvent(req.params.id,action==="rotate"?"api_key_rotated":"api_key_revoked","Administrator changed API credential",req.ip);
  res.json({ok:true,action,apiKey:key});
}));
app.get("/api/admin/developer/security", limit("admin-developer-security",60,60000), wrap(async(req,res)=>{
  if(!adminOk(req)) return res.status(403).json({error:"Admin token is not configured or is incorrect."});
  const events=(await q(`SELECT e.id,e.event_type,e.detail,e.ip_address,e.created_at,u.email,u.project_id
    FROM developer_security_events e LEFT JOIN users u ON u.id=e.user_id ORDER BY e.created_at DESC LIMIT 100`)).rows;
  res.set("Cache-Control","no-store"); res.json({ok:true,events});
}));
app.get("/api/admin/developer/revenue", limit("admin-developer-revenue",60,60000), wrap(async(req,res)=>{
  if(!adminOk(req)) return res.status(403).json({error:"Admin token is not configured or is incorrect."});
  const r=await q(`SELECT count(*) FILTER(WHERE status='active')::int AS active_subscriptions,
    count(*) FILTER(WHERE status='past_due')::int AS past_due,
    count(*) FILTER(WHERE status='cancelled')::int AS cancelled,
    count(*) FILTER(WHERE status='pending')::int AS pending
    FROM developer_billing`);
  const paid=await q(`SELECT count(*)::int AS successful_wallet_payments, COALESCE(sum(amount),0)::bigint AS wallet_payment_kobo
    FROM payments WHERE status='success'`);
  res.json({ok:true,subscriptions:r.rows[0],payments:paid.rows[0],currency:"NGN",note:"Subscription MRR is not inferred from Paystack plan codes; configure plan amounts and reconcile invoices in Paystack."});
}));

// =====================================================================
// Admin messaging (v2.1): send notices to Vico account holders.
// Delivery channels: in-app inbox (always), email (Resend), browser push to the account owner's own registered browser.
// Messages are never sent to customers' end-user browsers (project subscriptions).
// =====================================================================
const MAX_AUDIENCE = 5000;
function audienceQuery(aud) {
  aud = aud || {};
  const type = String(aud.type || "");
  const planOf = "(SELECT plan_code FROM developer_billing b WHERE b.user_id=u.id AND b.status='active' ORDER BY b.updated_at DESC LIMIT 1)";
  if (type === "all") return { where: "TRUE", params: [], label: "All developers" };
  if (type === "status") {
    const st = String(aud.status || "");
    if (!["active", "suspended"].includes(st)) throw Object.assign(new Error("Choose active or suspended accounts."), { status: 400 });
    return { where: "u.account_status = $1", params: [st], label: "All " + st + " accounts" };
  }
  if (type === "plan") {
    const plan = String(aud.plan || "");
    if (plan === "free") return { where: planOf + " IS NULL", params: [], label: "Free plan" };
    if (!Object.keys(PLAN_LIMITS).includes(plan)) throw Object.assign(new Error("Choose a valid plan."), { status: 400 });
    return { where: planOf + " = $1", params: [plan], label: plan[0].toUpperCase() + plan.slice(1) + " plan" };
  }
  if (type === "selected") {
    const emails = [...new Set(String(Array.isArray(aud.emails) ? aud.emails.join(",") : aud.emails || "").split(/[\s,;]+/).map(cleanEmail).filter(Boolean))];
    if (!emails.length) throw Object.assign(new Error("Enter at least one account email."), { status: 400 });
    if (emails.length > 500) throw Object.assign(new Error("Select at most 500 emails at a time."), { status: 400 });
    return { where: "u.email = ANY($1::text[])", params: [emails], label: emails.length + " selected account" + (emails.length === 1 ? "" : "s") };
  }
  throw Object.assign(new Error("Choose who should receive this message."), { status: 400 });
}
async function audienceUsers(aud) {
  const a = audienceQuery(aud);
  const rows = (await q(`SELECT u.id, u.email, u.trial_subscription_id FROM users u WHERE ${a.where} ORDER BY u.created_at LIMIT ${MAX_AUDIENCE + 1}`, a.params)).rows;
  return { rows, label: a.label };
}

app.post("/api/admin/messages/preview", limit("admin-msg-preview", 60, 60000), wrap(async (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Admin token is not configured or is incorrect." });
  const { rows, label } = await audienceUsers(req.body.audience);
  res.json({ ok: true, label, count: Math.min(rows.length, MAX_AUDIENCE), capped: rows.length > MAX_AUDIENCE, sample: rows.slice(0, 5).map(r => r.email) });
}));

app.post("/api/admin/messages", limit("admin-msg-send", 20, 60 * 60 * 1000), wrap(async (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Admin token is not configured or is incorrect." });
  const title = String(req.body.title || "").trim(), body = String(req.body.body || "").trim();
  if (!title || title.length > 120) return res.status(400).json({ error: "Enter a title of up to 120 characters." });
  if (!body || body.length > 2000) return res.status(400).json({ error: "Enter a message of up to 2,000 characters." });
  const ch = req.body.channels || {}, wantEmail = ch.email === true, wantPush = ch.push === true;
  if (wantEmail && !process.env.RESEND_API_KEY) return res.status(400).json({ error: "Email is not configured on the server (RESEND_API_KEY is missing). Untick Email or add the key." });
  if (wantPush && !hasPushKeys) return res.status(400).json({ error: "Browser push is not configured on the server (VAPID keys are missing). Untick Push or add the keys." });
  const { rows, label } = await audienceUsers(req.body.audience);
  if (!rows.length) return res.status(400).json({ error: "No accounts match this audience." });
  if (rows.length > MAX_AUDIENCE) return res.status(400).json({ error: "This audience is larger than " + MAX_AUDIENCE + " accounts. Narrow it down." });
  const m = (await q(`INSERT INTO admin_messages(title,body,audience,audience_detail,send_inapp,send_email,send_push,recipients)
    VALUES($1,$2,$3,$4,true,$5,$6,$7) RETURNING id`, [title, body, String((req.body.audience || {}).type), label, wantEmail, wantPush, rows.length])).rows[0];
  await q("INSERT INTO user_notifications(user_id,message_id,title,body) SELECT u,$2::bigint,$3::text,$4::text FROM unnest($1::text[]) AS u", [rows.map(r => r.id), m.id, title, body]);
  await q("INSERT INTO admin_audit_logs(action,detail) VALUES('message.send',$1)", [`message #${m.id} to ${label} (${rows.length} accounts); email=${wantEmail} push=${wantPush}`]);
  res.json({ ok: true, id: m.id, recipients: rows.length, status: wantEmail || wantPush ? "sending" : "done" });
  // Email / push go out in the background so the page is not left waiting.
  finishMessage(m.id, rows, title, body, wantEmail, wantPush).catch(e => console.error("Admin message delivery:", e.message));
}));

async function finishMessage(id, users, title, body, wantEmail, wantPush) {
  const c = { email_sent: 0, email_failed: 0, push_sent: 0, push_failed: 0, push_skipped: 0 };
  if (wantPush) {
    for (const u of users) {
      const sub = u.trial_subscription_id && (await q("SELECT id, subscription FROM subscriptions WHERE id = $1", [u.trial_subscription_id])).rows[0];
      if (!sub) { c.push_skipped++; continue; }
      try { await webpush.sendNotification(sub.subscription, JSON.stringify({ title, body: body.slice(0, 300), url: "/dashboard.html#inbox", icon: iconUrl }), { TTL: 86400 }); c.push_sent++; }
      catch (err) { c.push_failed++; if (err.statusCode === 404 || err.statusCode === 410) await dropSubscription({ id: sub.id }); }
    }
  }
  if (wantEmail) {
    for (const u of users) {
      try {
        const d = await deliver("email", u.email, body + "\n\n— The Vico team", title);
        if (d.ok) c.email_sent++; else c.email_failed++;
      } catch { c.email_failed++; }
      await new Promise(r => setTimeout(r, 550));   // stay under the email provider's rate limit
    }
  }
  await q(`UPDATE admin_messages SET email_sent=$2, email_failed=$3, push_sent=$4, push_failed=$5, push_skipped=$6, status='done', finished_at=now() WHERE id=$1`,
    [id, c.email_sent, c.email_failed, c.push_sent, c.push_failed, c.push_skipped]);
}

app.get("/api/admin/messages", limit("admin-msg-list", 60, 60000), wrap(async (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Admin token is not configured or is incorrect." });
  const rows = (await q(`SELECT m.*, (SELECT count(*)::int FROM user_notifications n WHERE n.message_id = m.id AND n.read_at IS NOT NULL) AS read_count
    FROM admin_messages m ORDER BY m.created_at DESC LIMIT 50`)).rows;
  res.set("Cache-Control", "no-store");
  res.json({ ok: true, emailConfigured: Boolean(process.env.RESEND_API_KEY), pushConfigured: hasPushKeys, messages: rows });
}));

// ----- what a developer sees: their "From Vico" inbox -----
app.get("/api/notifications", requireLogin, wrap(async (req, res) => {
  const items = (await q("SELECT id, title, body, created_at, read_at FROM user_notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50", [req.user.id])).rows;
  const unread = Number((await q("SELECT count(*) AS n FROM user_notifications WHERE user_id = $1 AND read_at IS NULL", [req.user.id])).rows[0].n);
  res.set("Cache-Control", "no-store");
  res.json({ unread, items: items.map(i => ({ id: String(i.id), title: i.title, body: i.body, createdAt: i.created_at, read: Boolean(i.read_at) })) });
}));
app.post("/api/notifications/read", requireLogin, wrap(async (req, res) => {
  if (req.body.all === true) await q("UPDATE user_notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL", [req.user.id]);
  else {
    const id = String(req.body.id || "");
    if (!/^\d{1,18}$/.test(id)) return res.status(400).json({ error: "Invalid notification." });
    await q("UPDATE user_notifications SET read_at = now() WHERE id = $1 AND user_id = $2 AND read_at IS NULL", [id, req.user.id]);
  }
  res.json({ ok: true });
}));


// =====================================================================
// Vico platform API (v1): tokens, OTP by SMS / email, chat, security tools
// Vico OTP URL = BASE_URL + "/v1/otp"
// =====================================================================
const TEST_DAYS = 7, TEST_MAX_SENDS = 20;
const REAL_TOKEN_MIN_NGN = Number(process.env.REAL_TOKEN_MIN_NGN || 1000); // wallet needed to unlock a real token
const sha = s => crypto.createHash("sha256").update(String(s)).digest("hex");
const v1Limit = limit("v1", 600, 60 * 1000);
const dialOf = c => (rates.countries[c] || {}).dial || "";
const payUrl = BASE_URL + "/dashboard.html#wallet";

app.get("/api/countries", (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.json(Object.entries(rates.countries).map(([code, e]) => ({ code, name: e.name, dial: e.dial, usd: vicoUsd(e) })).sort((a, b) => a.name.localeCompare(b.name)));
});
app.get("/api/services", (req, res) => res.json({ usdToNgn: USD_NGN, baseUrl: BASE_URL, otpUrl: BASE_URL + "/v1/otp", chatUrl: BASE_URL + "/api/developer/chat", qrUrl: BASE_URL + "/api/developer/qr", securityUrl: BASE_URL + "/v1/security",
  smsConfigured: Boolean(process.env.INFOBIP_API_KEY), emailConfigured: Boolean(process.env.RESEND_API_KEY), emailUsd: EMAIL_USD, emailNgn: round4(EMAIL_USD * USD_NGN), testDays: TEST_DAYS, realTokenMinNgn: REAL_TOKEN_MIN_NGN }));

// ----- token management (dashboard, logged in) -----
const mapTok = t => ({ id: t.id, kind: t.kind, country: t.country, dial: t.dial, testPhone: t.test_phone, hint: t.token_hint, uses: t.uses, revoked: t.revoked,
  createdAt: t.created_at, expiresAt: t.expires_at, expired: t.kind === "test" && new Date(t.expires_at) < new Date() });
app.get("/api/tokens", requireLogin, wrap(async (req, res) => {
  const rows = (await q("SELECT * FROM api_tokens WHERE user_id = $1 ORDER BY created_at DESC", [req.user.id])).rows;
  res.json({ tokens: rows.map(mapTok), testDays: TEST_DAYS, realTokenMinNgn: REAL_TOKEN_MIN_NGN });
}));
app.post("/api/tokens/test", requireLogin, limit("mktoken", 20, 3600000), wrap(async (req, res) => {
  const country = String(req.body.country || "").toUpperCase();
  const phone = String(req.body.phone || "").replace(/\D/g, "");
  if (!rates.countries[country]) return res.status(400).json({ error: "Select a country code." });
  if (phone.length < 6 || phone.length > 14) return res.status(400).json({ error: "Enter your test phone number (digits only, without the country code)." });
  const old = (await q("SELECT expires_at FROM api_tokens WHERE user_id = $1 AND kind = 'test' AND country = $2 ORDER BY created_at DESC LIMIT 1", [req.user.id, country])).rows[0];
  if (old) {
    const expired = new Date(old.expires_at) < new Date();
    return res.status(expired ? 402 : 409).json({ error: expired ? "Your test OTP for this country has expired. Proceed to payment to get a real-time token." : "You already have an active test token for this country.", payUrl });
  }
  const token = "vt_test_" + crypto.randomBytes(24).toString("hex");
  await q("INSERT INTO api_tokens (id, user_id, kind, country, dial, test_phone, token_hash, token_hint, expires_at) VALUES ($1,$2,'test',$3,$4,$5,$6,$7, now() + ($8 || ' days')::interval)",
    [uid(), req.user.id, country, dialOf(country), phone, sha(token), token.slice(0, 12) + "…" + token.slice(-4), String(TEST_DAYS)]);
  res.json({ ok: true, token, validDays: TEST_DAYS, note: "Copy this token now. It is shown only once." });
}));
app.post("/api/tokens/real", requireLogin, limit("mktoken", 20, 3600000), wrap(async (req, res) => {
  if (!FREE_ACCOUNTS.includes(req.user.email) && req.user.wallet < REAL_TOKEN_MIN_NGN)
    return res.status(402).json({ error: `Your test OTP period is for testing only. Proceed to payment: fund your wallet with at least ₦${REAL_TOKEN_MIN_NGN} to get a real-time token.`, payUrl });
  const token = "vt_live_" + crypto.randomBytes(24).toString("hex");
  await q("INSERT INTO api_tokens (id, user_id, kind, country, token_hash, token_hint) VALUES ($1,$2,'live','ALL',$3,$4)", [uid(), req.user.id, sha(token), token.slice(0, 12) + "…" + token.slice(-4)]);
  res.json({ ok: true, token, note: "Copy this token now. It is shown only once. Each OTP is charged from your wallet." });
}));
app.delete("/api/tokens/:id", requireLogin, wrap(async (req, res) => {
  await q("UPDATE api_tokens SET revoked = true WHERE id = $1 AND user_id = $2", [req.params.id, req.user.id]);
  res.json({ ok: true });
}));

// ----- v1 authentication: X-Vico-Token (test or real) or X-Vico-API-Key (real) -----
const tokenAuth = wrap(async (req, res, next) => {
  const raw = req.get("x-vico-token") || "", key = req.get("x-vico-api-key") || "";
  if (raw) {
    const t = (await q("SELECT * FROM api_tokens WHERE token_hash = $1 AND NOT revoked", [sha(raw)])).rows[0];
    if (!t) return res.status(401).json({ error: "Invalid Vico token." });
    if (t.kind === "test" && new Date(t.expires_at) < new Date())
      return res.status(402).json({ error: "Your test OTP has expired. Proceed to payment to get a real-time token.", code: "TEST_EXPIRED", payUrl });
    const tu = await getUserBy("id", t.user_id);
    if (!tu) return res.status(401).json({ error: "Invalid Vico token." });
    if (!(await apiGate(tu, req, res))) return;
    req.user = tu; req.tok = t; return next();
  }
  const owner = key && await getUserBy("api_key", key);
  if (!owner) return res.status(401).json({ error: "Send your token in the X-Vico-Token header." });
  if (!(await apiGate(owner, req, res))) return;
  req.user = owner; req.tok = { kind: "live", country: "ALL" }; next();
});

// ----- delivery providers (set keys in Render environment) -----
async function deliver(channel, to, text, subject) {
  if (channel === "sms") {
    if (!process.env.INFOBIP_API_KEY || !process.env.INFOBIP_BASE_URL) return { configured: false };
    const r = await fetch(process.env.INFOBIP_BASE_URL.replace(/\/$/, "") + "/sms/2/text/advanced", { method: "POST",
      headers: { Authorization: "App " + process.env.INFOBIP_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ messages: [{ from: process.env.SMS_SENDER_ID || "Vico", destinations: [{ to }], text }] }) });
    return { configured: true, ok: r.ok };
  }
  if (!process.env.RESEND_API_KEY) return { configured: false };
  const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + process.env.RESEND_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ from: process.env.MAIL_FROM || "Vico <no-reply@vicopay.live>", to: [to], subject, text }) });
  return { configured: true, ok: r.ok };
}

// ----- OTP: POST /v1/otp/send and /v1/otp/verify -----
app.post("/v1/otp/send", v1Limit, tokenAuth, wrap(async (req, res) => {
  const b = req.body || {}, ch = String(b.channel || "sms").toLowerCase(), tok = req.tok, test = tok.kind === "test";
  if (!["sms", "email"].includes(ch)) return res.status(400).json({ error: "channel must be sms or email. (Browser push OTP uses /api/otp/request.)" });
  let dest = String(b.to || "").trim(), country = String(b.country || "").toUpperCase();
  if (ch === "email") {
    dest = cleanEmail(dest);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(dest)) return res.status(400).json({ error: "Enter a valid email address in 'to'." });
  } else {
    dest = dest.replace(/\D/g, "");
    if (dest.length < 7 || dest.length > 15) return res.status(400).json({ error: "'to' must be a full phone number with country code, e.g. 2348012345678." });
    if (!country) { const hit = Object.entries(rates.countries).filter(([, e]) => dest.startsWith(e.dial)).sort((a, c) => c[1].dial.length - a[1].dial.length)[0]; country = hit ? hit[0] : ""; }
  }
  if (ch === "email" && !country) country = DEFAULT_COUNTRY;
  if (test) {
    if (ch === "sms" && (country !== tok.country || dest !== tok.dial + tok.test_phone)) return res.status(403).json({ error: `This test token only sends to your test number (+${tok.dial}${tok.test_phone}).` });
    if (ch === "email" && dest !== req.user.email) return res.status(403).json({ error: "Test tokens only send email to your account email address." });
    if (tok.uses >= TEST_MAX_SENDS) return res.status(429).json({ error: "Test send limit reached. Proceed to payment to get a real-time token.", payUrl });
  }
  const dh = sha(ch + ":" + dest);
  const c = (await q("SELECT count(*) AS n FROM otp_codes WHERE destination_hash = $1 AND created_at > now() - interval '10 minutes'", [dh])).rows[0];
  if (c.n >= 5) return res.status(429).json({ error: "Too many codes for this recipient. Wait 10 minutes." });

  const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  const brand = String(b.brand || "Vico").replace(/[^\w .&-]/g, "").slice(0, 30) || "Vico";
  const text = `${code} is your ${brand} verification code. It expires in 5 minutes. Never share it.`;
  // Charge (live only): SMS by country price, email at the flat email price. Atomic, refunded if delivery fails.
  let cost = 0;
  if (!test && !FREE_ACCOUNTS.includes(req.user.email)) {
    cost = ch === "email" ? round4(EMAIL_USD * USD_NGN) : priceFor(country).ngn;
    const w = await q("UPDATE users SET wallet = wallet - $1 WHERE id = $2 AND wallet >= $1 RETURNING wallet", [cost, req.user.id]);
    if (!w.rowCount) return res.status(402).json({ error: "Wallet balance too low for this OTP. Proceed to payment.", priceNgn: cost, payUrl });
  }
  let d;
  try { d = await deliver(ch, ch === "sms" ? dest : dest, text, `${brand} verification code`); } catch { d = { configured: true, ok: false }; }
  const simulated = !d.configured && test;
  if ((!d.configured && !test) || (d.configured && !d.ok)) {
    if (cost) await q("UPDATE users SET wallet = wallet + $1 WHERE id = $2", [cost, req.user.id]);
    return res.status(d.configured ? 502 : 503).json({ error: d.configured ? "The provider could not deliver this message." : `${ch === "sms" ? "SMS" : "Email"} delivery is not configured on the server yet (provider key missing).` });
  }
  const id = uid();
  await q("UPDATE otp_codes SET superseded = true WHERE destination_hash = $1 AND used = false", [dh]);
  await q("INSERT INTO otp_codes (id, user_id, token_id, channel, destination_hash, country, code_hash, expires_at, cost, mode) VALUES ($1,$2,$3,$4,$5,$6,$7, now() + interval '5 minutes',$8,$9)",
    [id, req.user.id, tok.id || null, ch, dh, country, sha(code), cost, test ? "test" : "live"]);
  if (test) await q("UPDATE api_tokens SET uses = uses + 1 WHERE id = $1", [tok.id]);
  recordUsage(req.user, "otp", "otp.send." + ch).catch(() => {});
  emitDeveloperEvent(req.user.id, "otp.sent", { requestId: id, channel: ch, country, mode: test ? "test" : "live" }).catch(() => {});
  const out = { ok: true, requestId: id, channel: ch, mode: test ? "test" : "live", expiresInSeconds: 300, cost, costUsd: round6(cost / USD_NGN) };
  if (simulated) { out.simulated = true; out.testCode = code; out.note = "Provider not configured: simulated test send. The code is returned here for testing only."; }
  res.json(out);
}));
app.post("/v1/otp/verify", v1Limit, tokenAuth, wrap(async (req, res) => {
  const id = String((req.body || {}).requestId || ""), code = String((req.body || {}).code || "").trim();
  if (!id || !/^\d{6}$/.test(code)) return res.status(400).json({ error: "Provide the requestId and the 6-digit code." });
  const r = (await q("SELECT * FROM otp_codes WHERE id = $1 AND user_id = $2", [id, req.user.id])).rows[0];
  if (!r) return res.status(404).json({ error: "OTP request not found or too old." });
  if (r.used) return res.status(409).json({ error: "This OTP has already been used." });
  if (r.superseded) return res.status(410).json({ error: "A newer code was sent. Use the latest code." });
  if (new Date(r.expires_at) < new Date()) return res.status(410).json({ error: "This OTP has expired. Request a new code." });
  const a = await q("UPDATE otp_codes SET attempts = attempts + 1 WHERE id = $1 AND used = false AND attempts < 5 RETURNING attempts", [id]);
  if (!a.rowCount) return res.status(429).json({ error: "Too many incorrect attempts. Request a new code." });
  if (!crypto.timingSafeEqual(Buffer.from(r.code_hash, "hex"), Buffer.from(sha(code), "hex")))
    return res.status(400).json({ error: "Incorrect verification code.", attemptsRemaining: Math.max(0, 5 - a.rows[0].attempts) });
  const u = await q("UPDATE otp_codes SET used = true WHERE id = $1 AND used = false RETURNING id", [id]);
  if (!u.rowCount) return res.status(409).json({ error: "This OTP has already been used." });
  recordUsage(req.user, "otp", "otp.verify").catch(() => {});
  emitDeveloperEvent(req.user.id, "otp.verified", { requestId: id }).catch(() => {});
  res.json({ ok: true, verified: true });
}));

// ----- Security tools other websites can call -----
const DISPOSABLE = new Set(["mailinator.com", "10minutemail.com", "guerrillamail.com", "tempmail.com", "yopmail.com", "trashmail.com", "sharklasers.com", "throwawaymail.com"]);
app.post("/v1/security/password-check", v1Limit, tokenAuth, wrap(async (req, res) => {
  recordUsage(req.user, "security", "password.check").catch(() => {});
  const p = String((req.body || {}).password || "");
  if (!p) return res.status(400).json({ error: "password is required." });
  const issues = []; let score = 0;
  if (p.length >= 8) score++; else issues.push("Use at least 8 characters.");
  if (p.length >= 12) score++;
  if (/[a-z]/.test(p) && /[A-Z]/.test(p)) score++; else issues.push("Mix upper and lower case.");
  if (/\d/.test(p)) score++; else issues.push("Add a number.");
  if (/[^\w\s]/.test(p)) score++; else issues.push("Add a symbol.");
  if (/(.)\1{2,}|1234|password|qwerty/i.test(p)) { score = Math.max(0, score - 2); issues.push("Avoid repeats and common patterns."); }
  let breachedCount = null;   // k-anonymity: only the first 5 characters of the hash leave the server
  try {
    const h = crypto.createHash("sha1").update(p).digest("hex").toUpperCase();
    const t = await (await fetch("https://api.pwnedpasswords.com/range/" + h.slice(0, 5), { signal: AbortSignal.timeout(4000) })).text();
    const line = t.split(/\r?\n/).find(l => l.startsWith(h.slice(5))); breachedCount = line ? Number(line.split(":")[1]) : 0;
    if (breachedCount) { score = Math.min(score, 1); issues.push("This password appears in known data breaches."); }
  } catch {}
  res.json({ ok: true, score, rating: ["very weak", "weak", "fair", "good", "strong", "very strong"][Math.max(0, Math.min(5, score))], issues, breachedCount });
}));
app.post("/v1/security/email-check", v1Limit, tokenAuth, wrap(async (req, res) => {
  recordUsage(req.user, "security", "email.check").catch(() => {});
  const email = cleanEmail((req.body || {}).email), valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  if (!valid) return res.json({ ok: true, valid: false });
  const domain = email.split("@")[1]; let mx = false;
  try { mx = (await require("dns").promises.resolveMx(domain)).length > 0; } catch {}
  res.json({ ok: true, valid: true, domain, hasMailServer: mx, disposable: DISPOSABLE.has(domain) });
}));
app.post("/v1/security/phone-check", v1Limit, tokenAuth, wrap(async (req, res) => {
  recordUsage(req.user, "security", "phone.check").catch(() => {});
  const n = String((req.body || {}).phone || "").replace(/\D/g, "");
  const hit = Object.entries(rates.countries).filter(([, e]) => n.startsWith(e.dial)).sort((a, c) => c[1].dial.length - a[1].dial.length)[0];
  res.json({ ok: true, plausible: n.length >= 7 && n.length <= 15 && Boolean(hit), country: hit ? hit[0] : null, name: hit ? hit[1].name : null, otpPriceUsd: hit ? priceFor(hit[0]).usd : null });
}));

app.get("/health", wrap(async (req, res) => {
  let database = "ok";
  try { await q("SELECT 1"); } catch (e) { database = "error: " + e.message; }
  res.status(database === "ok" ? 200 : 503).json({ status: database === "ok" ? "ok" : "degraded", service: "Vico SMS", database, pushConfigured: hasPushKeys, paymentsConfigured: Boolean(PAYSTACK_SECRET) });
}));
app.get("*", (req, res) => res.sendFile(path.join(__dirname, "index.html")));
// Last resort: malformed JSON etc. still answers in JSON.
app.use((err, req, res, next) => { console.error(err); if (!res.headersSent) res.status(err.status || 500).json({ error: err.status === 400 ? "Invalid request." : "Server error. Please try again." }); });

// Tidy old data every 10 minutes: expired OTP records after 1 hour, messages after 90 days.
setInterval(() => {
  q("DELETE FROM otp_requests WHERE created_at < now() - interval '1 hour'").catch(() => {});
  q("DELETE FROM otp_codes WHERE created_at < now() - interval '1 hour'").catch(() => {});
  q("DELETE FROM messages WHERE sent_at < now() - interval '90 days'").catch(() => {});
}, 600000).unref();

if (process.env.NODE_ENV === "production") {
  const missing = ["SESSION_SECRET", "ADMIN_TOKEN"].filter(k => !process.env[k] || String(process.env[k]).length < 32);
  if (missing.length) { console.error("Production startup blocked: set strong (32+ character) " + missing.join(" and ") + "."); process.exit(1); }
}
init().then(() => {
  // Retry failed webhook deliveries with bounded exponential backoff; each retry is a new auditable delivery.
  const retryWebhookDeliveries = async () => {
    const due=(await q(`SELECT d.*,w.endpoint,w.secret,w.events,w.active
      FROM webhook_deliveries d JOIN developer_webhooks w ON w.id=d.webhook_id
      WHERE d.status='failed' AND d.attempts < 5 AND d.next_attempt_at <= now() AND w.active=true
      ORDER BY d.next_attempt_at ASC LIMIT 20`)).rows;
    for(const d of due) {
      await q("UPDATE webhook_deliveries SET status='retrying',attempts=attempts+1,next_attempt_at=NULL WHERE id=$1",[d.id]);
      // Reuse the original event and payload, creating a separate history row for this retry.
      deliverOne(d,d.event,d.payload).catch(e=>{console.error("Webhook retry:",e.message);q("UPDATE webhook_deliveries SET status='failed',next_attempt_at=NULL WHERE id=$1",[d.id]).catch(()=>{});});
    }
  };
  setInterval(()=>retryWebhookDeliveries().catch(e=>console.error("Webhook retry worker:",e.message)),60000).unref();
  app.listen(PORT, () => console.log(`Vico SMS is running at ${BASE_URL} (database connected)`));
}).catch(err => {
  console.error("Could not connect to the database. Check DATABASE_URL (Neon connection string).");
  console.error("code:", err.code, "| message:", err.message || "(empty)");
  (err.errors || []).forEach(e => console.error(" -", e.code, e.address || "", e.port || "", e.message || ""));
  process.exit(1);
});
