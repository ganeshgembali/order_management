const mongoose = require("mongoose");

const orderItemSchema = new mongoose.Schema(
  {
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true,
    },
    productName: {
      type: String,
      required: true,
      trim: true,
    },
    quantity: {
      type: Number,
      required: true,
      min: 0.000001,
    },
    unit: {
      type: String,
      required: true,
      trim: true,
    },
    unitPrice: {
      type: Number,
      required: true,
      min: 0,
    },
    subtotal: {
      type: Number,
      required: true,
      min: 0,
    },
  },
  { _id: false }
);

const orderSchema = new mongoose.Schema(
  {
    source: {
      type: String,
      enum: ["WHATSAPP", "ADMIN"],
      default: "WHATSAPP",
    },
    orderNumber: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
      index: true,
    },
    conversationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Conversation",
      default: null,
    },
    originalMessageId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Message",
      required: true,
    },
    stockValidation: {
      status: {
        type: String,
        enum: ["NOT_CHECKED", "AVAILABLE", "INSUFFICIENT", "FAILED"],
        default: "NOT_CHECKED",
      },
      details: {
        type: mongoose.Schema.Types.Mixed,
        default: null,
      },
    },
    creditValidation: {
      status: {
        type: String,
        enum: [
          "NOT_CHECKED",
          "AVAILABLE",
          "INSUFFICIENT",
          "NOT_ENABLED",
          "ACCOUNT_RESTRICTED",
          "FAILED",
        ],
        default: "NOT_CHECKED",
      },
      availableCredit: {
        type: Number,
        default: null,
      },
      details: {
        type: mongoose.Schema.Types.Mixed,
        default: null,
      },
    },
    items: {
      type: [orderItemSchema],
      required: true,
      validate: {
        validator: (items) => items.length > 0,
        message: "An order must contain at least one item.",
      },
    },
    totalAmount: {
      type: Number,
      required: true,
      min: 0,
    },
    currency: {
      type: String,
      default: "INR",
      uppercase: true,
      trim: true,
    },
    status: {
      type: String,
      enum: [
        "DRAFT",
        "NEEDS_CLARIFICATION",
        "PENDING_APPROVAL",
        "APPROVED",
        "REJECTED",
        "ON_HOLD",
        "PROCESSING",
        "FULFILLED",
        "CANCELLED",
      ],
      default: "DRAFT",
      index: true,
    },
    paymentStatus: {
      type: String,
      enum: ["UNPAID", "PARTIAL", "PAID", "REFUNDED"],
      default: "UNPAID",
    },
    invoiceNumber: {
      type: String,
      default: undefined,
    },
    invoiceIssuedAt: {
      type: Date,
      default: null,
    },
    paymentMode: {
      type: String,
      enum: ["CREDIT", "CASH", "UPI", "BANK_TRANSFER", "CHEQUE"],
      default: "CREDIT",
    },
    amountPaid: {
      type: Number,
      min: 0,
      default: 0,
    },
    dueDate: {
      type: Date,
      default: null,
    },
    creditApproval: {
      exception: { type: Boolean, default: false },
      reason: { type: String, default: null },
      authorizedBy: { type: String, default: null },
      authorizedAt: { type: Date, default: null },
      outstandingBefore: { type: Number, default: null },
      outstandingAfter: { type: Number, default: null },
      creditLimit: { type: Number, default: null },
    },
    approval: {
      approvedBy: {
        type: String,
        default: null,
      },
      approvedAt: {
        type: Date,
        default: null,
      },
      rejectionReason: {
        type: String,
        default: null,
      },
      heldReason: {
        type: String,
        default: null,
      },
      heldAt: {
        type: Date,
        default: null,
      },
    },
    customerReceiptStatus: {
      type: String,
      enum: ["PENDING", "SENDING", "SENT", "FAILED"],
      default: "PENDING",
    },
    customerReceiptMessageId: {
      type: String,
      default: null,
    },
    approvalNotificationStatus: {
      type: String,
      enum: ["PENDING", "SENDING", "SENT", "FAILED"],
      default: "PENDING",
    },
    approvalNotificationMessageId: {
      type: String,
      default: null,
    },
    rejectionNotificationStatus: {
      type: String,
      enum: ["PENDING", "SENDING", "SENT", "FAILED"],
      default: "PENDING",
    },
    rejectionNotificationMessageId: {
      type: String,
      default: null,
    },
  },
  { timestamps: true, collection: "orders" }
);

orderSchema.index({ status: 1, createdAt: -1 });
orderSchema.index(
  { invoiceNumber: 1 },
  { unique: true, sparse: true, name: "unique_invoice_number" }
);
orderSchema.index(
  { originalMessageId: 1, conversationId: 1 },
  { unique: true, name: "one_order_per_source" }
);

module.exports = mongoose.models.Order || mongoose.model("Order", orderSchema);
