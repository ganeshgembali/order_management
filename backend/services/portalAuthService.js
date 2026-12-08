// Customer portal sign-in, separate from the admin sign-in.
//
// - Accounts exist only for customers the admin invites; there is no public
//   sign-up.
// - Invitations are single-use links with a random token. Only its SHA-256
//   hash is stored, and it expires (PORTAL_INVITE_TTL_HOURS, default 72).
// - Customers sign in with their email, or with their registered WhatsApp
//   number when the admin allowed that, plus a password (scrypt hash).
// - Sessions are signed with PORTAL_SESSION_SECRET for the "tradeflow-portal"
//   audience and stored in MongoDB, so suspension, sign-out and password
//   changes take effect at once and survive restarts.
const crypto = require("node:crypto");
const mongoose = require("mongoose");
const Customer = require("../models/Customer");
const CustomerAccount = require("../models/CustomerAccount");
const PortalInvitation = require("../models/PortalInvitation");
const { normalizeWhatsAppPhone } = require("./phoneNumberService");
const {
  DUMMY_HASH,
  MIN_SECRET_LENGTH,
  TOO_MANY,
  UNAVAILABLE,
  bearerToken,
  hashPassword,
  issueSession,
  normalizeEmail,
  verifyPassword,
  verifySession,
} = require("./authService");
const { getStore, StoreUnavailableError } = require("./authStore");
const throttle = require("./loginThrottle");

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 10;
const MAX_PASSWORD_LENGTH = 200;

class PortalError extends Error {
  constructor(message, status = 400, code = "PORTAL_ERROR") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function hours(name, fallback, max) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.min(value, max) : fallback;
}

function portalConfig() {
  const secret = String(process.env.PORTAL_SESSION_SECRET || "");
  return {
    configured: secret.length >= MIN_SECRET_LENGTH,
    secret,
    sessionTtlMs: hours("PORTAL_SESSION_TTL_HOURS", 12, 24 * 7) * 3600 * 1000,
    inviteTtlMs: hours("PORTAL_INVITE_TTL_HOURS", 72, 24 * 14) * 3600 * 1000,
  };
}

const hashToken = (token) => crypto.createHash("sha256").update(String(token)).digest("hex");
const newVersion = () => crypto.randomBytes(12).toString("base64url");

function validatePassword(password, email) {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    throw new PortalError(`Use at least ${MIN_PASSWORD_LENGTH} characters for your password.`, 400, "WEAK_PASSWORD");
  }
  if (password.length > MAX_PASSWORD_LENGTH) throw new PortalError("That password is too long.", 400, "WEAK_PASSWORD");
  if (email && password.trim().toLowerCase() === String(email).toLowerCase()) {
    throw new PortalError("Your password can't be the same as your email address.", 400, "WEAK_PASSWORD");
  }
}

// ------------------------------------------------------------------ admin side

function invitationStatus(invitation, now = new Date()) {
  if (!invitation) return null;
  if (invitation.usedAt) return "USED";
  if (invitation.revokedAt) return "REPLACED";
  if (new Date(invitation.expiresAt) <= now) return "EXPIRED";
  return "PENDING";
}

// What the admin sees about a customer's portal access. Never includes the
// password hash or any token.
async function accessSummary(customerId) {
  const account = await CustomerAccount.findOne({ customerId }).lean();
  if (!account) return { enabled: false, status: "NOT_INVITED" };
  const invitation = await PortalInvitation.findOne({ customerId }).sort({ createdAt: -1 }).lean();
  let activeSessions = null;
  try {
    activeSessions = await getStore().countActive({ audience: "customer", subject: String(account._id) });
  } catch (_error) {
    activeSessions = null;
  }
  return {
    enabled: account.status === "ACTIVE",
    status: account.status,
    email: account.email || null,
    phoneLoginEnabled: Boolean(account.phoneLoginEnabled),
    lastLoginAt: account.lastLoginAt,
    passwordSetAt: account.passwordSetAt,
    suspendedAt: account.suspendedAt,
    suspendedReason: account.suspendedReason,
    activeSessions,
    invitation: invitation
      ? {
          status: invitationStatus(invitation),
          purpose: invitation.purpose,
          createdAt: invitation.createdAt,
          expiresAt: invitation.expiresAt,
          usedAt: invitation.usedAt,
          createdBy: invitation.createdBy,
        }
      : null,
  };
}

