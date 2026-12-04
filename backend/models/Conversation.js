const mongoose = require("mongoose");

const draftItemSchema = new mongoose.Schema(
  {
    requestedName: {
      type: String,
      trim: true,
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
  },
  { _id: false }
);

const conversationSchema = new mongoose.Schema(
  {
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
    draftItems: {
      type: [draftItemSchema],
      default: [],
    },
    clarificationPrompt: {
      type: String,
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
