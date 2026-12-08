require("dotenv").config();
const express = require("express");
const session = require("express-session");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const webpush = require("web-push");

const app = express();
// Render (and most hosts) sit behind a proxy. Without this, secure cookies/sessions break online.
app.set("trust proxy", 1);

const PORT = Number(process.env.PORT || 3000);
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
// On Render, point DATA_DIR at a mounted Disk (e.g. /var/data) or your data is wiped on every deploy.
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "vico-data.json");
const RATES_FILE = path.join(__dirname, "rates.json");
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- Pricing settings ----------
const USD_NGN = Number(process.env.USD_NGN_RATE || 1500);            // set to today's rate
const DISCOUNT_PERCENT = Number(process.env.DISCOUNT_PERCENT || 5);  // how far below Infobip you price
const FALLBACK_PRICE_USD = Number(process.env.FALLBACK_PRICE_USD || 0.004); // used until a country is in rates.json
const DEFAULT_COUNTRY = (process.env.DEFAULT_COUNTRY || "NG").toUpperCase();
const OTP_PROJECT_LIMIT = Number(process.env.OTP_PROJECT_LIMIT || 60); // per project per 10 minutes
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY || "";
// Accounts that never pay or use the trial (your own sites, e.g. VicoPay). Comma-separated login emails.
const FREE_ACCOUNTS = String(process.env.FREE_ACCOUNTS || "").split(",").map(x => x.trim().toLowerCase()).filter(Boolean);

const round4 = n => Math.round(n * 1e4) / 1e4;

let rates = { countries: {} };
function loadRates() {
  try { rates = JSON.parse(fs.readFileSync(RATES_FILE, "utf8")); if (!rates.countries) rates.countries = {}; }
  catch { rates = { countries: {} }; }
}
loadRates();

// Vico price = Infobip price minus DISCOUNT_PERCENT (at least 0.0001 less). 0.0037 -> 0.0035.
// A country can set "vicoUsd" directly to override the rule.
function vicoUsd(entry) {
  if (!entry) return null;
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

// ---------- Storage ----------
const emptyDb = () => ({ users: [], subscriptions: [], messages: [], otpRequests: [], payments: [], apiLogs: [] });
function loadDb() {
  try { return { ...emptyDb(), ...JSON.parse(fs.readFileSync(DATA_FILE, "utf8")) }; }
  catch { return emptyDb(); }
}
let db = loadDb();
function saveDb() {
  const now = Date.now();
  db.otpRequests = db.otpRequests.filter(o => now - Date.parse(o.createdAt) < 60 * 60 * 1000);
  db.messages = db.messages.slice(-5000);
  const temp = DATA_FILE + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(db, null, 2));
  fs.renameSync(temp, DATA_FILE);
}

const publicKey = process.env.VAPID_PUBLIC_KEY || "";
const privateKey = process.env.VAPID_PRIVATE_KEY || "";
const hasPushKeys = Boolean(publicKey && privateKey);
if (hasPushKeys) webpush.setVapidDetails(process.env.VAPID_SUBJECT || "mailto:admin@example.com", publicKey, privateKey);

// ---------- Middleware ----------
app.use(express.json({ limit: "1mb", verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true }));
app.use(session({
  secret: process.env.SESSION_SECRET || "change-this-development-secret",
  resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: 7 * 24 * 60 * 60 * 1000 }
}));

