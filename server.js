const express = require("express");
const session = require("express-session");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const http = require("http");
const https = require("https");

require("dotenv").config();

const app = express();

const PORT = process.env.PORT || 3000;
const BASE_URL =
  process.env.BASE_URL ||
  process.env.RENDER_EXTERNAL_URL ||
  (process.env.RENDER_EXTERNAL_HOSTNAME
    ? `https://${process.env.RENDER_EXTERNAL_HOSTNAME}`
    : `http://localhost:${PORT}`);

app.set("trust proxy", 1);

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

app.use(
  session({
    secret: process.env.SESSION_SECRET || "change-this-session-secret",
    resave: false,
    saveUninitialized: false,
    cookie: {
      secure: process.env.NODE_ENV === "production",
      httpOnly: true,
      sameSite: "lax",
      maxAge: 7 * 24 * 60 * 60 * 1000,
    },
  })
);

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "vico-data.json");

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function createDefaultData() {
  return {
    users: [],
    subscriptions: [],
    messages: [],
    otp: [],
    payments: [],
  };
}

function readData() {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      const initialData = createDefaultData();
      fs.writeFileSync(DATA_FILE, JSON.stringify(initialData, null, 2));
      return initialData;
    }

    const raw = fs.readFileSync(DATA_FILE, "utf8");
    const parsed = JSON.parse(raw);

    return {
      ...createDefaultData(),
      ...parsed,
    };
  } catch (error) {
    console.error("Database read error:", error);
    return createDefaultData();
  }
}

function writeData(data) {
  try {
    const temporaryFile = `${DATA_FILE}.tmp`;
    fs.writeFileSync(temporaryFile, JSON.stringify(data, null, 2));
    fs.renameSync(temporaryFile, DATA_FILE);
    return true;
  } catch (error) {
    console.error("Database write error:", error);
    return false;
  }
}

let database = readData();

function saveDatabase() {
  return writeData(database);
}

function generateId() {
  return crypto.randomUUID();
}

function hashPassword(password) {
  return crypto.createHash("sha256").update(password).digest("hex");
}

function comparePassword(password, hashedPassword) {
  return hashPassword(password) === hashedPassword;
}

function generateOTP() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

function requireLogin(req, res, next) {
  if (!req.session.userId) {
    return res.status(401).json({
      success: false,
      message: "Please log in to continue.",
    });
  }

  next();
}

function getCurrentUser(req) {
  return database.users.find(
    (user) => user.id === req.session.userId
  );
}

function findUserByEmail(email) {
  return database.users.find(
    (user) =>
      user.email.toLowerCase() === String(email).toLowerCase()
  );
}

function sendJsonError(res, status, message) {
  return res.status(status).json({
    success: false,
    message,
  });
}

/* -----------------------------
   HEALTH CHECK
----------------------------- */

app.get("/health", (req, res) => {
  res.json({
    success: true,
    status: "online",
    service: "Vico Internet Messaging",
    baseUrl: BASE_URL,
  });
});

/* -----------------------------
   AUTHENTICATION
----------------------------- */

app.post("/api/register", (req, res) => {
  try {
    const { name, email, password } = req.body;

    if (!name || !email || !password) {
      return sendJsonError(
        res,
        400,
        "Name, email and password are required."
      );
    }

    if (String(password).length < 6) {
      return sendJsonError(
        res,
        400,
        "Password must contain at least 6 characters."
      );
    }

    if (findUserByEmail(email)) {
      return sendJsonError(
        res,
        409,
        "An account with this email already exists."
      );
    }

    const user = {
      id: generateId(),
      name: String(name).trim(),
      email: String(email).trim().toLowerCase(),
      password: hashPassword(password),
      createdAt: new Date().toISOString(),
    };

    database.users.push(user);

    if (!saveDatabase()) {
      return sendJsonError(
        res,
        500,
        "Could not save your account."
      );
    }

    req.session.userId = user.id;

    res.status(201).json({
      success: true,
      message: "Account created successfully.",
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
      },
    });
  } catch (error) {
    console.error("Registration error:", error);
    sendJsonError(res, 500, "Registration failed.");
  }
});

app.post("/api/login", (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return sendJsonError(
        res,
        400,
        "Email and password are required."
      );
    }

    const user = findUserByEmail(email);

    if (!user || !comparePassword(password, user.password)) {
      return sendJsonError(
        res,
        401,
        "Incorrect email or password."
      );
    }

    req.session.userId = user.id;

    res.json({
      success: true,
      message: "Login successful.",
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
      },
    });
  } catch (error) {
    console.error("Login error:", error);
    sendJsonError(res, 500, "Login failed.");
  }
});

app.post("/api/logout", (req, res) => {
  req.session.destroy((error) => {
    if (error) {
      return sendJsonError(res, 500, "Could not log out.");
    }

    res.clearCookie("connect.sid");

    res.json({
      success: true,
      message: "Logged out successfully.",
    });
  });
});

