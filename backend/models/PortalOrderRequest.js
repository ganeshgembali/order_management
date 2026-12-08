const mongoose = require("mongoose");

// Makes portal order submission idempotent. The browser sends one request id
// per cart submission; the first request claims it (unique key) and later
// repeats of the same id get the same order instead of a duplicate. Records
// are removed by MongoDB after two days (TTL index).
const portalOrderRequestSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: "Customer", required: true },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: "Order", default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, collection: "portal_order_requests" }
);

portalOrderRequestSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: "order_request_ttl" });

module.exports = mongoose.models.PortalOrderRequest || mongoose.model("PortalOrderRequest", portalOrderRequestSchema);