// Creates or updates the account and returns a new single-use link token.
// Earlier unused links for this customer stop working.
async function createInvitation({ customerId, email, phoneLoginEnabled, createdBy = "Admin", purpose }) {
  if (!mongoose.isValidObjectId(customerId)) throw new PortalError("Invalid customer ID.", 400);
  const customer = await Customer.findById(customerId);
  if (!customer) throw new PortalError("Customer not found.", 404, "NOT_FOUND");
  const config = portalConfig();
  if (!config.configured) {
    throw new PortalError("The customer portal is not set up on the server yet (PORTAL_SESSION_SECRET).", 503, "PORTAL_NOT_CONFIGURED");
  }

  let account = await CustomerAccount.findOne({ customerId });
  const cleanEmail = email === undefined || email === null || email === "" ? undefined : normalizeEmail(email);
  if (cleanEmail !== undefined && !EMAIL_PATTERN.test(cleanEmail)) {
    throw new PortalError("Enter a valid email address.", 400, "INVALID_EMAIL");
  }
  if (cleanEmail) {
    const clash = await CustomerAccount.findOne({ email: cleanEmail, customerId: { $ne: customer._id } }).lean();
    if (clash) throw new PortalError("Another customer already uses this email address for the portal.", 409, "EMAIL_IN_USE");
  }
  const allowPhone = phoneLoginEnabled === undefined ? Boolean(account && account.phoneLoginEnabled) : phoneLoginEnabled === true;
  const finalEmail = cleanEmail !== undefined ? cleanEmail : account && account.email;
  if (!finalEmail && !allowPhone) {
    throw new PortalError("Add an email address or allow sign-in with the registered phone number.", 400, "NO_LOGIN");
  }

  if (!account) {
    account = new CustomerAccount({ customerId: customer._id, status: "INVITED", createdBy: String(createdBy).slice(0, 80) });
  }
  if (cleanEmail !== undefined) account.email = cleanEmail;
  account.phoneLoginEnabled = allowPhone;
  try {
    await account.save();
  } catch (error) {
    if (error && error.code === 11000) {
      throw new PortalError("Another customer already uses this email address for the portal.", 409, "EMAIL_IN_USE");
    }
    throw error;
  }

  const now = new Date();
  await PortalInvitation.updateMany(
    { customerId: customer._id, usedAt: null, revokedAt: null },
    { $set: { revokedAt: now } }
  );
  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + config.inviteTtlMs);
  const accountWithPassword = await CustomerAccount.findById(account._id).select("+passwordHash").lean();
  const resolvedPurpose = purpose || (accountWithPassword && accountWithPassword.passwordHash ? "RESET" : "SETUP");
  await PortalInvitation.create({
    customerId: customer._id,
    accountId: account._id,
    tokenHash: hashToken(token),
    purpose: resolvedPurpose,
    expiresAt,
    createdBy: String(createdBy).slice(0, 80),
    purgeAt: new Date(expiresAt.getTime() + 30 * 24 * 3600 * 1000),
  });
  return { token, expiresAt: expiresAt.toISOString(), purpose: resolvedPurpose };
}

async function revokeCustomerSessions(accountId, reason) {
  return getStore().revokeAll({ audience: "customer", subject: String(accountId) }, reason);
}

async function setAccess(customerId, { suspend, reason = null, by = "Admin" }) {
  const account = await CustomerAccount.findOne({ customerId }).select("+passwordHash");
  if (!account) throw new PortalError("This customer has not been invited to the portal yet.", 404, "NOT_INVITED");
  if (suspend) {
    account.status = "SUSPENDED";
    account.suspendedAt = new Date();
    account.suspendedReason = reason ? String(reason).slice(0, 300) : null;
    await account.save();
    await revokeCustomerSessions(account._id, "SUSPENDED");
  } else {
    account.status = account.passwordHash ? "ACTIVE" : "INVITED";
    account.suspendedAt = null;
    account.suspendedReason = null;
    await account.save();
  }
  return { status: account.status, by };
}

// ------------------------------------------------------------------ customer side

const INVALID_LINK = "This link is invalid or has expired. Please ask us for a new one.";

async function findUsableInvitation(token, now = new Date()) {
  if (typeof token !== "string" || token.length < 20 || token.length > 200) return null;
  return PortalInvitation.findOne({ tokenHash: hashToken(token), usedAt: null, revokedAt: null, expiresAt: { $gt: now } }).lean();
}