// Customer websites run on other domains, so the browser-facing endpoints must allow cross-origin calls.
app.use(["/api/push/subscribe", "/api/config", "/api/pricing"], (req, res, next) => {
  res.set({ "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Allow-Methods": "GET,POST,OPTIONS" });
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
app.use(express.static(path.join(__dirname, "public")));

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

const dayMs = 24 * 60 * 60 * 1000;
const trialDays = 10;
const freePerDay = 10;
const uid = () => crypto.randomBytes(16).toString("hex");
const secret = () => "vico_" + crypto.randomBytes(32).toString("hex");
const todayKey = () => new Date().toISOString().slice(0, 10);
const cleanEmail = v => String(v || "").trim().toLowerCase();
const safeUser = u => ({ id: u.id, email: u.email, projectId: u.projectId, wallet: round4(u.wallet || 0), createdAt: u.createdAt });

function requireLogin(req, res, next) {
  const user = db.users.find(u => u.id === req.session.userId);
  if (!user) return res.status(401).json({ error: "Please log in." });
  req.user = user; next();
}
function requireApiKey(req, res, next) {
  const key = req.get("x-vico-api-key") || "";
  const user = key && db.users.find(u => u.apiKey === key);
  if (!user) return res.status(401).json({ error: "Invalid Vico API key." });
  req.user = user; next();
}
function trialStatus(user) {
  const elapsed = Date.now() - new Date(user.createdAt).getTime();
  const daysPassed = Math.max(0, Math.floor(elapsed / dayMs));
  const active = daysPassed < trialDays;
  const key = todayKey();
  if (!user.dailyUsage || user.dailyUsage.date !== key) user.dailyUsage = { date: key, count: 0 };
  return { active, daysRemaining: Math.max(0, trialDays - daysPassed), freeRemainingToday: active ? Math.max(0, freePerDay - user.dailyUsage.count) : 0 };
}

// Free trial: only to the first browser registered on the account. Everything else is charged from the wallet.
function charge(user, subscriptionId, country) {
  if (FREE_ACCOUNTS.includes(user.email)) return { ok: true, charged: false, cost: 0, free: true };
  const trial = trialStatus(user);
  if (trial.active && trial.freeRemainingToday > 0 && user.trialSubscriptionId === subscriptionId) {
    user.dailyUsage.count += 1;
    return { ok: true, charged: false, cost: 0 };
  }
  const price = priceFor(country);
  if ((user.wallet || 0) + 1e-9 < price.ngn) {
    let error;
    if (!trial.active) error = "Your free trial has ended. Add wallet funds to keep sending.";
    else if (user.trialSubscriptionId !== subscriptionId) error = "Free trial messages only go to the first browser registered on your account. Add wallet funds to send to other devices.";
    else error = "Today's 10 free messages are used up. They reset tomorrow, or add wallet funds.";
    return { ok: false, status: 402, error, priceNgn: price.ngn };
  }
  user.wallet = round4((user.wallet || 0) - price.ngn);
  return { ok: true, charged: true, cost: price.ngn };
}
function refund(user, usage) {
  if (usage.free) return;
  if (usage.charged) user.wallet = round4((user.wallet || 0) + usage.cost);
  else user.dailyUsage.count = Math.max(0, user.dailyUsage.count - 1);
}
function dropSubscription(sub) {
  db.subscriptions = db.subscriptions.filter(s => s.id !== sub.id);
  // If the dead browser was the trial device, free the slot so the owner can re-subscribe.
  db.users.forEach(u => { if (u.trialSubscriptionId === sub.id) u.trialSubscriptionId = null; });
}

// Charge, push, and refund automatically if delivery fails.
async function chargeAndPush(user, sub, payload, country, ttl) {
  if (!hasPushKeys) return { ok: false, status: 503, error: "Browser push is not configured on the server (VAPID keys missing)." };
  const usage = charge(user, sub.id, country);
  if (!usage.ok) return usage;
  try {
    await webpush.sendNotification(sub.subscription, JSON.stringify(payload), { TTL: ttl, urgency: "high" });
    return { ok: true, usage };
  } catch (err) {
    refund(user, usage);
    if (err.statusCode === 404 || err.statusCode === 410) dropSubscription(sub);
    saveDb();
    return { ok: false, status: 502, error: "The browser could not receive this notification. It may have unsubscribed or be offline.", detail: err.statusCode || "delivery_failed" };
  }
}
const iconUrl = BASE_URL + "/icons/icon-192.png";
const logMessage = (user, sub, title, body, usage, country) =>
  db.messages.push({ id: uid(), userId: user.id, subscriptionId: sub.id, title, body, country: priceFor(country).country, cost: usage.cost, sentAt: new Date().toISOString(), charged: usage.charged });

// ---------- Public info ----------
app.get("/api/config", (req, res) => res.json({ pushEnabled: hasPushKeys, vapidPublicKey: publicKey }));
app.get("/api/pricing", (req, res) => {
  const countries = Object.entries(rates.countries)
    .map(([code, e]) => ({ code, name: e.name || code, usd: vicoUsd(e) }))
    .filter(c => c.usd !== null)
    .map(c => ({ ...c, ngn: round4(c.usd * USD_NGN) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const fb = priceFor("ZZ");
  res.json({ usdToNgn: USD_NGN, discountPercent: DISCOUNT_PERCENT, fallbackUsd: fb.usd, fallbackNgn: fb.ngn, countries });
});

// ---------- Accounts ----------
app.get("/api/me", requireLogin, (req, res) => {
  const t = trialStatus(req.user); saveDb();
  const recent = db.messages.filter(m => m.userId === req.user.id).slice(-10).reverse()
    .map(m => ({ sentAt: m.sentAt, title: m.title, country: m.country, cost: m.cost || 0, charged: m.charged }));
  res.json({ user: { ...safeUser(req.user), apiKey: req.user.apiKey }, trial: t, pushEnabled: hasPushKeys, paymentsEnabled: Boolean(PAYSTACK_SECRET), recent, baseUrl: BASE_URL });
});
app.post("/api/register", limit("register", 10, 60 * 60 * 1000), async (req, res) => {
  const email = cleanEmail(req.body.email);
  const password = String(req.body.password || "");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 8)
    return res.status(400).json({ error: "Enter a valid email and a password of at least 8 characters." });
  if (db.users.some(u => u.email === email)) return res.status(409).json({ error: "That email is already registered." });
  const user = {
    id: uid(), email, passwordHash: await bcrypt.hash(password, 12),
    projectId: "vp_" + crypto.randomBytes(8).toString("hex"),
    apiKey: secret(), wallet: 0, createdAt: new Date().toISOString(),
    dailyUsage: { date: todayKey(), count: 0 }, trialSubscriptionId: null
  };
  db.users.push(user); req.session.userId = user.id; saveDb();
  res.json({ ok: true, user: safeUser(user) });
});
app.post("/api/login", limit("login", 15, 15 * 60 * 1000), async (req, res) => {
  const user = db.users.find(u => u.email === cleanEmail(req.body.email));
  if (!user || !(await bcrypt.compare(String(req.body.password || ""), user.passwordHash)))
    return res.status(401).json({ error: "Email or password is incorrect." });
  req.session.userId = user.id; res.json({ ok: true });
});
app.post("/api/logout", (req, res) => req.session.destroy(() => res.json({ ok: true })));
app.post("/api/key/regenerate", requireLogin, (req, res) => {
  req.user.apiKey = secret(); saveDb(); res.json({ ok: true, apiKey: req.user.apiKey });
});

// ---------- Browser subscription ----------
const subscribeLimit = limit("subscribe", 40, 60 * 60 * 1000);
// A customer's own server (sending its API key) subscribes many users from ONE address, so it is not limited like an anonymous visitor.
const trustedOrLimited = (req, res, next) => {
  const key = req.get("x-vico-api-key") || "";
  const owner = key && db.users.find(u => u.apiKey === key && u.projectId === (req.body || {}).projectId);
  return owner ? next() : subscribeLimit(req, res, next);
};
app.post("/api/push/subscribe", trustedOrLimited, (req, res) => {
  const { projectId, subscription } = req.body || {};
  const user = db.users.find(u => u.projectId === projectId);
  if (!user) return res.status(404).json({ error: "Unknown Vico project ID." });
  if (!hasPushKeys) return res.status(503).json({ error: "Browser push is not configured yet. Add VAPID keys to the server environment and restart." });
  if (!subscription || !subscription.endpoint || !subscription.keys || !subscription.keys.p256dh || !subscription.keys.auth)
    return res.status(400).json({ error: "Invalid browser subscription." });
  let record = db.subscriptions.find(s => s.endpoint === subscription.endpoint && s.projectId === projectId);
  if (!record) {
    record = { id: uid(), projectId, endpoint: subscription.endpoint, subscription, createdAt: new Date().toISOString() };
    db.subscriptions.push(record);
  } else record.subscription = subscription;
  if (!user.trialSubscriptionId) user.trialSubscriptionId = record.id;
  saveDb();
  res.json({ ok: true, subscriptionId: record.id, trialDevice: user.trialSubscriptionId === record.id });
});

// ---------- Sending ----------
app.post("/api/messages/send", requireApiKey, async (req, res) => {
  const { subscriptionId, title, body, url, country } = req.body || {};
  const sub = db.subscriptions.find(s => s.id === subscriptionId && s.projectId === req.user.projectId);
  if (!sub) return res.status(404).json({ error: "Recipient browser is not subscribed to this Vico project." });
  const msgTitle = String(title || "Vico notification").slice(0, 80);
  const msgBody = String(body || "").slice(0, 500);
  if (!msgBody) return res.status(400).json({ error: "Message body is required." });
  const out = await chargeAndPush(req.user, sub, { title: msgTitle, body: msgBody, url: String(url || "/").slice(0, 500), icon: iconUrl }, country, 86400);
  if (!out.ok) return res.status(out.status).json({ error: out.error, detail: out.detail, priceNgn: out.priceNgn });
  logMessage(req.user, sub, msgTitle, msgBody, out.usage, country); saveDb();
  res.json({ ok: true, charged: out.usage.charged, cost: out.usage.cost, remainingFreeToday: trialStatus(req.user).freeRemainingToday, wallet: round4(req.user.wallet) });
});

// ---------- OTP ----------
app.post("/api/otp/request", requireApiKey, async (req, res) => {
  const { subscriptionId, purpose, brand, country } = req.body || {};
  const sub = db.subscriptions.find(s => s.id === subscriptionId && s.projectId === req.user.projectId);
  if (!sub) return res.status(404).json({ error: "Recipient browser is not subscribed to this Vico project." });
  const now = Date.now(), win = 10 * 60 * 1000;
  // Limit per recipient (5 / 10 min) AND a generous cap per project, so one busy site isn't blocked by 5 total codes.
  const recentSub = db.otpRequests.filter(o => o.subscriptionId === subscriptionId && now - Date.parse(o.createdAt) < win);
  if (recentSub.length >= 5) return res.status(429).json({ error: "Too many OTP requests for this recipient. Wait 10 minutes and try again." });
  const recentProject = db.otpRequests.filter(o => o.userId === req.user.id && now - Date.parse(o.createdAt) < win);
  if (recentProject.length >= OTP_PROJECT_LIMIT) return res.status(429).json({ error: "Project OTP rate limit reached. Try again shortly." });

  const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  const requestId = uid();
  const expiresAt = new Date(now + 5 * 60 * 1000).toISOString();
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
  db.otpRequests.forEach(o => { if (o.subscriptionId === subscriptionId && !o.used) o.superseded = true; });
  db.otpRequests.push({ id: requestId, userId: req.user.id, subscriptionId, codeHash: crypto.createHash("sha256").update(code).digest("hex"), createdAt: new Date(now).toISOString(), expiresAt, attempts: 0, used: false, charged: out.usage.charged });
  logMessage(req.user, sub, `${brandName} verification code`, `[OTP for ${label}]`, out.usage, country);
  saveDb();
  res.json({ ok: true, requestId, expiresInSeconds: 300, charged: out.usage.charged, cost: out.usage.cost, freeRemainingToday: trialStatus(req.user).freeRemainingToday, wallet: round4(req.user.wallet) });
});

app.post("/api/otp/verify", requireApiKey, (req, res) => {
  const requestId = String((req.body || {}).requestId || "");
  const code = String((req.body || {}).code || "").trim();
  if (!requestId || !/^\d{6}$/.test(code)) return res.status(400).json({ error: "Provide the requestId and the 6-digit code." });
  const record = db.otpRequests.find(o => o.id === requestId && o.userId === req.user.id);
  if (!record) return res.status(404).json({ error: "OTP request not found or too old. Request a new code." });
  if (record.used) return res.status(409).json({ error: "This OTP has already been used." });
  if (record.superseded) return res.status(410).json({ error: "A newer code was sent. Use the latest code." });
  if (Date.now() > Date.parse(record.expiresAt)) return res.status(410).json({ error: "This OTP has expired. Request a new code." });
  if (record.attempts >= 5) return res.status(429).json({ error: "Too many incorrect attempts. Request a new code." });
  record.attempts += 1;
  const expected = Buffer.from(record.codeHash, "hex");
  const actual = crypto.createHash("sha256").update(code).digest();
  if (!crypto.timingSafeEqual(expected, actual)) {
    saveDb();
    return res.status(400).json({ error: "Incorrect verification code.", attemptsRemaining: Math.max(0, 5 - record.attempts) });
  }
  record.used = true; record.verifiedAt = new Date().toISOString(); saveDb();
  res.json({ ok: true, verified: true, message: "OTP verified successfully." });
});

app.post("/api/test-send", requireLogin, async (req, res) => {
  const sub = db.subscriptions.find(s => s.id === req.user.trialSubscriptionId);
  if (!sub) return res.status(400).json({ error: "First enable browser notifications on this device." });
  const title = String(req.body.title || "Welcome to Vico").slice(0, 80);
  const body = String(req.body.body || "Your Vico Internet Messaging is connected.").slice(0, 500);
  const out = await chargeAndPush(req.user, sub, { title, body, url: "/", icon: iconUrl }, DEFAULT_COUNTRY, 86400);
  if (!out.ok) return res.status(out.status).json({ error: out.error });
  logMessage(req.user, sub, title, body, out.usage, DEFAULT_COUNTRY); saveDb();
  res.json({ ok: true, charged: out.usage.charged, trial: trialStatus(req.user), wallet: round4(req.user.wallet) });
});

// ---------- Wallet top-up (Paystack, amounts in NGN) ----------
async function paystack(method, endpoint, body) {
  const r = await fetch("https://api.paystack.co" + endpoint, {
    method, headers: { Authorization: `Bearer ${PAYSTACK_SECRET}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  });
  return r.json();
}
// Credits the wallet once per reference, only after Paystack confirms the exact amount.
async function settlePayment(reference) {
  const payment = db.payments.find(p => p.reference === reference);
  if (!payment) return { ok: false, error: "Unknown payment reference." };
  if (payment.status === "success") return { ok: true, already: true, amount: payment.amount };
  const v = await paystack("GET", "/transaction/verify/" + encodeURIComponent(reference));
  if (!v.status || !v.data) return { ok: false, error: "Could not verify payment with Paystack." };
  if (v.data.status !== "success") return { ok: false, error: "Payment not completed (" + v.data.status + ")." };
  if (v.data.amount !== payment.amount * 100 || v.data.currency !== "NGN") return { ok: false, error: "Payment amount mismatch." };
  const user = db.users.find(u => u.id === payment.userId);
  if (!user) return { ok: false, error: "Account not found." };
  payment.status = "success"; payment.paidAt = new Date().toISOString();
  user.wallet = round4((user.wallet || 0) + payment.amount);
  saveDb();
  return { ok: true, amount: payment.amount };
}
app.post("/api/wallet/topup", requireLogin, async (req, res) => {
  if (!PAYSTACK_SECRET) return res.status(503).json({ error: "Payments are not configured yet (PAYSTACK_SECRET_KEY missing)." });
  const amount = Math.floor(Number(req.body.amount));
  if (!Number.isFinite(amount) || amount < 100 || amount > 500000) return res.status(400).json({ error: "Enter an amount between ₦100 and ₦500,000." });
  const reference = "vico_" + uid();
  try {
    const d = await paystack("POST", "/transaction/initialize", { email: req.user.email, amount: amount * 100, currency: "NGN", reference, callback_url: BASE_URL + "/dashboard.html" });
    if (!d.status) return res.status(502).json({ error: d.message || "Paystack could not start the payment." });
    db.payments.push({ reference, userId: req.user.id, amount, status: "pending", createdAt: new Date().toISOString() });
    saveDb();
    res.json({ ok: true, url: d.data.authorization_url });
  } catch { res.status(502).json({ error: "Could not reach Paystack. Try again." }); }
});
app.get("/api/wallet/verify", requireLogin, async (req, res) => {
  const reference = String(req.query.reference || "");
  const p = db.payments.find(x => x.reference === reference && x.userId === req.user.id);
  if (!p) return res.status(404).json({ error: "Payment not found." });
  try { const r = await settlePayment(reference); res.status(r.ok ? 200 : 400).json({ ...r, wallet: round4(req.user.wallet) }); }
  catch { res.status(502).json({ error: "Could not verify payment right now." }); }
});
// Set this URL in Paystack Dashboard > Settings > API Keys & Webhooks: https://YOUR-VICO-URL/api/paystack/webhook
app.post("/api/paystack/webhook", async (req, res) => {
  if (!PAYSTACK_SECRET || !req.rawBody) return res.sendStatus(400);
  const sig = crypto.createHmac("sha512", PAYSTACK_SECRET).update(req.rawBody).digest("hex");
  if (sig !== req.get("x-paystack-signature")) return res.sendStatus(401);
  if (req.body.event === "charge.success" && req.body.data && req.body.data.reference) {
    try { await settlePayment(req.body.data.reference); } catch {}
  }
  res.sendStatus(200);
});

// ---------- Admin ----------
const adminOk = req => process.env.ADMIN_TOKEN && req.get("x-admin-token") === process.env.ADMIN_TOKEN;
app.post("/api/admin/credit", (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Admin token is not configured or is incorrect." });
  const user = db.users.find(u => u.email === cleanEmail(req.body.email));
  const amount = Number(req.body.amount);
  if (!user || !Number.isFinite(amount) || amount <= 0 || amount > 1000000)
    return res.status(400).json({ error: "Provide an existing customer email and an amount in NGN (up to 1,000,000)." });
  user.wallet = round4((user.wallet || 0) + amount); saveDb(); res.json({ ok: true, wallet: user.wallet });
});
app.post("/api/admin/reload-rates", (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Admin token is not configured or is incorrect." });
  loadRates(); res.json({ ok: true, countries: Object.keys(rates.countries).length });
});

app.get("/health", (req, res) => res.json({ status: "ok", service: "Vico Internet Messaging", pushConfigured: hasPushKeys, paymentsConfigured: Boolean(PAYSTACK_SECRET) }));
app.get("*", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

app.listen(PORT, () => console.log(`Vico Internet Messaging is running at ${BASE_URL}`));
