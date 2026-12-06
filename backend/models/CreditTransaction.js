const mongoose = require("mongoose");

// Append-only credit ledger. balanceDelta is the signed effect on the
// customer's outstanding balance (+ debt, - payment). Customer.outstandingAmount
// is a snapshot of the running sum of balanceDelta.
const allocationSchema = new mongoose.Schema(
  {
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: "Order" },
    orderNumber: String,
    amount: Number,
  },
  { _id: false }
);

const creditTransactionSchema = new mongoose.Schema(
  {
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
      index: true,
    },
    type: {
      type: String,
      enum: ["OPENING_BALANCE", "CREDIT_SALE", "PAYMENT", "ADJUSTMENT", "REVERSAL"],
      required: true,
    },
    amount: { type: Number, required: true, min: 0 },
    balanceDelta: { type: Number, required: true },
    balanceAfter: { type: Number, default: null },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: "Order", default: null },
    orderNumber: { type: String, default: null },
    paymentMethod: {
      type: String,
      enum: ["CASH", "UPI", "BANK_TRANSFER", "CHEQUE", null],
      default: null,
    },
    reference: { type: String, default: null, trim: true },
    paymentDate: { type: Date, default: null },
    dueDate: { type: Date, default: null },
    notes: { type: String, default: null, trim: true },
    recordedBy: { type: String, default: null },
    allocations: { type: [allocationSchema], default: [] },
    // Over-limit authorization recorded with the credit sale.
    exception: { type: Boolean, default: false },
    exceptionReason: { type: String, default: null },
    // Reversal bookkeeping.
    reversedAt: { type: Date, default: null },
    reversalReason: { type: String, default: null },
    reversesTransactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CreditTransaction",
      default: null,
    },
    // Unique keys give database-level idempotency and duplicate protection.
    idempotencyKey: { type: String, default: undefined },
    referenceKey: { type: String, default: undefined },
  },
  { timestamps: true, collection: "credit_transactions" }
);

creditTransactionSchema.index(
  { idempotencyKey: 1 },
  { unique: true, sparse: true, name: "unique_idempotency_key" }
);
creditTransactionSchema.index(
  { referenceKey: 1 },
  { unique: true, sparse: true, name: "unique_payment_reference" }
);
creditTransactionSchema.index({ customerId: 1, createdAt: -1 });

module.exports =
  mongoose.models.CreditTransaction ||
  mongoose.model("CreditTransaction", creditTransactionSchema);