// For the "set your password" page: says whether the link works and who it
// is for, without using it up.
async function checkInvitation({ token, ip }) {
  const attempt = await throttle.beginAttempt({ scope: "invite", ip, limits: { address: 20 } });
  if (!attempt.allowed) throw new PortalError(TOO_MANY, 429, "RATE_LIMITED");
  const invitation = await findUsableInvitation(token);
  if (!invitation) {
    await throttle.progressiveDelay(attempt.ticket);
    throw new PortalError(INVALID_LINK, 410, "INVALID_LINK");
  }
  const [account, customer] = await Promise.all([
    CustomerAccount.findById(invitation.accountId).lean(),
    Customer.findById(invitation.customerId).select("name").lean(),
  ]);
  if (!account || !customer || account.status === "SUSPENDED") throw new PortalError(INVALID_LINK, 410, "INVALID_LINK");
  await throttle.succeed(attempt.ticket);
  return {
    purpose: invitation.purpose,
    customerName: customer.name || null,
    email: account.email || null,
    phoneLoginEnabled: Boolean(account.phoneLoginEnabled),
    expiresAt: invitation.expiresAt,
  };
}

// Uses the link once to set the password. All earlier sessions end.
async function acceptInvitation({ token, password, ip }) {
  const attempt = await throttle.beginAttempt({ scope: "invite", ip, limits: { address: 20 } });
  if (!attempt.allowed) throw new PortalError(TOO_MANY, 429, "RATE_LIMITED");
  const invitation = await findUsableInvitation(token);
  if (!invitation) {
    await throttle.progressiveDelay(attempt.ticket);
    throw new PortalError(INVALID_LINK, 410, "INVALID_LINK");
  }
  const account = await CustomerAccount.findById(invitation.accountId);
  if (!account || account.status === "SUSPENDED") throw new PortalError(INVALID_LINK, 410, "INVALID_LINK");
  validatePassword(password, account.email);
  const passwordHash = await hashPassword(password);
  // Claim the link atomically: two submissions of the same link cannot both win.
  const claimed = await PortalInvitation.findOneAndUpdate(
    { _id: invitation._id, usedAt: null, revokedAt: null, expiresAt: { $gt: new Date() } },
    { $set: { usedAt: new Date() } },
    { new: true }
  );
  if (!claimed) throw new PortalError(INVALID_LINK, 410, "INVALID_LINK");
  // Never re-activates an account the admin suspended in the meantime.
  const updated = await CustomerAccount.updateOne(
    { _id: account._id, status: { $ne: "SUSPENDED" } },
    { $set: { passwordHash, passwordVersion: newVersion(), passwordSetAt: new Date(), status: "ACTIVE" } }
  );
  if (!updated.matchedCount) throw new PortalError(INVALID_LINK, 410, "INVALID_LINK");
  await revokeCustomerSessions(account._id, "PASSWORD_CHANGED");
  await throttle.succeed(attempt.ticket);
  return { email: account.email || null, phoneLoginEnabled: Boolean(account.phoneLoginEnabled) };
}

// One form per identifier, so "+91 98765 43210" and "919876543210" count as
// the same account for the sign-in limit.
function normalizeIdentifier(identifier) {
  const value = String(identifier || "").trim();
  if (!value) return null;
  if (value.includes("@")) return { kind: "email", value: normalizeEmail(value) };
  let phone;
  try {
    phone = normalizeWhatsAppPhone(value.replace(/[\s().-]/g, ""));
  } catch (_error) {
    return { kind: "other", value: value.toLowerCase() };
  }
  return phone && /^\+[1-9]\d{7,14}$/.test(phone) ? { kind: "phone", value: phone } : { kind: "other", value: value.toLowerCase() };
}

// Finds the account for an email, or for a registered phone number when the
// admin allowed phone sign-in.
async function findAccountForLogin(normalized) {
  if (!normalized || normalized.kind === "other") return null;
  if (normalized.kind === "email") {
    return CustomerAccount.findOne({ email: normalized.value }).select("+passwordHash +passwordVersion");
  }
  const customer = await Customer.findOne({ whatsappPhone: normalized.value }).select("_id").lean();
  if (!customer) return null;
  return CustomerAccount.findOne({ customerId: customer._id, phoneLoginEnabled: true }).select("+passwordHash +passwordVersion");
}

const WRONG = "The email, phone number or password is incorrect.";

