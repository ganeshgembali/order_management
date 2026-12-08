const mongoose = require("mongoose");

// One record per sign-in attempt, per client address and per account. Keys
// are SHA-256 hashes, so no email or IP address is stored. Counting records
// (instead of updating one counter) stays correct under parallel requests on
// any MongoDB-compatible server. Records expire on their own (TTL index), so
// the collection stays small.
const loginThrottleSchema = new mongoose.Schema(
  {
    key: { type: String, required: true },
    at: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  { collection: "login_attempts", versionKey: false }
);

loginThrottleSchema.index({ key: 1, at: 1 }, { name: "attempts_by_key" });
loginThrottleSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: "attempt_expiry_ttl" });

module.exports = mongoose.models.LoginThrottle || mongoose.model("LoginThrottle", loginThrottleSchema);
