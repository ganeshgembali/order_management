// Sign-in building blocks shared by the admin panel and the customer portal,
// plus the single-admin email and password sign-in.
//
// Admin configuration (environment variables):
//   ADMIN_EMAIL           the admin's email address
//   ADMIN_PASSWORD_HASH   output of `npm run hash-password` (never the password)
//   ADMIN_SESSION_SECRET  random string of at least 32 characters used to sign sessions
//
// A session token is base64url(JSON payload) + "." + base64url(HMAC-SHA256).
// The payload names its audience ("tradeflow-admin" or "tradeflow-portal")
// and role, so an admin token can never be used on customer routes or the
// other way round; the two audiences are also signed with different secrets.
// Every token refers to a session record in MongoDB (see authStore), which
// makes sign-out permanent across restarts. For the admin, the payload also
// holds a fingerprint of the password hash, so changing the password signs
// every existing admin session out.
const crypto = require("node:crypto");
const { getStore, StoreUnavailableError } = require("./authStore");
const throttle = require("./loginThrottle");

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MIN_SECRET_LENGTH = 32;
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const MAX_PASSWORD_LENGTH = 1024;
const AUDIENCES = {
  admin: { aud: "tradeflow-admin", role: "admin" },
  customer: { aud: "tradeflow-portal", role: "customer" },
};

// ------------------------------------------------------------------ passwords

function scrypt(password, salt, { N, r, p, keylen }) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, { N, r, p, maxmem: 64 * 1024 * 1024 }, (error, key) =>
      error ? reject(error) : resolve(key)
    );
  });
}

// Format: scrypt$N$r$p$saltBase64url$hashBase64url
async function hashPassword(password) {
  if (typeof password !== "string" || password.length < 8) {
    throw new Error("Password must be at least 8 characters.");
  }
  if (password.length > MAX_PASSWORD_LENGTH) throw new Error("Password is too long.");
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT);
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

function parseHash(stored) {
  const parts = String(stored || "").trim().split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return null;
  const [N, r, p] = parts.slice(1, 4).map((value) => Number.parseInt(value, 10));
  const salt = Buffer.from(parts[4], "base64url");
  const hash = Buffer.from(parts[5], "base64url");
  if (![N, r, p].every(Number.isInteger) || N < 2 || (N & (N - 1)) !== 0 || N > 1048576 || r < 1 || r > 32 || p < 1 || p > 16) {
    return null;
  }
  if (salt.length < 8 || hash.length < 16) return null;
  return { N, r, p, salt, hash };
}

async function verifyPassword(password, stored) {
  const parsed = parseHash(stored);
  if (!parsed || typeof password !== "string" || password.length > MAX_PASSWORD_LENGTH) return false;
  const key = await scrypt(password, parsed.salt, { ...parsed, keylen: parsed.hash.length });
  return crypto.timingSafeEqual(key, parsed.hash);
}

// Checked when the account does not exist, so the answer takes as long as a
// real password check and does not reveal which emails are registered.
const DUMMY_HASH = `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${Buffer.alloc(16, 7).toString("base64url")}$${Buffer.alloc(64, 1).toString("base64url")}`;

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function safeEqual(left, right) {
  const a = crypto.createHash("sha256").update(String(left)).digest();
  const b = crypto.createHash("sha256").update(String(right)).digest();
  return crypto.timingSafeEqual(a, b);
}

// ------------------------------------------------------------------ tokens

function sign(body, secret) {
  return crypto.createHmac("sha256", secret).update(body).digest("base64url");
}

// Creates and stores a session; returns { token, expiresAt, payload }.
async function issueSession({ audience, secret, subject, customerId = null, passwordVersion, ttlMs = SESSION_TTL_MS }, now = Date.now()) {
  const { aud, role } = AUDIENCES[audience];
  const payload = {
    aud,
    role,
    sub: String(subject),
    iat: Math.floor(now / 1000),
    exp: Math.floor((now + ttlMs) / 1000),
    jti: crypto.randomBytes(18).toString("base64url"),
    pwv: passwordVersion,
  };
  if (customerId) payload.cid = String(customerId);
  await getStore().createSession({
    sessionId: payload.jti,
    audience,
    subject: payload.sub,
    customerId: customerId || null,
    expiresAt: new Date(payload.exp * 1000),
    lastUsedAt: new Date(now),
  });
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return { token: `${body}.${sign(body, secret)}`, expiresAt: new Date(payload.exp * 1000).toISOString(), payload };
}

