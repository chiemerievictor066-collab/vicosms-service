require("dotenv").config();

const express = require("express");
const session = require("express-session");
const PgSession = require("connect-pg-simple")(session);
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const webpush = require("web-push");
const { pool, q, init } = require("./db");

const app = express();

app.disable("x-powered-by");
app.set("trust proxy", 1);

const PORT = Number(process.env.PORT || 3000);

const BASE_URL = (
  process.env.BASE_URL ||
  process.env.RENDER_EXTERNAL_URL ||
  (process.env.RENDER_EXTERNAL_HOSTNAME
    ? `https://${process.env.RENDER_EXTERNAL_HOSTNAME}`
    : `http://localhost:${PORT}`)
).replace(/\/$/, "");

const SITE_DIR = path.resolve(__dirname);
const RATES_FILE = path.join(SITE_DIR, "rates.json");

// ---------- Pricing settings ----------

const USD_NGN = Number(process.env.USD_NGN_RATE || 1500);
const DISCOUNT_PERCENT = Number(process.env.DISCOUNT_PERCENT || 5);
const FALLBACK_PRICE_USD = Number(process.env.FALLBACK_PRICE_USD || 0.004);
const DEFAULT_COUNTRY = (process.env.DEFAULT_COUNTRY || "NG").toUpperCase();
const OTP_PROJECT_LIMIT = Number(process.env.OTP_PROJECT_LIMIT || 60);
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY || "";

const FREE_ACCOUNTS = String(process.env.FREE_ACCOUNTS || "")
  .split(",")
  .map(x => x.trim().toLowerCase())
  .filter(Boolean);

const round4 = n => Math.round(n * 1e4) / 1e4;

// ---------- Rates ----------

let rates = { countries: {} };

function loadRates() {
  try {
    rates = JSON.parse(fs.readFileSync(RATES_FILE, "utf8"));

    if (!rates.countries) {
      rates.countries = {};
    }
  } catch (error) {
    console.error("Could not load rates.json:", error.message);
    rates = { countries: {} };
  }
}

loadRates();

function vicoUsd(entry) {
  if (!entry) return null;

  if (typeof entry.vicoUsd === "number") {
    return entry.vicoUsd;
  }

  if (
    typeof entry.infobipUsd !== "number" ||
    entry.infobipUsd <= 0
  ) {
    return null;
  }

  const cut = Math.max(
    0.0001,
    round4(entry.infobipUsd * DISCOUNT_PERCENT / 100)
  );

  return Math.max(
    0.0001,
    round4(entry.infobipUsd - cut)
  );
}

function priceFor(country) {
  const code = String(country || DEFAULT_COUNTRY)
    .toUpperCase()
    .slice(0, 2);

  let usd = vicoUsd(rates.countries[code]);

  const fallback = usd === null;

  if (fallback) {
    usd = FALLBACK_PRICE_USD;
  }

  return {
    country: code,
    usd,
    ngn: round4(usd * USD_NGN),
    fallback
  };
}

// ---------- Web push ----------

const publicKey = process.env.VAPID_PUBLIC_KEY || "";
const privateKey = process.env.VAPID_PRIVATE_KEY || "";

const hasPushKeys = Boolean(publicKey && privateKey);

if (hasPushKeys) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || "mailto:admin@example.com",
    publicKey,
    privateKey
  );
}

// ---------- Helpers ----------

const wrap = fn => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(err => {
    console.error(req.method, req.path, err);

    if (!res.headersSent) {
      res.status(500).json({
        error: "Server error. Please try again in a moment."
      });
    }
  });
};

const mapUser = r => r && ({
  id: r.id,
  email: r.email,
  passwordHash: r.password_hash,
  projectId: r.project_id,
  apiKey: r.api_key,
  wallet: Number(r.wallet),
  createdAt: new Date(r.created_at).toISOString(),
  dailyDate: r.daily_date,
  dailyCount: r.daily_count,
  trialSubscriptionId: r.trial_subscription_id
});

const mapSub = r => r && ({
  id: r.id,
  projectId: r.project_id,
  endpoint: r.endpoint,
  subscription: r.subscription
});

const getUserBy = async (col, val) => {
  const result = await q(
    `SELECT * FROM users WHERE ${col} = $1`,
    [val]
  );

  return mapUser(result.rows[0]);
};

const getSub = async (id, projectId) => {
  const result = await q(
    "SELECT * FROM subscriptions WHERE id = $1 AND project_id = $2",
    [String(id || ""), projectId]
  );

  return mapSub(result.rows[0]);
};