// Returns { ok: true, token, expiresAt } or { ok: false, status, error, retryAfter? }.
async function login({ identifier, password, ip }) {
  const config = portalConfig();
  if (!config.configured) return { ok: false, status: 503, error: "Online ordering isn't available right now. Please try again later." };
  try {
    const normalized = normalizeIdentifier(identifier);
    const found = await findAccountForLogin(normalized);
    // The account counter follows the real account, whichever way it is written.
    const account = found ? `account:${found._id}` : `${normalized ? normalized.kind : "none"}:${normalized ? normalized.value : ""}`;
    const attempt = await throttle.beginAttempt({ scope: "portal", ip, account, limits: { address: 10, account: 50 } });
    if (!attempt.allowed) return { ok: false, status: 429, retryAfter: attempt.retryAfter, error: TOO_MANY };
    const passwordOk = await verifyPassword(
      typeof password === "string" ? password : "",
      found && found.passwordHash ? found.passwordHash : DUMMY_HASH
    );
    if (!found || !found.passwordHash || !passwordOk) {
      await throttle.progressiveDelay(attempt.ticket);
      return { ok: false, status: 401, error: WRONG };
    }
    // Only someone who knows the password learns that access is paused.
    if (found.status !== "ACTIVE") {
      return { ok: false, status: 403, error: "Your online account is paused. Please contact us to turn it back on." };
    }
    await throttle.succeed(attempt.ticket);
    found.lastLoginAt = new Date();
    await found.save();
    const session = await issueSession({
      audience: "customer",
      secret: config.secret,
      subject: String(found._id),
      customerId: found.customerId,
      passwordVersion: found.passwordVersion,
      ttlMs: config.sessionTtlMs,
    });
    return { ok: true, token: session.token, expiresAt: session.expiresAt };
  } catch (error) {
    if (error instanceof StoreUnavailableError) return { ok: false, status: 503, error: UNAVAILABLE };
    throw error;
  }
}

const SIGN_IN = { error: "Please sign in to continue.", code: "SIGN_IN_REQUIRED" };

// Express middleware for every customer portal API. The customer is always
// the one in the session; no customer id is ever read from the request.
async function requireCustomerSession(req, res, next) {
  try {
    const config = portalConfig();
    if (!config.configured) {
      return res.status(503).json({ error: "Online ordering isn't available right now. Please try again later.", code: "PORTAL_NOT_CONFIGURED" });
    }
    const token = bearerToken(req);
    if (!token) return res.status(401).json(SIGN_IN);
    const result = await verifySession(token, { audience: "customer", secret: config.secret, maxTtlMs: config.sessionTtlMs });
    if (!result.valid) {
      return res.status(401).json(
        result.reason === "expired"
          ? { error: "Your session has expired. Please sign in again.", code: "SESSION_EXPIRED" }
          : SIGN_IN
      );
    }
    const { payload } = result;
    if (!mongoose.isValidObjectId(payload.sub) || !mongoose.isValidObjectId(payload.cid)) return res.status(401).json(SIGN_IN);
    const account = await CustomerAccount.findById(payload.sub).select("+passwordVersion").lean();
    if (
      !account ||
      String(account.customerId) !== payload.cid ||
      account.passwordVersion !== payload.pwv ||
      account.status !== "ACTIVE"
    ) {
      return res.status(401).json(SIGN_IN);
    }
    const customer = await Customer.findById(account.customerId).lean();
    if (!customer) return res.status(401).json(SIGN_IN);
    req.portal = {
      accountId: account._id,
      customerId: customer._id,
      customer,
      account: { email: account.email || null, phoneLoginEnabled: Boolean(account.phoneLoginEnabled), lastLoginAt: account.lastLoginAt },
      session: payload,
      expiresAt: new Date(payload.exp * 1000).toISOString(),
    };
    return next();
  } catch (error) {
    if (error instanceof StoreUnavailableError) {
      return res.status(503).json({ error: UNAVAILABLE, code: "AUTH_STORE_UNAVAILABLE" });
    }
    return next(error);
  }
}

async function logout(session) {
  if (session && session.jti) await getStore().revokeSession(session.jti, "SIGNED_OUT");
}

module.exports = {
  PortalError,
  MIN_PASSWORD_LENGTH,
  portalConfig,
  hashToken,
  invitationStatus,
  accessSummary,
  createInvitation,
  revokeCustomerSessions,
  setAccess,
  checkInvitation,
  acceptInvitation,
  login,
  logout,
  requireCustomerSession,
};