// Signature, audience, role and time checks only (no database).
// Returns { valid: true, payload } or { valid: false, reason }.
function readSignedToken(token, { audience, secret, maxTtlMs = SESSION_TTL_MS }, now = Date.now()) {
  const parts = String(token || "").split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0].length > 2048) {
    return { valid: false, reason: "malformed" };
  }
  const expected = Buffer.from(sign(parts[0], secret));
  const received = Buffer.from(parts[1]);
  if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
    return { valid: false, reason: "signature" };
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  } catch (_error) {
    return { valid: false, reason: "malformed" };
  }
  const { aud, role } = AUDIENCES[audience];
  if (!payload || payload.aud !== aud || payload.role !== role || typeof payload.jti !== "string" || typeof payload.sub !== "string") {
    return { valid: false, reason: "audience" };
  }
  const nowSeconds = Math.floor(now / 1000);
  if (!Number.isFinite(payload.exp) || !Number.isFinite(payload.iat)) return { valid: false, reason: "malformed" };
  if (payload.exp <= nowSeconds || payload.iat > nowSeconds + 60) return { valid: false, reason: "expired" };
  if (payload.exp - payload.iat > maxTtlMs / 1000) return { valid: false, reason: "malformed" };
  return { valid: true, payload };
}

// Full check: signature and claims, then the stored session record.
async function verifySession(token, options, now = Date.now()) {
  const read = readSignedToken(token, options, now);
  if (!read.valid) return read;
  const record = await getStore().findSession(read.payload.jti);
  if (!record || record.audience !== options.audience || record.subject !== read.payload.sub) {
    return { valid: false, reason: "revoked" };
  }
  if (record.revokedAt) return { valid: false, reason: "revoked" };
  if (new Date(record.expiresAt).getTime() <= now) return { valid: false, reason: "expired" };
  // Recording the last use is best-effort and at most every 5 minutes.
  if (!record.lastUsedAt || now - new Date(record.lastUsedAt).getTime() > 5 * 60 * 1000) {
    getStore().touchSession(record.sessionId, new Date(now)).catch(() => {});
  }
  return { valid: true, payload: read.payload, record };
}

function bearerToken(req) {
  const header = req.get("Authorization") || "";
  return /^Bearer\s+/i.test(header) ? header.replace(/^Bearer\s+/i, "").trim() : "";
}

// ------------------------------------------------------------------ admin

