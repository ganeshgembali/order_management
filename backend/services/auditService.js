const AuditLog = require("../models/AuditLog");

// Audit failures are logged, never allowed to undo the business action.
async function audit(action, { actor = "Admin", entityType, entityId = null, summary, details = null }) {
  try {
    await AuditLog.create({
      action,
      actor: String(actor || "Admin").slice(0, 80),
      entityType,
      entityId: entityId === null ? null : String(entityId),
      summary: String(summary).slice(0, 300),
      details,
    });
  } catch (error) {
    console.error("Audit log write failed:", error instanceof Error ? error.message : "Unknown error");
  }
}

module.exports = { audit };
