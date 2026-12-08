const mongoose = require("mongoose");

const draftItemSchema = new mongoose.Schema(
  {
    requestedName: {
      type: String,
      trim: true,
    },
    brand: {
      type: String,
      trim: true,
      default: null,
    },
    quantity: {
      type: Number,
      min: 0,
    },
    unit: {
      type: String,
      trim: true,
    },
    candidateProductIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Product",
      },
    ],
    selectedProductId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      default: null,
    },
    matchScore: {
      type: Number,
      default: null,
    },
    candidates: [
      {
        productId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Product",
        },
        productName: String,
        productCode: String,
        brand: String,
        score: Number,
        price: Number,
        stock: Number,
        unit: String,
        packSize: Number,
        isActive: Boolean,
        conflicts: [String],
        searchReady: Boolean,
      },
    ],
    packSize: {
      type: String,
      default: null,
    },
    // Matching diagnostics shown to the admin (plain-language reasons are
    // derived from these in the dashboard).
    matchStatus: { type: String, default: null },
    matchReason: { type: String, default: null },
    matchMethod: { type: String, default: null },
    searchIndexIssue: { type: Boolean, default: false },
    matchCheckedAt: { type: Date, default: null },
    // The customer's own words for this line, kept for review and aliases.
    sourceText: { type: String, default: null },
    resolvedBy: { type: String, default: null },
  },
  { _id: false }
);

const conversationSchema = new mongoose.Schema(
  {
    provider: {
      type: String,
      enum: ["META", "TWILIO"],
      default: "META",
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
      index: true,
    },
    state: {
      type: String,
      enum: [
        "ASK_NAME",
        "WAITING_FOR_NAME",
        "EXTRACTING_ORDER",
        "PRODUCT_CLARIFICATION",
        "STOCK_CHECK",
        "CREDIT_CHECK",
        "AWAITING_CONFIRMATION",
        "WAITING_APPROVAL",
        "COMPLETED",
        "CANCELLED",
      ],
      default: "ASK_NAME",
    },
    status: {
      type: String,
      enum: ["ACTIVE", "COMPLETED", "CANCELLED", "EXPIRED"],
      default: "ACTIVE",
    },
    messageIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Message",
      },
    ],
    originalMessageId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Message",
      default: null,
    },
    registrationCompletionMessageId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Message",
      default: null,
    },
    draftItems: {
      type: [draftItemSchema],
      default: [],
    },
    clarificationPrompt: {
      type: String,
      default: null,
    },
    pendingClarification: {
      type: {
        kind: {
          type: String,
          enum: [
            "PRODUCT_NAME",
            "PRODUCT_VARIANT",
            "UNIT",
            "QUANTITY",
            "STOCK",
            "CONFIRM_ORDER",
            null,
          ],
          default: null,
        },
        itemIndex: {
          type: Number,
          default: null,
        },
        candidates: [
          {
            productId: {
              type: mongoose.Schema.Types.ObjectId,
              ref: "Product",
            },
            productName: String,
            productCode: String,
            brand: String,
            score: Number,
            packSize: Number,
            unit: String,
          },
        ],
        reason: {
          type: String,
          default: null,
        },
        requestedQuantity: {
          type: Number,
          default: null,
        },
        availableStock: {
          type: Number,
          default: null,
        },
      },
      default: null,
    },
    // Orders read from images, voice notes or PDFs need the customer's
    // explicit CONFIRM before a pending order is created or changed.
    confirmationRequired: {
      type: Boolean,
      default: false,
    },
    confirmationSource: {
      type: String,
      default: null,
    },
    confirmationSummarySentAt: {
      type: Date,
      default: null,
    },
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      default: null,
    },
    lastActivityAt: {
      type: Date,
      default: Date.now,
    },
    expiresAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true, collection: "conversations" }
);

conversationSchema.index({ customerId: 1, status: 1, lastActivityAt: -1 });
conversationSchema.index(
  { customerId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: "ACTIVE" },
    name: "one_active_conversation_per_customer",
  }
);

module.exports =
  mongoose.models.Conversation ||
  mongoose.model("Conversation", conversationSchema);