function authConfig(env = process.env) {
  const email = normalizeEmail(env.ADMIN_EMAIL);
  // Tolerates the value being pasted with surrounding quotes.
  const passwordHash = String(env.ADMIN_PASSWORD_HASH || "").trim().replace(/^(['"])(.*)\1$/, "$2");
  const secret = String(env.ADMIN_SESSION_SECRET || "");
  const problems = [];
  if (!email) problems.push("ADMIN_EMAIL is not set");
  if (!passwordHash) problems.push("ADMIN_PASSWORD_HASH is not set");
  else if (!parseHash(passwordHash)) problems.push("ADMIN_PASSWORD_HASH is not a valid hash");
  if (secret.length < MIN_SECRET_LENGTH) {
    problems.push(`ADMIN_SESSION_SECRET must be at least ${MIN_SECRET_LENGTH} characters`);
  }
  return { configured: problems.length === 0, problems, email, passwordHash, secret };
}

function adminPasswordVersion(config) {
  return crypto.createHmac("sha256", config.secret).update(`pwv:${config.passwordHash}`).digest("base64url").slice(0, 16);
}

function createSessionToken(config, now = Date.now()) {
  return issueSession(
    { audience: "admin", secret: config.secret, subject: config.email, passwordVersion: adminPasswordVersion(config) },
    now
  );
}

// Returns { valid, reason?, payload? } for an admin token.
async function verifySessionToken(token, config, now = Date.now()) {
  const result = await verifySession(token, { audience: "admin", secret: config.secret }, now);
  if (!result.valid) return result;
  if (!safeEqual(result.payload.sub, config.email) || result.payload.pwv !== adminPasswordVersion(config)) {
    return { valid: false, reason: "stale" };
  }
  return result;
}

async function revokeSession(payload, reason = "SIGNED_OUT") {
  if (!payload || !payload.jti) return;
  await getStore().revokeSession(payload.jti, reason);
}

async function revokeAllAdminSessions(config = authConfig(), reason = "SIGNED_OUT_EVERYWHERE") {
  return getStore().revokeAll({ audience: "admin", subject: config.email }, reason);
}

const TOO_MANY = "Too many sign-in attempts. Please wait a few minutes and try again.";
const UNAVAILABLE = "Sign-in is temporarily unavailable. Please try again shortly.";

// Returns { ok: true, token, expiresAt, email } or { ok: false, status, error, retryAfter? }.
async function login({ email, password, ip }, env = process.env) {
  const config = authConfig(env);
  if (!config.configured) {
    return { ok: false, status: 503, error: "Sign-in is not set up on the server yet." };
  }
  try {
    const attempt = await throttle.beginAttempt({ scope: "admin", ip, account: normalizeEmail(email) });
    if (!attempt.allowed) return { ok: false, status: 429, retryAfter: attempt.retryAfter, error: TOO_MANY };
    const emailMatches = safeEqual(normalizeEmail(email), config.email);
    const passwordMatches = await verifyPassword(
      typeof password === "string" ? password : "",
      emailMatches ? config.passwordHash : DUMMY_HASH
    );
    if (!emailMatches || !passwordMatches) {
      await throttle.progressiveDelay(attempt.ticket);
      return { ok: false, status: 401, error: "The email or password is incorrect." };
    }
    await throttle.succeed(attempt.ticket);
    const session = await createSessionToken(config);
    return { ok: true, token: session.token, expiresAt: session.expiresAt, email: config.email };
  } catch (error) {
    if (error instanceof StoreUnavailableError) return { ok: false, status: 503, error: UNAVAILABLE };
    throw error;
  }
}

function legacyTokenAllowed(env = process.env) {
  return env.ALLOW_LEGACY_ADMIN_TOKEN === "1" && Boolean(env.ADMIN_API_TOKEN);
}

function matchesLegacyToken(token, env = process.env) {
  if (!legacyTokenAllowed(env)) return false;
  const expected = Buffer.from(String(env.ADMIN_API_TOKEN));
  const received = Buffer.from(String(token || ""));
  return expected.length === received.length && crypto.timingSafeEqual(expected, received);
}

let legacyWarned = false;

// Express middleware protecting the admin API.
async function requireAdminSession(req, res, next) {
  try {
    const token = bearerToken(req);
    const config = authConfig();
    if (token && matchesLegacyToken(token)) {
      if (!legacyWarned) {
        legacyWarned = true;
        console.warn("Admin API used the legacy ADMIN_API_TOKEN. Turn off ALLOW_LEGACY_ADMIN_TOKEN after moving to email sign-in.");
      }
      req.admin = { email: config.email || "admin", legacy: true, expiresAt: null };
      return next();
    }
    if (!config.configured) {
      return res.status(503).json({ error: "Sign-in is not set up on the server yet.", code: "AUTH_NOT_CONFIGURED" });
    }
    if (!token) {
      return res.status(401).json({ error: "Please sign in to continue.", code: "SIGN_IN_REQUIRED" });
    }
    const result = await verifySessionToken(token, config);
    if (!result.valid) {
      return res.status(401).json({
        error: result.reason === "expired" ? "Your session has expired. Please sign in again." : "Please sign in to continue.",
        code: result.reason === "expired" ? "SESSION_EXPIRED" : "SIGN_IN_REQUIRED",
      });
    }
    req.admin = {
      email: result.payload.sub,
      expiresAt: new Date(result.payload.exp * 1000).toISOString(),
      session: result.payload,
    };
    return next();
  } catch (error) {
    if (error instanceof StoreUnavailableError) {
      return res.status(503).json({ error: UNAVAILABLE, code: "AUTH_STORE_UNAVAILABLE" });
    }
    return next(error);
  }
}

module.exports = {
  SESSION_TTL_MS,
  MIN_SECRET_LENGTH,
  DUMMY_HASH,
  TOO_MANY,
  UNAVAILABLE,
  hashPassword,
  verifyPassword,
  parseHash,
  normalizeEmail,
  safeEqual,
  issueSession,
  readSignedToken,
  verifySession,
  bearerToken,
  authConfig,
  createSessionToken,
  verifySessionToken,
  revokeSession,
  revokeAllAdminSessions,
  login,
  requireAdminSession,
};
