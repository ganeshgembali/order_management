// Durable storage for sign-in sessions and failed-attempt counters.
//
// Production uses MongoDB (AuthSession, LoginThrottle). Unit tests that run
// without a database install the in-memory store, which follows the same
// rules. Nothing outside this file knows which one is in use.
const mongoose = require("mongoose");
const AuthSession = require("../models/AuthSession");
const LoginThrottle = require("../models/LoginThrottle");

class StoreUnavailableError extends Error {
  constructor() {
    super("Sign-in storage is unavailable.");
    this.code = "AUTH_STORE_UNAVAILABLE";
  }
}

function requireConnection() {
  if (mongoose.connection.readyState !== 1) throw new StoreUnavailableError();
}

const mongoStore = {
  kind: "mongo",
  async createSession(record) {
    requireConnection();
    await AuthSession.create(record);
  },
  async findSession(sessionId) {
    requireConnection();
    return AuthSession.findOne({ sessionId }).lean();
  },
  async touchSession(sessionId, now) {
    requireConnection();
    await AuthSession.updateOne({ sessionId }, { $set: { lastUsedAt: now } });
  },
  async revokeSession(sessionId, reason, now = new Date()) {
    requireConnection();
    await AuthSession.updateOne({ sessionId, revokedAt: null }, { $set: { revokedAt: now, revokedReason: reason } });
  },
  async revokeAll({ audience, subject }, reason, now = new Date()) {
    requireConnection();
    const result = await AuthSession.updateMany(
      { audience, subject, revokedAt: null, expiresAt: { $gt: now } },
      { $set: { revokedAt: now, revokedReason: reason } }
    );
    return result.modifiedCount || 0;
  },
  async countActive({ audience, subject }, now = new Date()) {
    requireConnection();
    return AuthSession.countDocuments({ audience, subject, revokedAt: null, expiresAt: { $gt: now } });
  },
  // Records one attempt and returns how many attempts this key has in the
  // last windowMs, including this one. Each attempt is its own insert, so
  // under parallel requests the attempt ranked n always counts at least n:
  // no more than `limit` attempts can ever see a count within the limit.
  async reserveAttempt(key, windowMs, now = Date.now()) {
    requireConnection();
    const record = await LoginThrottle.create({ key, at: new Date(now), expiresAt: new Date(now + windowMs) });
    return { ...(await this.peekAttempts(key, windowMs, now)), attemptId: String(record._id) };
  },
  // Removes one attempt (a successful sign-in is not a failure).
  async refundAttempt(key, attemptId) {
    requireConnection();
    if (attemptId) await LoginThrottle.deleteOne({ _id: attemptId, key });
  },
  async peekAttempts(key, windowMs, now = Date.now()) {
    requireConnection();
    const cutoff = new Date(now - windowMs);
    const [count, oldest] = await Promise.all([
      LoginThrottle.countDocuments({ key, at: { $gt: cutoff } }),
      LoginThrottle.findOne({ key, at: { $gt: cutoff } }).sort({ at: 1 }).select("at").lean(),
    ]);
    return { count, windowStart: oldest ? new Date(oldest.at).getTime() : now };
  },
  async clearAttempts(key) {
    requireConnection();
    await LoginThrottle.deleteMany({ key });
  },
};

const MAX_MEMORY_ENTRIES = 50000;

function createMemoryStore() {
  const sessions = new Map();
  const attempts = new Map();
  const prune = (now) => {
    for (const [id, record] of sessions) if (new Date(record.expiresAt).getTime() <= now) sessions.delete(id);
    if (attempts.size >= MAX_MEMORY_ENTRIES) {
      for (const [key, entry] of attempts) if (entry.expiresAt <= now) attempts.delete(key);
      let excess = attempts.size - Math.floor(MAX_MEMORY_ENTRIES * 0.9);
      for (const key of attempts.keys()) {
        if (excess-- <= 0) break;
        attempts.delete(key);
      }
    }
  };
  return {
    kind: "memory",
    async createSession(record) {
      prune(Date.now());
      if (sessions.has(record.sessionId)) throw Object.assign(new Error("duplicate"), { code: 11000 });
      sessions.set(record.sessionId, { revokedAt: null, revokedReason: null, ...record });
    },
    async findSession(sessionId) {
      const record = sessions.get(sessionId);
      return record ? { ...record } : null;
    },
    async touchSession(sessionId, now) {
      const record = sessions.get(sessionId);
      if (record) record.lastUsedAt = now;
    },
    async revokeSession(sessionId, reason, now = new Date()) {
      const record = sessions.get(sessionId);
      if (record && !record.revokedAt) Object.assign(record, { revokedAt: now, revokedReason: reason });
    },
    async revokeAll({ audience, subject }, reason, now = new Date()) {
      let count = 0;
      for (const record of sessions.values()) {
        if (record.audience === audience && record.subject === subject && !record.revokedAt && new Date(record.expiresAt) > now) {
          Object.assign(record, { revokedAt: now, revokedReason: reason });
          count += 1;
        }
      }
      return count;
    },
    async countActive({ audience, subject }, now = new Date()) {
      return [...sessions.values()].filter(
        (record) => record.audience === audience && record.subject === subject && !record.revokedAt && new Date(record.expiresAt) > now
      ).length;
    },
    async reserveAttempt(key, windowMs, now = Date.now()) {
      prune(now);
      const list = (attempts.get(key) || { times: [] }).times.filter((time) => time > now - windowMs);
      const attemptId = `${now}:${Math.random()}`;
      list.push(now);
      const entry = { times: list.slice(-1000), ids: [...((attempts.get(key) || {}).ids || []), attemptId].slice(-1000), expiresAt: now + windowMs };
      attempts.set(key, entry);
      return { count: list.length, windowStart: list[0], attemptId };
    },
    async refundAttempt(key, attemptId) {
      const entry = attempts.get(key);
      if (!entry || !entry.ids) return;
      const position = entry.ids.lastIndexOf(attemptId);
      if (position < 0) return;
      const offset = entry.times.length - entry.ids.length;
      entry.ids.splice(position, 1);
      if (position + offset >= 0) entry.times.splice(position + offset, 1);
    },
    async peekAttempts(key, windowMs, now = Date.now()) {
      const list = (attempts.get(key) || { times: [] }).times.filter((time) => time > now - windowMs);
      return { count: list.length, windowStart: list.length ? list[0] : now };
    },
    async clearAttempts(key) {
      attempts.delete(key);
    },
    // Test helper: what a backend restart would keep. Sessions and counters
    // are "durable" here only for the lifetime of the store object.
    snapshot() {
      return { sessions: sessions.size, attempts: attempts.size };
    },
  };
}

let current = mongoStore;

function getStore() {
  return current;
}

function setStore(store) {
  current = store || mongoStore;
}

module.exports = { getStore, setStore, mongoStore, createMemoryStore, StoreUnavailableError };