const dayMs = 24 * 60 * 60 * 1000;
const trialDays = 10;
const freePerDay = 10;

const uid = () => crypto.randomBytes(16).toString("hex");

const secret = () =>
  "vico_" + crypto.randomBytes(32).toString("hex");

const todayKey = () =>
  new Date().toISOString().slice(0, 10);

const cleanEmail = value =>
  String(value || "").trim().toLowerCase();

const safeUser = user => ({
  id: user.id,
  email: user.email,
  projectId: user.projectId,
  wallet: round4(user.wallet || 0),
  createdAt: user.createdAt
});

function trialStatus(user) {
  const daysPassed = Math.max(
    0,
    Math.floor(
      (Date.now() - new Date(user.createdAt).getTime()) / dayMs
    )
  );

  const active = daysPassed < trialDays;

  const usedToday =
    user.dailyDate === todayKey()
      ? user.dailyCount
      : 0;

  return {
    active,
    daysRemaining: Math.max(0, trialDays - daysPassed),
    freeRemainingToday: active
      ? Math.max(0, freePerDay - usedToday)
      : 0
  };
}

// ---------- Middleware ----------

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader(
    "Referrer-Policy",
    "strict-origin-when-cross-origin"
  );

  next();
});

app.use(express.json({
  limit: "1mb",
  verify: (req, res, buf) => {
    req.rawBody = Buffer.from(buf);
  }
}));

app.use(express.urlencoded({
  extended: true
}));

if (!process.env.SESSION_SECRET) {
  console.warn(
    "WARNING: SESSION_SECRET is not set. Add a strong SESSION_SECRET in Render."
  );
}

app.use(session({
  store: new PgSession({
    pool,
    tableName: "session",
    createTableIfMissing: true
  }),

  secret: process.env.SESSION_SECRET || "change-this-development-secret",

  resave: false,
  saveUninitialized: false,

  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 7 * 24 * 60 * 60 * 1000
  }
}));

// ---------- Browser-facing CORS ----------

app.use(
  [
    "/api/push/subscribe",
    "/api/config",
    "/api/pricing"
  ],
  (req, res, next) => {
    res.set({
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, x-vico-api-key",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
    });

    if (req.method === "OPTIONS") {
      return res.sendStatus(204);
    }

    next();
  }
);

// ---------- Static website files ----------
// IMPORTANT:
// Website files are served from the SAME folder as server.js.
// This server does not require a folder named "public".
// Keep server files, database files and secrets private.

const PRIVATE_FILES = new Set([
  "server.js",
  "db.js",
  "rates.json",
  "package.json",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  ".env",
  ".env.local",
  ".env.production"
]);

const PRIVATE_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  ".github",
  "data",
  "database",
  "backups"
]);

const ALLOWED_SITE_EXTENSIONS = new Set([
  ".html",
  ".css",
  ".js",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
  ".webp",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".mp4",
  ".webm",
  ".mp3"
]);

app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return next();
  }

  let requestedPath;

  try {
    requestedPath = decodeURIComponent(
      req.path.replace(/^\/+/, "")
    );
  } catch {
    return res.status(400).send("Invalid file path.");
  }

  if (!requestedPath) {
    return next();
  }

  const parts = requestedPath.split("/").filter(Boolean);

  const filename = parts[parts.length - 1] || "";

  if (
    parts.some(part =>
      PRIVATE_DIRECTORIES.has(part.toLowerCase())
    ) ||
    PRIVATE_FILES.has(filename.toLowerCase()) ||
    filename.toLowerCase().startsWith(".env")
  ) {
    return res.sendStatus(404);
  }

  const fullPath = path.resolve(SITE_DIR, requestedPath);

  if (
    fullPath !== SITE_DIR &&
    !fullPath.startsWith(SITE_DIR + path.sep)
  ) {
    return res.sendStatus(403);
  }

  const extension = path.extname(filename).toLowerCase();

  if (!ALLOWED_SITE_EXTENSIONS.has(extension)) {
    return next();
  }

  res.sendFile(fullPath, {
    dotfiles: "deny"
  }, error => {
    if (error && !res.headersSent) {
      if (error.code === "ENOENT") {
        return next();
      }

      next(error);
    }
  });
});

// ---------- Homepage ----------

app.get("/", (req, res) => {
  const homepage = path.join(SITE_DIR, "index.html");

  if (!fs.existsSync(homepage)) {
    return res.status(503).send(
      "Vico SMS homepage is missing. Place index.html in the same folder as server.js."
    );
  }

  res.sendFile(homepage);
});

