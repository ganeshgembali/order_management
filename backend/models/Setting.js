const mongoose = require("mongoose");

// Single business-settings document (key "business").
const settingSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    businessName: { type: String, default: "TradeFlow AI Wholesale", trim: true, maxlength: 120 },
    address: { type: String, default: "", trim: true, maxlength: 400 },
    phone: { type: String, default: "", trim: true, maxlength: 40 },
    email: { type: String, default: "", trim: true, maxlength: 120 },
    gstin: { type: String, default: "", trim: true, maxlength: 20 },
    invoicePrefix: { type: String, default: "INV", trim: true, maxlength: 10 },
    invoiceFooter: { type: String, default: "Thank you for your business.", trim: true, maxlength: 300 },
    adminDisplayName: { type: String, default: "Admin", trim: true, maxlength: 80 },
    reminderDaysBeforeDue: { type: Number, default: 2, min: 0, max: 30 },
    notifyOnNewOrders: { type: Boolean, default: true },
    notifyOnMediaFailures: { type: Boolean, default: true },
    // What customers see and can do in the customer portal. Exact stock and
    // credit details stay hidden unless the business turns them on.
    portalShowPrices: { type: Boolean, default: true },
    portalStockVisibility: { type: String, enum: ["HIDDEN", "AVAILABILITY", "EXACT"], default: "AVAILABILITY" },
    portalAllowOrders: { type: Boolean, default: true },
    portalShowInvoices: { type: Boolean, default: true },
    portalShowCredit: { type: Boolean, default: false },
  },
  { timestamps: true, collection: "settings" }
);

module.exports = mongoose.models.Setting || mongoose.model("Setting", settingSchema);
