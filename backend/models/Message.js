const mongoose = require("mongoose");

const messageSchema = new mongoose.Schema(
  {
    provider: {
      type: String,
      enum: ["META", "TWILIO"],
      default: "META",
      index: true,
    },
    messageId: {
      type: String,
      required: true,
      trim: true,
      unique: true,
      immutable: true,
    },
    direction: {
      type: String,
      enum: ["INBOUND", "OUTBOUND"],
      default: "INBOUND",
    },
    senderPhone: {
      type: String,
      default: null,
    },
    recipientPhone: {
      type: String,
      default: null,
    },
    type: {
      type: String,
      enum: ["text", "image", "audio", "document", "other"],
      default: "other",
    },
    text: {
      type: String,
      default: null,
    },
    mediaId: {
      type: String,
      default: null,
    },
    mimeType: {
      type: String,
      default: null,
    },
    caption: {
      type: String,
      default: null,
    },
    filename: {
      type: String,
      default: null,
    },
    sha256: {
      type: String,
      default: null,
    },
    mediaAttachments: {
      type: [
        {
          providerMediaId: { type: String, default: null },
          contentType: { type: String, default: null },
          fileSize: { type: Number, min: 0, default: null },
          downloadedAt: { type: Date, default: null },
        },
      ],
      default: [],
    },
    isVoice: {
      type: Boolean,
      default: false,
    },
    providerTimestamp: {
      type: String,
      default: null,
    },
    phoneNumberId: {
      type: String,
      default: null,
    },
    processingStatus: {
      type: String,
      enum: ["PENDING", "PROCESSING", "QUEUED", "PROCESSED", "FAILED"],
      default: "PENDING",
    },
    processingStartedAt: {
      type: Date,
      default: null,
    },
    phoneNumberId: {
      type: String,
      default: null,
    },
    deliveryStatus: {
      type: String,
      enum: ["accepted", "sent", "delivered", "read", "failed", null],
      default: null,
    },
    // Text read from attached media (OCR, speech-to-text, PDF). The original
    // caption stays in `text`; the order pipeline reads both.
    extractedText: {
      type: String,
      default: null,
    },
    extractionSource: {
      type: String,
      enum: ["image_ocr", "image_vision", "voice_transcript", "pdf_text", null],
      default: null,
    },
    extractionLanguage: {
      type: String,
      default: null,
    },
    mediaJobId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "MediaJob",
      default: null,
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      default: null,
    },
    conversationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Conversation",
      default: null,
    },
  },
  { timestamps: true, collection: "messages" }
);

module.exports =
  mongoose.models.Message || mongoose.model("Message", messageSchema);