// ---------- Rate limiting ----------

const hits = new Map();

function limit(name, max, windowMs) {
  return (req, res, next) => {
    const key = name + ":" + req.ip;
    const now = Date.now();

    const arr = (hits.get(key) || [])
      .filter(time => now - time < windowMs);

    if (arr.length >= max) {
      return res.status(429).json({
        error: "Too many attempts. Please wait and try again."
      });
    }

    arr.push(now);
    hits.set(key, arr);

    next();
  };
}

setInterval(() => {
  const now = Date.now();

  for (const [key, values] of hits) {
    if (
      !values.length ||
      now - values[values.length - 1] > 3600000
    ) {
      hits.delete(key);
    }
  }
}, 600000).unref();

// ---------- Authentication ----------

const requireLogin = wrap(async (req, res, next) => {
  const user = req.session.userId
    ? await getUserBy("id", req.session.userId)
    : null;

  if (!user) {
    return res.status(401).json({
      error: "Please log in."
    });
  }

  req.user = user;
  next();
});

const requireApiKey = wrap(async (req, res, next) => {
  const key = req.get("x-vico-api-key") || "";

  const user = key
    ? await getUserBy("api_key", key)
    : null;

  if (!user) {
    return res.status(401).json({
      error: "Invalid Vico API key."
    });
  }

  req.user = user;
  next();
});

// ---------- Charging ----------

async function charge(user, subscriptionId, country) {
  if (FREE_ACCOUNTS.includes(user.email)) {
    return {
      ok: true,
      charged: false,
      cost: 0,
      free: true
    };
  }

  const trial = trialStatus(user);

  if (
    trial.active &&
    user.trialSubscriptionId === subscriptionId
  ) {
    const result = await q(
      `UPDATE users
       SET daily_count = CASE
         WHEN daily_date = $1 THEN daily_count + 1
         ELSE 1
       END,
       daily_date = $1
       WHERE id = $2
       AND (
         CASE
           WHEN daily_date = $1 THEN daily_count
           ELSE 0
         END
       ) < $3
       RETURNING daily_count`,
      [todayKey(), user.id, freePerDay]
    );

    if (result.rowCount) {
      return {
        ok: true,
        charged: false,
        cost: 0
      };
    }
  }

  const price = priceFor(country);

  const walletResult = await q(
    `UPDATE users
     SET wallet = wallet - $1
     WHERE id = $2 AND wallet >= $1
     RETURNING wallet`,
    [price.ngn, user.id]
  );

  if (walletResult.rowCount) {
    user.wallet = Number(walletResult.rows[0].wallet);

    return {
      ok: true,
      charged: true,
      cost: price.ngn
    };
  }

  let error;

  if (!trial.active) {
    error =
      "Your free trial has ended. Add wallet funds to keep sending.";
  } else if (user.trialSubscriptionId !== subscriptionId) {
    error =
      "Free trial messages only go to the first browser registered on your account. Add wallet funds to send to other devices.";
  } else {
    error =
      "Today's 10 free messages are used up. They reset tomorrow, or add wallet funds.";
  }

  return {
    ok: false,
    status: 402,
    error,
    priceNgn: price.ngn
  };
}

async function refund(user, usage) {
  if (usage.free) return;

  if (usage.charged) {
    await q(
      "UPDATE users SET wallet = wallet + $1 WHERE id = $2",
      [usage.cost, user.id]
    );
  } else {
    await q(
      "UPDATE users SET daily_count = GREATEST(0, daily_count - 1) WHERE id = $1",
      [user.id]
    );
  }
}

async function dropSubscription(sub) {
  await q(
    "DELETE FROM subscriptions WHERE id = $1",
    [sub.id]
  );

  await q(
    "UPDATE users SET trial_subscription_id = NULL WHERE trial_subscription_id = $1",
    [sub.id]
  );
}

// ---------- Push delivery ----------

async function chargeAndPush(user, sub, payload, country, ttl) {
  if (!hasPushKeys) {
    return {
      ok: false,
      status: 503,
      error: "Browser push is not configured on the server (VAPID keys missing)."
    };
  }

  const usage = await charge(user, sub.id, country);

  if (!usage.ok) {
    return usage;
  }

  try {
    await webpush.sendNotification(
      sub.subscription,
      JSON.stringify(payload),
      {
        TTL: ttl,
        urgency: "high"
      }
    );

    return {
      ok: true,
      usage
    };
  } catch (err) {
    await refund(user, usage);

    if (err.statusCode === 404 || err.statusCode === 410) {
      await dropSubscription(sub);
    }

    return {
      ok: false,
      status: 502,
      error: "The browser could not receive this notification. It may have unsubscribed or be offline.",
      detail: err.statusCode || "delivery_failed"
    };
  }
}