app.get("/api/me", requireLogin, (req, res) => {
  const user = getCurrentUser(req);

  if (!user) {
    return sendJsonError(res, 404, "User account not found.");
  }

  res.json({
    success: true,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
    },
  });
});

/* -----------------------------
   USER PROFILE
----------------------------- */

app.get("/api/profile", requireLogin, (req, res) => {
  const user = getCurrentUser(req);

  if (!user) {
    return sendJsonError(res, 404, "User not found.");
  }

  const { password, ...safeUser } = user;

  res.json({
    success: true,
    user: safeUser,
  });
});

app.put("/api/profile", requireLogin, (req, res) => {
  const user = getCurrentUser(req);

  if (!user) {
    return sendJsonError(res, 404, "User not found.");
  }

  const { name } = req.body;

  if (name) {
    user.name = String(name).trim();
  }

  if (!saveDatabase()) {
    return sendJsonError(res, 500, "Could not update profile.");
  }

  res.json({
    success: true,
    message: "Profile updated.",
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
    },
  });
});

/* -----------------------------
   MESSAGES
----------------------------- */

app.get("/api/messages", requireLogin, (req, res) => {
  const messages = database.messages.filter(
    (message) =>
      message.senderId === req.session.userId ||
      message.receiverId === req.session.userId
  );

  res.json({
    success: true,
    messages,
  });
});

app.post("/api/messages", requireLogin, (req, res) => {
  try {
    const { receiverId, message } = req.body;

    if (!receiverId || !message) {
      return sendJsonError(
        res,
        400,
        "Receiver and message are required."
      );
    }

    const receiver = database.users.find(
      (user) => user.id === receiverId
    );

    if (!receiver) {
      return sendJsonError(
        res,
        404,
        "Recipient account not found."
      );
    }

    const newMessage = {
      id: generateId(),
      senderId: req.session.userId,
      receiverId,
      message: String(message).trim(),
      createdAt: new Date().toISOString(),
      read: false,
    };

    database.messages.push(newMessage);

    if (!saveDatabase()) {
      return sendJsonError(
        res,
        500,
        "Could not save message."
      );
    }

    res.status(201).json({
      success: true,
      message: "Message sent.",
      data: newMessage,
    });
  } catch (error) {
    console.error("Message sending error:", error);
    sendJsonError(res, 500, "Could not send message.");
  }
});

/* -----------------------------
   CONTACTS
----------------------------- */

app.get("/api/users", requireLogin, (req, res) => {
  const users = database.users
    .filter((user) => user.id !== req.session.userId)
    .map((user) => ({
      id: user.id,
      name: user.name,
      email: user.email,
    }));

  res.json({
    success: true,
    users,
  });
});

/* -----------------------------
   SUBSCRIPTIONS
----------------------------- */

app.get("/api/subscriptions", requireLogin, (req, res) => {
  const subscriptions = database.subscriptions.filter(
    (item) => item.userId === req.session.userId
  );

  res.json({
    success: true,
    subscriptions,
  });
});

app.post("/api/subscribe", requireLogin, (req, res) => {
  const { endpoint, keys } = req.body;

  if (!endpoint || !keys) {
    return sendJsonError(
      res,
      400,
      "Subscription endpoint and keys are required."
    );
  }

  const existing = database.subscriptions.find(
    (item) =>
      item.userId === req.session.userId &&
      item.endpoint === endpoint
  );

  if (!existing) {
    database.subscriptions.push({
      id: generateId(),
      userId: req.session.userId,
      endpoint,
      keys,
      createdAt: new Date().toISOString(),
    });
  }

  if (!saveDatabase()) {
    return sendJsonError(
      res,
      500,
      "Could not save subscription."
    );
  }

  res.json({
    success: true,
    message: "Subscription saved.",
  });
});

/* -----------------------------
   OTP
----------------------------- */

app.post("/api/send-otp", (req, res) => {
  const { email } = req.body;

  if (!email) {
    return sendJsonError(res, 400, "Email is required.");
  }

  const user = findUserByEmail(email);

  if (!user) {
    return sendJsonError(res, 404, "Account not found.");
  }

  const otp = generateOTP();

  database.otp = database.otp.filter(
    (item) => item.email !== String(email).toLowerCase()
  );

  database.otp.push({
    id: generateId(),
    email: String(email).toLowerCase(),
    otp,
    expiresAt: Date.now() + 10 * 60 * 1000,
  });

  if (!saveDatabase()) {
    return sendJsonError(res, 500, "Could not save OTP.");
  }

  res.json({
    success: true,
    message: "OTP generated.",
    ...(process.env.NODE_ENV !== "production" ? { otp } : {}),
  });
});

