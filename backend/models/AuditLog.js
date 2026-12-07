const mongoose = require("mongoose");

// Append-only record of administrator actions (approvals, payments, price
// and stock changes, settings). Written by the backend only.
const auditLogSchema = new mongoose.Schema(
  {
    action: { type: String, required: true, index: true },
    actor: { type: String, default: "Admin" },
    entityType: { type: String, required: true },
    entityId: { type: String, default: null, index: true },
    summary: { type: String, required: true },
    details: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: "audit_logs" }
);

auditLogSchema.index({ createdAt: -1 });

module.exports = mongoose.models.AuditLog || mongoose.model("AuditLog", auditLogSchema);
