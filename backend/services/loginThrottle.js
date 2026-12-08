// Failed sign-in protection shared by the admin sign-in, the customer portal
// sign-in and invitation links.
//
// Two counters per attempt, both stored durably (see authStore):
//  - per client address: a small limit, so one machine cannot guess for long;
//  - per account: a much larger limit, so a single attacker cannot lock the
//    real owner out, while a spread-out attack is still slowed down.
// Every attempt is counted *before* the password is checked, so parallel
// requests cannot slip past the limit. A successful sign-in clears the
// account counter and refunds only its own attempt on the address counter,
// so a working login of one's own cannot erase guesses made against other
// accounts from the same address.
// Failures also add a growing delay before the answer is sent.
const crypto = require("node:crypto");
const { getStore } = require("./authStore");

const WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_LIMITS = { address: 5, account: 50 };

function delayBaseMs() {
  const value = Number(process.env.AUTH_FAILURE_DELAY_MS);
  return Number.isFinite(value) && value >= 0 ? value : 250;
}

function hashKey(scope, kind, value) {
  return crypto.createHash("sha256").update(`${scope}|${kind}|${String(value || "-").toLowerCase()}`).digest("hex");
}

function keysFor({ scope, ip, account, limits = DEFAULT_LIMITS }) {
  const keys = [{ key: hashKey(scope, "ip", ip || "unknown"), limit: limits.address, kind: "address" }];
  if (account !== undefined && account !== null) {
    keys.push({ key: hashKey(scope, "account", account), limit: limits.account, kind: "account" });
  }
  return keys;
}

function retryAfter(windowStart, now) {
  return Math.max(1, Math.ceil((windowStart + WINDOW_MS - now) / 1000));
}

// Returns { allowed: true, ticket } or { allowed: false, retryAfter }.
async function beginAttempt(options, now = Date.now()) {
  const store = getStore();
  const keys = keysFor(options);
  for (const { key, limit } of keys) {
    const { count, windowStart } = await store.peekAttempts(key, WINDOW_MS, now);
    if (count >= limit) return { allowed: false, retryAfter: retryAfter(windowStart, now) };
  }
  let addressCount = 0;
  const reserved = [];
  for (const entry of keys) {
    const { count, windowStart, attemptId } = await store.reserveAttempt(entry.key, WINDOW_MS, now);
    reserved.push({ ...entry, attemptId });
    if (entry.kind === "address") addressCount = count;
    if (count > entry.limit) return { allowed: false, retryAfter: retryAfter(windowStart, now) };
  }
  return { allowed: true, ticket: { keys: reserved, addressCount } };
}

// Waits a little longer after each recent failure from the same address:
// nothing for the first attempt, then 1x, 2x, 4x... the base, at most 3 s.
async function progressiveDelay(ticket) {
  const base = delayBaseMs();
  if (!base || !ticket || ticket.addressCount < 2) return;
  const wait = Math.min(3000, base * 2 ** (ticket.addressCount - 2));
  await new Promise((resolve) => setTimeout(resolve, wait));
}

// A successful sign-in removes its own attempt from the address counter
// (so signing in often is never a problem) and clears the account counter.
// Earlier failures from the address keep counting until they expire.
async function succeed(ticket) {
  if (!ticket) return;
  const store = getStore();
  for (const { key, kind, attemptId } of ticket.keys) {
    if (kind === "account") await store.clearAttempts(key);
    else await store.refundAttempt(key, attemptId);
  }
}

module.exports = { beginAttempt, progressiveDelay, succeed, WINDOW_MS, DEFAULT_LIMITS };
