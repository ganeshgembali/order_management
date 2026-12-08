const mongoose = require("mongoose");

// One signed-in session (admin or customer portal). The signed token carries
// the session id; this record makes sign-out and "sign out everywhere"
// permanent, including across backend restarts. MongoDB deletes records
// automatically once they expire (TTL index on expiresAt).
const authSessionSchema = new mongoose.Schema(
  {
    sessionId: { type: String, required: true, unique: true },
    audience: { type: String, enum: ["admin", "customer"], required: true },
    // Admin: the admin email. Customer: the CustomerAccount id.
    subject: { type: String, required: true },
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: "Customer", default: null },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    revokedReason: { type: String, default: null },
    lastUsedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: "auth_sessions" }
);

authSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: "session_expiry_ttl" });
authSessionSchema.index({ audience: 1, subject: 1 });

module.exports = mongoose.models.AuthSession || mongoose.model("AuthSession", authSessionSchema);