app.post("/api/verify-otp", (req, res) => {
  const { email, otp } = req.body;

  if (!email || !otp) {
    return sendJsonError(
      res,
      400,
      "Email and OTP are required."
    );
  }

  const record = database.otp.find(
    (item) =>
      item.email === String(email).toLowerCase() &&
      item.otp === String(otp)
  );

  if (!record || record.expiresAt < Date.now()) {
    return sendJsonError(
      res,
      400,
      "Invalid or expired OTP."
    );
  }

  database.otp = database.otp.filter(
    (item) => item.id !== record.id
  );

  saveDatabase();

  res.json({
    success: true,
    message: "OTP verified.",
  });
});

/* -----------------------------
   PAYMENTS
----------------------------- */

app.get("/api/payments", requireLogin, (req, res) => {
  const payments = database.payments.filter(
    (payment) => payment.userId === req.session.userId
  );

  res.json({
    success: true,
    payments,
  });
});

app.post("/api/payments", requireLogin, (req, res) => {
  const { amount, reference, status } = req.body;

  if (!amount || !reference) {
    return sendJsonError(
      res,
      400,
      "Amount and payment reference are required."
    );
  }

  const existing = database.payments.find(
    (payment) => payment.reference === reference
  );

  if (existing) {
    return sendJsonError(
      res,
      409,
      "This payment reference already exists."
    );
  }

  const payment = {
    id: generateId(),
    userId: req.session.userId,
    amount: Number(amount),
    reference: String(reference),
    status: status || "pending",
    createdAt: new Date().toISOString(),
  };

  database.payments.push(payment);

  if (!saveDatabase()) {
    return sendJsonError(res, 500, "Could not save payment.");
  }

  res.status(201).json({
    success: true,
    payment,
  });
});

/* -----------------------------
   VAPID CONFIGURATION
----------------------------- */

const vapidPublicKey = process.env.VAPID_PUBLIC_KEY || "";
const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY || "";

app.get("/api/vapid-public-key", (req, res) => {
  res.json({
    success: true,
    publicKey: vapidPublicKey,
  });
});

/* -----------------------------
   STATIC FILE SERVING
   Files are served from the same
   project directory as server.js.
----------------------------- */

const PROJECT_ROOT = path.resolve(__dirname);

const allowedExtensions = new Set([
  ".html",
  ".css",
  ".js",
  ".json",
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
  ".mp3",
  ".pdf",
]);

const blockedFiles = new Set([
  "server.js",
  "package.json",
  "package-lock.json",
  "rates.json",
  ".env",
]);

function serveProjectFile(req, res, next) {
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
    requestedPath = "index.html";
  }

  const filename = path.basename(requestedPath);

  if (blockedFiles.has(filename)) {
    return res.status(403).send("Access denied.");
  }

  const extension = path.extname(filename).toLowerCase();

  if (!allowedExtensions.has(extension)) {
    return next();
  }

  const fullPath = path.resolve(PROJECT_ROOT, requestedPath);

  if (
    fullPath !== PROJECT_ROOT &&
    !fullPath.startsWith(PROJECT_ROOT + path.sep)
  ) {
    return res.status(403).send("Access denied.");
  }

  fs.stat(fullPath, (error, stats) => {
    if (error || !stats.isFile()) {
      return next();
    }

    res.sendFile(fullPath, (sendError) => {
      if (sendError && !res.headersSent) {
        next(sendError);
      }
    });
  });
}

app.use(serveProjectFile);

/* -----------------------------
   HOMEPAGE
----------------------------- */

app.get("/", (req, res) => {
  const homepage = path.join(PROJECT_ROOT, "index.html");

  if (!fs.existsSync(homepage)) {
    return res.status(503).send(
      "Homepage not found. Place index.html in the same folder as server.js."
    );
  }

  res.sendFile(homepage);
});

/* -----------------------------
   404 HANDLING
----------------------------- */

app.use("/api", (req, res) => {
  res.status(404).json({
    success: false,
    message: "API endpoint not found.",
  });
});

app.use((req, res) => {
  res.status(404).send("Page not found.");
});

/* -----------------------------
   ERROR HANDLING
----------------------------- */

app.use((error, req, res, next) => {
  console.error("Server error:", error);

  if (res.headersSent) {
    return next(error);
  }

  res.status(500).json({
    success: false,
    message: "The server encountered an error.",
  });
});

/* -----------------------------
   START SERVER
----------------------------- */

const server = http.createServer(app);

server.listen(PORT, "0.0.0.0", () => {
  console.log("-----------------------------------");
  console.log("Vico Internet Messaging is running");
  console.log(`Port: ${PORT}`);
  console.log(`Base URL: ${BASE_URL}`);
  console.log(`Data directory: ${DATA_DIR}`);
  console.log("-----------------------------------");
});

process.on("uncaughtException", (error) => {
  console.error("Uncaught exception:", error);
});

process.on("unhandledRejection", (error) => {
  console.error("Unhandled rejection:", error);
});

module.exports = app;
