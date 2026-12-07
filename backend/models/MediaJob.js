const mongoose = require("mongoose");

// Durable background job for one inbound WhatsApp message with media.
// One job per message (unique messageId), so a repeated Twilio webhook for
// the same MessageSid can never create a second job.
const attachmentSchema = new mongoose.Schema(
  {
    index: { type: Number, required: true },
    // Provider URL is required to download; it is never logged or returned
    // by the admin API.
    mediaUrl: { type: String, default: null },
    declaredContentType: { type: String, default: null },
    kind: { type: String, enum: ["image", "audio", "pdf", "unsupported"], required: true },
    detectedType: { type: String, default: null },
    contentType: { type: String, default: null },
    fileSize: { type: Number, default: null },
    sha256: { type: String, default: null, index: true },
    storageName: { type: String, default: null },
    downloadedAt: { type: Date, default: null },
    purgedAt: { type: Date, default: null },
    status: {
      type: String,
      enum: ["PENDING", "COMPLETED", "REUSED", "REJECTED", "FAILED"],
      default: "PENDING",
    },
    extraction: {
      text: { type: String, default: null },
      method: { type: String, default: null },
      language: { type: String, default: null },
      pages: { type: mongoose.Schema.Types.Mixed, default: null },
      quality: { type: mongoose.Schema.Types.Mixed, default: null },
      warnings: { type: [String], default: [] },
      usage: { type: mongoose.Schema.Types.Mixed, default: null },
      reusedFromJobId: { type: mongoose.Schema.Types.ObjectId, default: null },
    },
    errorCode: { type: String, default: null },
    errorMessage: { type: String, default: null },
  },
  { _id: false }
);

const mediaJobSchema = new mongoose.Schema(
  {
    messageId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Message",
      required: true,
    },
    providerMessageId: { type: String, required: true },
    provider: { type: String, enum: ["TWILIO"], default: "TWILIO" },
    customerPhone: { type: String, default: null },
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: "Customer", default: null },
    status: {
      type: String,
      enum: ["RECEIVED", "QUEUED", "PROCESSING", "COMPLETED", "NEEDS_REVIEW", "FAILED"],
      default: "RECEIVED",
      index: true,
    },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 3 },
    nextAttemptAt: { type: Date, default: Date.now },
    lockedAt: { type: Date, default: null },
    lockedBy: { type: String, default: null },
    attachments: { type: [attachmentSchema], default: [] },
    combinedText: { type: String, default: null },
    source: { type: String, default: null },
    // Set before the order pipeline runs, so a crash afterwards cannot make a
    // retry send the customer a second summary or create a second order.
    pipelineStartedAt: { type: Date, default: null },
    pipelineCompletedAt: { type: Date, default: null },
    ackMessageId: { type: String, default: null },
    customerNotifiedAt: { type: Date, default: null },
    lastErrorCode: { type: String, default: null },
    lastError: { type: String, default: null },
    completedAt: { type: Date, default: null },
    history: {
      type: [
        {
          at: { type: Date, default: Date.now },
          status: String,
          note: String,
          _id: false,
        },
      ],
      default: [],
    },
  },
  { timestamps: true, collection: "media_jobs" }
);

mediaJobSchema.index({ messageId: 1 }, { unique: true, name: "one_job_per_message" });
mediaJobSchema.index({ status: 1, nextAttemptAt: 1 });

module.exports =
  mongoose.models.MediaJob || mongoose.model("MediaJob", mediaJobSchema);
