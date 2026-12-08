const express = require("express");
const mongoose = require("mongoose");
require("dotenv").config();

const connectDatabase = require("./config/db");
const webhookRoutes = require("./routes/webhookRoutes");
const twilioWebhookRoutes = require("./routes/twilioWebhookRoutes");
const adminRoutes = require("./routes/adminRoutes");
const authRoutes = require("./routes/authRoutes");
const portalRoutes = require("./routes/portalRoutes");
const { migrateOpeningBalances } = require("./services/creditService");
const { startMediaWorker } = require("./services/mediaJobService");
const { startProductSearchRefresher } = require("./services/productService");

const app = express();
const PORT = process.env.PORT || 5000;

// Render puts one proxy in front of the app. Trusting it makes req.ip the
// real client address, which the sign-in limiter uses. Without a proxy the
// X-Forwarded-For header could be faked, so it is trusted only on Render
// (which sets RENDER) or when TRUST_PROXY_HOPS says so.
const proxyHops = Number.parseInt(process.env.TRUST_PROXY_HOPS ?? (process.env.RENDER ? "1" : "0"), 10);
app.set("trust proxy", Number.isInteger(proxyHops) && proxyHops >= 0 ? proxyHops : 0);
if (require.main === module) {
  console.log(`Client addresses: trusting ${app.get("trust proxy")} proxy hop(s) (TRUST_PROXY_HOPS).`);
  if (process.env.NODE_ENV === "production" && !process.env.RENDER && process.env.TRUST_PROXY_HOPS === undefined) {
    console.warn("TRUST_PROXY_HOPS is not set. Behind a proxy or tunnel every visitor shares one address for sign-in limits; set it to the number of proxies (usually 1).");
  }
}
if (process.env.ALLOW_LEGACY_ADMIN_TOKEN === "1") {
  console.warn("ALLOW_LEGACY_ADMIN_TOKEN=1: the old admin API token is still accepted. Remove it once email sign-in works.");
}

app.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok" });
});

// FRONTEND_ORIGIN accepts one origin or a comma-separated list, for example
// "http://localhost:5173,https://tradeflow-ai.vercel.app". The request's
// Origin is echoed only when it is in the list.
function allowedOrigins() {
  return String(process.env.FRONTEND_ORIGIN || "http://localhost:5173")
    .split(",")
    .map((origin) => origin.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

app.use((req, res, next) => {
  const origin = req.get("Origin");
  const allowed = allowedOrigins();
  res.setHeader("Vary", "Origin");
  if (origin && allowed.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  } else if (!origin && allowed.length === 1) {
    res.setHeader("Access-Control-Allow-Origin", allowed[0]);
  }
  // ngrok-skip-browser-warning lets the dashboard call a free ngrok tunnel
  // without receiving ngrok's HTML interstitial page.
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, ngrok-skip-browser-warning"
  );
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
  res.setHeader("Access-Control-Expose-Headers", "Content-Disposition, Retry-After");
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  next();
});

app.use("/", webhookRoutes);
app.use("/", twilioWebhookRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/portal", portalRoutes);
app.use(express.json());
app.use("/api/admin", adminRoutes);

app.use((_req, res) => {
  res.status(404).json({ error: "Not found" });
});

app.use((error, _req, res, _next) => {
  console.error("Unhandled server error:", error.message);
  res.status(500).json({ error: "Internal server error" });
});

async function startServer() {
  await connectDatabase();
  try {
    if (mongoose.connection.readyState !== 1) throw new Error("MongoDB is not connected.");
    const migration = await migrateOpeningBalances();
    console.log(`Credit ledger check complete (${migration.created} opening balance(s) created).`);
  } catch (error) {
    console.error("Credit ledger migration failed:", error.message);
  }

  if (mongoose.connection.readyState === 1 && process.env.MEDIA_WORKER_DISABLED !== "1") {
    startMediaWorker();
    console.log("Media processing worker started.");
  }
  if (mongoose.connection.readyState === 1) startProductSearchRefresher();

  app.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
  });
}

if (require.main === module) {
  startServer().catch((error) => {
    console.error("Failed to start server:", error.message);
    process.exit(1);
  });
}

module.exports = app;
