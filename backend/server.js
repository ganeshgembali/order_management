const express = require("express");
const mongoose = require("mongoose");
require("dotenv").config();

const connectDatabase = require("./config/db");
const webhookRoutes = require("./routes/webhookRoutes");
const twilioWebhookRoutes = require("./routes/twilioWebhookRoutes");
const adminRoutes = require("./routes/adminRoutes");
const { migrateOpeningBalances } = require("./services/creditService");
const { startMediaWorker } = require("./services/mediaJobService");

const app = express();
const PORT = process.env.PORT || 5000;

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
  res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  next();
});

app.use("/", webhookRoutes);
app.use("/", twilioWebhookRoutes);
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
