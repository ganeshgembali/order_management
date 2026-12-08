const mongoose = require("mongoose");

// Single-use links for setting (or resetting) a customer portal password.
// Only a SHA-256 hash of the link token is stored; the token itself is shown
// to the admin once and never saved or logged. Records stay for 30 days after
// they expire so the admin can see "expired" or "used", then MongoDB removes
// them (TTL index on purgeAt).
const portalInvitationSchema = new mongoose.Schema(
  {
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: "Customer", required: true, index: true },
    accountId: { type: mongoose.Schema.Types.ObjectId, ref: "CustomerAccount", required: true },
    tokenHash: { type: String, required: true, unique: true },
    purpose: { type: String, enum: ["SETUP", "RESET"], required: true },
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    createdBy: { type: String, default: null },
    purgeAt: { type: Date, required: true },
  },
  { timestamps: true, collection: "portal_invitations" }
);

portalInvitationSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0, name: "invitation_purge_ttl" });

module.exports = mongoose.models.PortalInvitation || mongoose.model("PortalInvitation", portalInvitationSchema);