const iconUrl = BASE_URL + "/icons/icon-192.png";

const logMessage = (user, sub, title, body, usage, country) =>
  q(
    `INSERT INTO messages
     (id, user_id, subscription_id, title, body, country, cost, charged)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      uid(),
      user.id,
      sub.id,
      title,
      body,
      priceFor(country).country,
      usage.cost,
      usage.charged
    ]
  );

// ---------- Public information ----------

app.get("/api/config", (req, res) => {
  res.json({
    pushEnabled: hasPushKeys,
    vapidPublicKey: publicKey
  });
});

app.get("/api/pricing", (req, res) => {
  const countries = Object.entries(rates.countries)
    .map(([code, entry]) => ({
      code,
      name: entry.name || code,
      usd: vicoUsd(entry)
    }))
    .filter(country => country.usd !== null)
    .map(country => ({
      ...country,
      ngn: round4(country.usd * USD_NGN)
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const fallback = priceFor("ZZ");

  res.json({
    usdToNgn: USD_NGN,
    discountPercent: DISCOUNT_PERCENT,
    fallbackUsd: fallback.usd,
    fallbackNgn: fallback.ngn,
    countries
  });
});

// ---------- Account information ----------

app.get("/api/me", requireLogin, wrap(async (req, res) => {
  const trial = trialStatus(req.user);

  const rows = (
    await q(
      `SELECT sent_at, title, country, cost, charged
       FROM messages
       WHERE user_id = $1
       ORDER BY sent_at DESC
       LIMIT 10`,
      [req.user.id]
    )
  ).rows;

  const recent = rows.map(message => ({
    sentAt: new Date(message.sent_at).toISOString(),
    title: message.title,
    country: message.country,
    cost: Number(message.cost),
    charged: message.charged
  }));

  res.json({
    user: {
      ...safeUser(req.user),
      apiKey: req.user.apiKey
    },
    trial,
    pushEnabled: hasPushKeys,
    paymentsEnabled: Boolean(PAYSTACK_SECRET),
    recent,
    baseUrl: BASE_URL
  });
}));

// ---------- Registration ----------

app.post(
  "/api/register",
  limit("register", 10, 60 * 60 * 1000),
  wrap(async (req, res) => {
    const email = cleanEmail(req.body.email);
    const password = String(req.body.password || "");

    if (
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      password.length < 8
    ) {
      return res.status(400).json({
        error: "Enter a valid email and a password of at least 8 characters."
      });
    }

    const id = uid();

    try {
      await q(
        `INSERT INTO users
         (id, email, password_hash, project_id, api_key)
         VALUES ($1,$2,$3,$4,$5)`,
        [
          id,
          email,
          await bcrypt.hash(password, 12),
          "vp_" + crypto.randomBytes(8).toString("hex"),
          secret()
        ]
      );
    } catch (err) {
      if (err.code === "23505") {
        return res.status(409).json({
          error: "That email is already registered."
        });
      }

      throw err;
    }

    req.session.userId = id;

    res.json({
      ok: true
    });
  })
);

// ---------- Login ----------

app.post(
  "/api/login",
  limit("login", 15, 15 * 60 * 1000),
  wrap(async (req, res) => {
    const user = await getUserBy(
      "email",
      cleanEmail(req.body.email)
    );

    if (
      !user ||
      !(await bcrypt.compare(
        String(req.body.password || ""),
        user.passwordHash
      ))
    ) {
      return res.status(401).json({
        error: "Email or password is incorrect."
      });
    }

    req.session.userId = user.id;

    res.json({
      ok: true
    });
  })
);

app.post("/api/logout", (req, res) => {
  req.session.destroy(error => {
    if (error) {
      return res.status(500).json({
        error: "Could not log out."
      });
    }

    res.clearCookie("connect.sid");

    res.json({
      ok: true
    });
  });
});

// ---------- API key ----------

app.post(
  "/api/key/regenerate",
  requireLogin,
  wrap(async (req, res) => {
    const key = secret();

    await q(
      "UPDATE users SET api_key = $1 WHERE id = $2",
      [key, req.user.id]
    );

    res.json({
      ok: true,
      apiKey: key
    });
  })
);

// ---------- Browser subscription ----------

const subscribeLimit = limit(
  "subscribe",
  40,
  60 * 60 * 1000
);

const trustedOrLimited = wrap(async (req, res, next) => {
  const key = req.get("x-vico-api-key") || "";

  const owner = key
    ? await getUserBy("api_key", key)
    : null;

  if (
    owner &&
    owner.projectId === (req.body || {}).projectId
  ) {
    return next();
  }

  return subscribeLimit(req, res, next);
});

app.post(
  "/api/push/subscribe",
  trustedOrLimited,
  wrap(async (req, res) => {
    const {
      projectId,
      subscription
    } = req.body || {};

    const user = await getUserBy(
      "project_id",
      String(projectId || "")
    );

    if (!user) {
      return res.status(404).json({
        error: "Unknown Vico project ID."
      });
    }

    if (!hasPushKeys) {
      return res.status(503).json({
        error: "Browser push is not configured yet. Add VAPID keys to the server environment and restart."
      });
    }

    if (
      !subscription ||
      !subscription.endpoint ||
      !subscription.keys ||
      !subscription.keys.p256dh ||
      !subscription.keys.auth
    ) {
      return res.status(400).json({
        error: "Invalid browser subscription."
      });
    }

    const result = await q(
      `INSERT INTO subscriptions
       (id, project_id, endpoint, subscription)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (project_id, endpoint)
       DO UPDATE SET subscription = EXCLUDED.subscription
       RETURNING id`,
      [
        uid(),
        projectId,
        String(subscription.endpoint),
        JSON.stringify(subscription)
      ]
    );

    const subId = result.rows[0].id;

    await q(
      `UPDATE users
       SET trial_subscription_id = $1
       WHERE id = $2 AND trial_subscription_id IS NULL`,
      [subId, user.id]
    );

    const updatedUser = await getUserBy("id", user.id);

    res.json({
      ok: true,
      subscriptionId: subId,
      trialDevice: updatedUser.trialSubscriptionId === subId
    });
  })
);

// ---------- Sending messages ----------

app.post(
  "/api/messages/send",
  requireApiKey,
  wrap(async (req, res) => {
    const {
      subscriptionId,
      title,
      body,
      url,
      country
    } = req.body || {};

    const sub = await getSub(
      subscriptionId,
      req.user.projectId
    );

    if (!sub) {
      return res.status(404).json({
        error: "Recipient browser is not subscribed to this Vico project."
      });
    }

    const msgTitle = String(
      title || "Vico notification"
    ).slice(0, 80);

    const msgBody = String(body || "").slice(0, 500);

    if (!msgBody) {
      return res.status(400).json({
        error: "Message body is required."
      });
    }

    const out = await chargeAndPush(
      req.user,
      sub,
      {
        title: msgTitle,
        body: msgBody,
        url: String(url || "/").slice(0, 500),
        icon: iconUrl
      },
      country,
      86400
    );

    if (!out.ok) {
      return res.status(out.status).json({
        error: out.error,
        detail: out.detail,
        priceNgn: out.priceNgn
      });
    }

    await logMessage(
      req.user,
      sub,
      msgTitle,
      msgBody,
      out.usage,
      country
    );

    const fresh = await getUserBy("id", req.user.id);

    res.json({
      ok: true,
      charged: out.usage.charged,
      cost: out.usage.cost,
      remainingFreeToday: trialStatus(fresh).freeRemainingToday,
      wallet: round4(fresh.wallet)
    });
  })
);

// ---------- OTP request ----------

app.post(
  "/api/otp/request",
  requireApiKey,
  wrap(async (req, res) => {
    const {
      subscriptionId,
      purpose,
      brand,
      country
    } = req.body || {};

    const sub = await getSub(
      subscriptionId,
      req.user.projectId
    );

    if (!sub) {
      return res.status(404).json({
        error: "Recipient browser is not subscribed to this Vico project."
      });
    }

    const counts = (
      await q(
        `SELECT
          (
            SELECT count(*)
            FROM otp_requests
            WHERE subscription_id = $1
            AND created_at > now() - interval '10 minutes'
          ) AS sub_count,
          (
            SELECT count(*)
            FROM otp_requests
            WHERE user_id = $2
            AND created_at > now() - interval '10 minutes'
          ) AS project_count`,
        [sub.id, req.user.id]
      )
    ).rows[0];

    if (Number(counts.sub_count) >= 5) {
      return res.status(429).json({
        error: "Too many OTP requests for this recipient. Wait 10 minutes and try again."
      });
    }

    if (Number(counts.project_count) >= OTP_PROJECT_LIMIT) {
      return res.status(429).json({
        error: "Project OTP rate limit reached. Try again shortly."
      });
    }

    const code = String(
      crypto.randomInt(0, 1000000)
    ).padStart(6, "0");

    const requestId = uid();

    const label = String(purpose || "verification")
      .replace(/[^\w .-]/g, "")
      .slice(0, 40) || "verification";

    const brandName = String(brand || "Vico")
      .replace(/[^\w .&-]/g, "")
      .slice(0, 30) || "Vico";

    const payload = {
      title: `${brandName} verification code`,
      body: `${code} is your ${brandName} ${label} code. It expires in 5 minutes. Never share it.`,
      url: "/",
      icon: iconUrl,
      tag: "vico-otp",
      renotify: true,
      code
    };

    const out = await chargeAndPush(
      req.user,
      sub,
      payload,
      country,
      300
    );

    if (!out.ok) {
      return res.status(out.status).json({
        error: out.error,
        detail: out.detail,
        priceNgn: out.priceNgn
      });
    }

    await q(
      `UPDATE otp_requests
       SET superseded = true
       WHERE subscription_id = $1 AND used = false`,
      [sub.id]
    );

    await q(
      `INSERT INTO otp_requests
       (id, user_id, subscription_id, code_hash, expires_at, charged)
       VALUES ($1,$2,$3,$4,now() + interval '5 minutes',$5)`,
      [
        requestId,
        req.user.id,
        sub.id,
        crypto.createHash("sha256").update(code).digest("hex"),
        out.usage.charged
      ]
    );

    await logMessage(
      req.user,
      sub,
      `${brandName} verification code`,
      `[OTP for ${label}]`,
      out.usage,
      country
    );

    const fresh = await getUserBy("id", req.user.id);

    res.json({
      ok: true,
      requestId,
      expiresInSeconds: 300,
      charged: out.usage.charged,
      cost: out.usage.cost,
      freeRemainingToday: trialStatus(fresh).freeRemainingToday,
      wallet: round4(fresh.wallet)
    });
  })
);

// ---------- OTP verification ----------

app.post(
  "/api/otp/verify",
  requireApiKey,
  wrap(async (req, res) => {
    const requestId = String(
      (req.body || {}).requestId || ""
    );

    const code = String(
      (req.body || {}).code || ""
    ).trim();

    if (!requestId || !/^\d{6}$/.test(code)) {
      return res.status(400).json({
        error: "Provide the requestId and the 6-digit code."
      });
    }

    const record = (
      await q(
        "SELECT * FROM otp_requests WHERE id = $1 AND user_id = $2",
        [requestId, req.user.id]
      )
    ).rows[0];

    if (!record) {
      return res.status(404).json({
        error: "OTP request not found or too old. Request a new code."
      });
    }

    if (record.used) {
      return res.status(409).json({
        error: "This OTP has already been used."
      });
    }

    if (record.superseded) {
      return res.status(410).json({
        error: "A newer code was sent. Use the latest code."
      });
    }

    if (Date.now() > new Date(record.expires_at).getTime()) {
      return res.status(410).json({
        error: "This OTP has expired. Request a new code."
      });
    }

    const attempts = await q(
      `UPDATE otp_requests
       SET attempts = attempts + 1
       WHERE id = $1 AND used = false AND attempts < 5
       RETURNING attempts`,
      [requestId]
    );

    if (!attempts.rowCount) {
      return res.status(429).json({
        error: "Too many incorrect attempts. Request a new code."
      });
    }

    const expected = Buffer.from(record.code_hash, "hex");

    const actual = crypto
      .createHash("sha256")
      .update(code)
      .digest();

    if (!crypto.timingSafeEqual(expected, actual)) {
      return res.status(400).json({
        error: "Incorrect verification code.",
        attemptsRemaining: Math.max(
          0,
          5 - attempts.rows[0].attempts
        )
      });
    }

    const updated = await q(
      `UPDATE otp_requests
       SET used = true, verified_at = now()
       WHERE id = $1 AND used = false
       RETURNING id`,
      [requestId]
    );

    if (!updated.rowCount) {
      return res.status(409).json({
        error: "This OTP has already been used."
      });
    }

    res.json({
      ok: true,
      verified: true,
      message: "OTP verified successfully."
    });
  })
);

// ---------- Test notification ----------

app.post(
  "/api/test-send",
  requireLogin,
  wrap(async (req, res) => {
    const sub = req.user.trialSubscriptionId
      ? await getSub(
          req.user.trialSubscriptionId,
          req.user.projectId
        )
      : null;

    if (!sub) {
      return res.status(400).json({
        error: "First enable browser notifications on this device."
      });
    }

    const title = String(
      req.body.title || "Welcome to Vico SMS"
    ).slice(0, 80);

    const body = String(
      req.body.body || "Your Vico SMS service is connected."
    ).slice(0, 500);

    const out = await chargeAndPush(
      req.user,
      sub,
      {
        title,
        body,
        url: "/",
        icon: iconUrl
      },
      DEFAULT_COUNTRY,
      86400
    );

    if (!out.ok) {
      return res.status(out.status).json({
        error: out.error
      });
    }

    await logMessage(
      req.user,
      sub,
      title,
      body,
      out.usage,
      DEFAULT_COUNTRY
    );

    const fresh = await getUserBy("id", req.user.id);

    res.json({
      ok: true,
      charged: out.usage.charged,
      trial: trialStatus(fresh),
      wallet: round4(fresh.wallet)
    });
  })
);

// ---------- Paystack ----------

async function paystack(method, endpoint, body) {
  const response = await fetch(
    "https://api.paystack.co" + endpoint,
    {
      method,
      headers: {
        Authorization: `Bearer ${PAYSTACK_SECRET}`,
        "Content-Type": "application/json"
      },
      body: body ? JSON.stringify(body) : undefined
    }
  );

  return response.json();
}

async function settlePayment(reference) {
  const payment = (
    await q(
      "SELECT * FROM payments WHERE reference = $1",
      [reference]
    )
  ).rows[0];

  if (!payment) {
    return {
      ok: false,
      error: "Unknown payment reference."
    };
  }

  if (payment.status === "success") {
    return {
      ok: true,
      already: true,
      amount: payment.amount
    };
  }

  const verification = await paystack(
    "GET",
    "/transaction/verify/" + encodeURIComponent(reference)
  );

  if (!verification.status || !verification.data) {
    return {
      ok: false,
      error: "Could not verify payment with Paystack."
    };
  }

  if (verification.data.status !== "success") {
    return {
      ok: false,
      error: "Payment not completed (" + verification.data.status + ")."
    };
  }

  if (
    verification.data.amount !== payment.amount * 100 ||
    verification.data.currency !== "NGN"
  ) {
    return {
      ok: false,
      error: "Payment amount mismatch."
    };
  }

  await q(
    `WITH p AS (
       UPDATE payments
       SET status = 'success', paid_at = now()
       WHERE reference = $1 AND status <> 'success'
       RETURNING user_id, amount
     )
     UPDATE users u
     SET wallet = u.wallet + p.amount
     FROM p
     WHERE u.id = p.user_id`,
    [reference]
  );

  return {
    ok: true,
    amount: payment.amount
  };
}

// ---------- Wallet top-up ----------

app.post(
  "/api/wallet/topup",
  requireLogin,
  wrap(async (req, res) => {
    if (!PAYSTACK_SECRET) {
      return res.status(503).json({
        error: "Payments are not configured yet (PAYSTACK_SECRET_KEY missing)."
      });
    }

    const amount = Math.floor(Number(req.body.amount));

    if (
      !Number.isFinite(amount) ||
      amount < 100 ||
      amount > 500000
    ) {
      return res.status(400).json({
        error: "Enter an amount between ₦100 and ₦500,000."
      });
    }

    const reference = "vico_" + uid();

    let data;

    try {
      data = await paystack(
        "POST",
        "/transaction/initialize",
        {
          email: req.user.email,
          amount: amount * 100,
          currency: "NGN",
          reference,
          callback_url: BASE_URL + "/dashboard.html"
        }
      );
    } catch {
      return res.status(502).json({
        error: "Could not reach Paystack. Try again."
      });
    }

    if (!data.status) {
      return res.status(502).json({
        error: data.message || "Paystack could not start the payment."
      });
    }

    await q(
      "INSERT INTO payments (reference, user_id, amount) VALUES ($1,$2,$3)",
      [reference, req.user.id, amount]
    );

    res.json({
      ok: true,
      url: data.data.authorization_url
    });
  })
);

// ---------- Wallet verification ----------

app.get(
  "/api/wallet/verify",
  requireLogin,
  wrap(async (req, res) => {
    const reference = String(req.query.reference || "");

    const payment = (
      await q(
        "SELECT 1 FROM payments WHERE reference = $1 AND user_id = $2",
        [reference, req.user.id]
      )
    ).rows[0];

    if (!payment) {
      return res.status(404).json({
        error: "Payment not found."
      });
    }

    let result;

    try {
      result = await settlePayment(reference);
    } catch {
      return res.status(502).json({
        error: "Could not verify payment right now."
      });
    }

    const fresh = await getUserBy("id", req.user.id);

    res.status(result.ok ? 200 : 400).json({
      ...result,
      wallet: round4(fresh.wallet)
    });
  })
);

// ---------- Paystack webhook ----------

app.post(
  "/api/paystack/webhook",
  wrap(async (req, res) => {
    if (!PAYSTACK_SECRET || !req.rawBody) {
      return res.sendStatus(400);
    }

    const signature = crypto
      .createHmac("sha512", PAYSTACK_SECRET)
      .update(req.rawBody)
      .digest("hex");

    if (signature !== req.get("x-paystack-signature")) {
      return res.sendStatus(401);
    }

    if (
      req.body.event === "charge.success" &&
      req.body.data &&
      req.body.data.reference
    ) {
      try {
        await settlePayment(req.body.data.reference);
      } catch (error) {
        console.error(
          "Webhook settle failed:",
          error.message
        );
      }
    }

    res.sendStatus(200);
  })
);

// ---------- Admin ----------

const adminOk = req =>
  Boolean(
    process.env.ADMIN_TOKEN &&
    req.get("x-admin-token") === process.env.ADMIN_TOKEN
  );

app.post(
  "/api/admin/credit",
  wrap(async (req, res) => {
    if (!adminOk(req)) {
      return res.status(403).json({
        error: "Admin token is not configured or is incorrect."
      });
    }

    const amount = Number(req.body.amount);

    if (
      !Number.isFinite(amount) ||
      amount <= 0 ||
      amount > 1000000
    ) {
      return res.status(400).json({
        error: "Provide an existing customer email and an amount in NGN (up to 1,000,000)."
      });
    }

    const result = await q(
      "UPDATE users SET wallet = wallet + $1 WHERE email = $2 RETURNING wallet",
      [
        amount,
        cleanEmail(req.body.email)
      ]
    );

    if (!result.rowCount) {
      return res.status(400).json({
        error: "Provide an existing customer email and an amount in NGN (up to 1,000,000)."
      });
    }

    res.json({
      ok: true,
      wallet: Number(result.rows[0].wallet)
    });
  })
);

app.post("/api/admin/reload-rates", (req, res) => {
  if (!adminOk(req)) {
    return res.status(403).json({
      error: "Admin token is not configured or is incorrect."
    });
  }

  loadRates();

  res.json({
    ok: true,
    countries: Object.keys(rates.countries).length
  });
});

// ---------- Health check ----------

app.get(
  "/health",
  wrap(async (req, res) => {
    let database = "ok";

    try {
      await q("SELECT 1");
    } catch (error) {
      database = "error: " + error.message;
    }

    res.status(database === "ok" ? 200 : 503).json({
      status: database === "ok" ? "ok" : "degraded",
      service: "Vico SMS",
      database,
      pushConfigured: hasPushKeys,
      paymentsConfigured: Boolean(PAYSTACK_SECRET),
      baseUrl: BASE_URL
    });
  })
);

// ---------- 404 handling ----------

app.use("/api", (req, res) => {
  res.status(404).json({
    error: "API endpoint not found."
  });
});

app.use((req, res) => {
  res.status(404).send("Page not found.");
});

// ---------- Error handling ----------

app.use((err, req, res, next) => {
  console.error("Server error:", err);

  if (res.headersSent) {
    return next(err);
  }

  res.status(err.status || 500).json({
    error: err.status === 400
      ? "Invalid request."
      : "Server error. Please try again."
  });
});

// ---------- Database cleanup ----------

setInterval(() => {
  q(
    "DELETE FROM otp_requests WHERE created_at < now() - interval '1 hour'"
  ).catch(() => {});

  q(
    "DELETE FROM messages WHERE sent_at < now() - interval '90 days'"
  ).catch(() => {});
}, 600000).unref();

// ---------- Start server ----------

init()
  .then(() => {
    app.listen(PORT, "0.0.0.0", () => {
      console.log("-----------------------------------");
      console.log("Vico Internet Messaging is running");
      console.log("Port:", PORT);
      console.log("Base URL:", BASE_URL);
      console.log("Database: connected");
      console.log("Website directory:", SITE_DIR);
      console.log("-----------------------------------");
    });
  })
  .catch(error => {
    console.error(
      "Could not connect to the database. Check DATABASE_URL.",
      error.message
    );

    process.exit(1);
  });
