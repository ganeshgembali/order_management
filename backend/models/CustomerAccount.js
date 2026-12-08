const mongoose = require("mongoose");

// Customer portal sign-in, kept apart from the Customer profile so password
// data never travels with ordinary customer records. One account per
// customer; created only by an admin (there is no public sign-up).
const customerAccountSchema = new mongoose.Schema(
  {
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: "Customer", required: true, unique: true },
    // Sign-in email, stored lower-case. Optional when phone sign-in is used.
    email: { type: String, trim: true, lowercase: true, default: undefined, maxlength: 254 },
    // The admin confirmed the customer's registered WhatsApp number may be
    // used to sign in instead of the email.
    phoneLoginEnabled: { type: Boolean, default: false },
    status: { type: String, enum: ["INVITED", "ACTIVE", "SUSPENDED"], default: "INVITED" },
    passwordHash: { type: String, default: null, select: false },
    // Changes whenever the password is set, so older sessions stop working.
    passwordVersion: { type: String, default: null, select: false },
    passwordSetAt: { type: Date, default: null },
    lastLoginAt: { type: Date, default: null },
    suspendedAt: { type: Date, default: null },
    suspendedReason: { type: String, default: null, maxlength: 300 },
    createdBy: { type: String, default: null },
  },
  { timestamps: true, collection: "customer_accounts" }
);

customerAccountSchema.index({ email: 1 }, { unique: true, sparse: true, name: "unique_portal_email" });

module.exports = mongoose.models.CustomerAccount || mongoose.model("CustomerAccount", customerAccountSchema);
