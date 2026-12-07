// Durable processing of WhatsApp media (photos, voice notes, PDFs).
//
// The webhook only persists the message and a MediaJob, then returns. A
// worker in this process claims jobs from MongoDB, downloads and validates the
// media, asks the AI service for plain text, and hands that text to the same
// order pipeline used for typed messages. No product matching, credit or
// order logic lives here.
const os = require("node:os");
const MediaJob = require("../models/MediaJob");
const Message = require("../models/Message");
const Customer = require("../models/Customer");
const { downloadTwilioMedia } = require("./twilioMediaService");
const { sendTwilioWhatsAppText } = require("./twilioWhatsAppService");
const { extractMediaText } = require("./aiServiceClient");
const storage = require("./mediaStorage");
const { normalizeWhatsAppPhone } = require("./phoneNumberService");
const { getErrorLogDetails } = require("../utils/errorDiagnostics");

const WORKER_ID = `${os.hostname()}:${process.pid}`;
const KIND_LABEL = { image: "photo", audio: "voice note", pdf: "PDF" };

function intSetting(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function settings() {
  return {
    maxAttempts: intSetting("MEDIA_JOB_MAX_ATTEMPTS", 3),
    lockMs: intSetting("MEDIA_JOB_LOCK_MS", 5 * 60 * 1000),
    retryBaseMs: intSetting("MEDIA_JOB_RETRY_BASE_MS", 30 * 1000),
    pollMs: intSetting("MEDIA_WORKER_POLL_MS", 3000),
    retentionDays: intSetting("MEDIA_RETENTION_DAYS", 30),
    maxAttachments: intSetting("MEDIA_MAX_ATTACHMENTS", 5),
    maxDownloadBytes: intSetting("MEDIA_MAX_DOWNLOAD_BYTES", 16 * 1024 * 1024),
    sendAck: process.env.MEDIA_SEND_ACK !== "0",
  };
}

function kindForContentType(contentType) {
  const type = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("audio/")) return "audio";
  if (type === "application/pdf") return "pdf";
  return "unsupported";
}

// Real file type from the bytes; the declared content type is not trusted.
function sniffType(buffer) {
  const head = buffer.subarray(0, 16);
  const ascii = (start, end) => buffer.subarray(start, end).toString("latin1");
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return ["image", "jpeg", "image/jpeg"];
  if (ascii(0, 8) === "\x89PNG\r\n\x1a\n") return ["image", "png", "image/png"];
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return ["image", "webp", "image/webp"];
  if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") return ["image", "gif", "image/gif"];
  if (ascii(0, 5) === "%PDF-") return ["pdf", "pdf", "application/pdf"];
  if (ascii(0, 4) === "OggS") return ["audio", "ogg", "audio/ogg"];
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return ["audio", "wav", "audio/wav"];
  if (ascii(0, 3) === "ID3" || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) return ["audio", "mp3", "audio/mpeg"];
  if (ascii(0, 5) === "#!AMR") return ["audio", "amr", "audio/amr"];
  if (ascii(4, 8) === "ftyp") return ["audio", "m4a", "audio/mp4"];
  return [null, null, null];
}

function readableChars(text) {
  return (String(text || "").match(/[\p{L}\p{N}]/gu) || []).length;
}

const CUSTOMER_MESSAGES = {
  UNSUPPORTED_TYPE: "Sorry, I can't read this type of file. Please send a photo (JPG or PNG), a PDF or a WhatsApp voice note, or type your order.",
  UNSUPPORTED_AUDIO: "Sorry, I can't play this audio format. Please send a WhatsApp voice note or type your order.",
  ENCRYPTED_PDF: "This PDF is password protected. Please send an unprotected copy or type your order.",
  MALFORMED_PDF: "I couldn't open this PDF. Please send it again or type your order.",
  INVALID_IMAGE: "I couldn't open this image. Please send it again or type your order.",
  UNREADABLE_IMAGE: "I couldn't read the photo clearly. Please send a sharper photo in good light, or type your order.",
  NO_SPEECH: "I couldn't hear an order in the voice note. Please try again in a quieter place, or type your order.",
  INCOMPLETE_AUDIO: "Your voice note seems to have been cut off. Please record it again, or type your order.",
  CORRUPT_AUDIO: "I couldn't play your voice note; the file seems damaged. Please record it again, or type your order.",
  AUDIO_TOO_LONG: "Your voice note is too long. Please send a shorter one, or type your order.",
  EMPTY_TEXT: "I couldn't find any order details in the file. Please type your order or send a clearer copy.",
  FAILED: "Sorry, I couldn't process your file right now. Please type your order or try again later.",
};

function customerMessageFor(code, fallbackMessage) {
  if (CUSTOMER_MESSAGES[code]) return CUSTOMER_MESSAGES[code];
  return fallbackMessage ? `${fallbackMessage} Please send a smaller file or type your order.` : CUSTOMER_MESSAGES.FAILED;
}

async function enqueueMediaJob(message, parsed, { MediaJobModel = MediaJob } = {}) {
  const { maxAttempts, maxAttachments } = settings();
  try {
    return await MediaJobModel.create({
      messageId: message._id,
      providerMessageId: parsed.messageId,
      customerPhone: parsed.senderPhone,
      status: "QUEUED",
      maxAttempts,
      nextAttemptAt: new Date(),
      attachments: parsed.media.slice(0, maxAttachments).map((media) => ({
        index: media.index,
        mediaUrl: media.mediaUrl,
        declaredContentType: media.contentType,
        kind: kindForContentType(media.contentType),
      })),
      history: [{ status: "QUEUED", note: "Received from webhook" }],
    });
  } catch (error) {
    if (error && error.code === 11000) {
      return MediaJobModel.findOne({ messageId: message._id });
    }
    throw error;
  }
}

async function claimNextJob({ MediaJobModel = MediaJob, now = new Date() } = {}) {
  const { lockMs } = settings();
  return MediaJobModel.findOneAndUpdate(
    {
      $or: [
        { status: "QUEUED", nextAttemptAt: { $lte: now } },
        { status: "PROCESSING", lockedAt: { $lt: new Date(now.getTime() - lockMs) } },
      ],
    },
    {
      $set: { status: "PROCESSING", lockedAt: now, lockedBy: WORKER_ID },
      $inc: { attempts: 1 },
    },
    { new: true, sort: { nextAttemptAt: 1 } }
  );
}

class PermanentMediaError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

async function recordOutbound({ to, text, providerId, customerId }) {
  try {
    await Message.create({
      provider: "TWILIO",
      messageId: providerId,
      direction: "OUTBOUND",
      recipientPhone: to,
      type: "text",
      text,
      deliveryStatus: "accepted",
      processingStatus: "PROCESSED",
      customerId: customerId || null,
    });
  } catch (error) {
    if (!error || error.code !== 11000) throw error;
  }
}

async function notifyCustomerOnce(job, text, deps) {
  if (job.customerNotifiedAt) return;
  const sent = await deps.sendTwilio(job.customerPhone, text);
  job.customerNotifiedAt = new Date();
  await job.save();
  const customer = await Customer.findOne({ whatsappPhone: normalizeWhatsAppPhone(job.customerPhone) }).select("_id");
  await recordOutbound({ to: job.customerPhone, text, providerId: sent.sid, customerId: customer && customer._id });
}

async function processAttachment(job, attachment, deps) {
  const { maxDownloadBytes } = settings();
  if (attachment.kind === "unsupported") {
    throw new PermanentMediaError("UNSUPPORTED_TYPE");
  }
  let buffer;
  if (attachment.storageName) {
    buffer = await storage.readMedia(attachment.storageName);
  } else {
    const downloaded = await deps.downloadMedia(attachment.mediaUrl, {
      expectedContentType: attachment.declaredContentType,
      maxBytes: maxDownloadBytes,
    });
    buffer = downloaded.buffer;
  }
  const [kind, detectedType, contentType] = sniffType(buffer);
  if (!kind || kind !== attachment.kind) {
    throw new PermanentMediaError("UNSUPPORTED_TYPE");
  }
  if (!attachment.storageName) {
    const saved = await storage.saveMedia(buffer, detectedType);
    Object.assign(attachment, {
      storageName: saved.name,
      sha256: saved.sha256,
      fileSize: buffer.length,
      detectedType,
      contentType,
      downloadedAt: new Date(),
    });
    await job.save();
  }

  // Same file already read successfully: reuse it instead of paying again.
  const candidates = await deps.MediaJobModel.find({
    _id: { $ne: job._id },
    "attachments.sha256": attachment.sha256,
  })
    .sort({ createdAt: -1 })
    .limit(5)
    .lean();
  let previous = null;
  let reused = null;
  for (const candidate of candidates) {
    reused = candidate.attachments.find(
      (item) => item.sha256 === attachment.sha256 && item.status === "COMPLETED"
    );
    if (reused) {
      previous = candidate;
      break;
    }
  }
  if (reused) {
    attachment.extraction = { ...reused.extraction, reusedFromJobId: previous._id, usage: null };
    attachment.status = "REUSED";
    return;
  }

  const result = await deps.extractMediaText(kind, buffer);
  if (!result.ok) {
    throw new PermanentMediaError(result.errorCode || "UNSUPPORTED_TYPE", result.errorMessage);
  }
  attachment.extraction = {
    text: result.text,
    method: result.method,
    language: result.language || null,
    pages: result.pages || null,
    quality: result.quality || null,
    warnings: result.warnings || [],
    usage: result.usage || null,
  };
  attachment.status = "COMPLETED";
}

function unusableReason(attachment) {
  const extraction = attachment.extraction || {};
  if (readableChars(extraction.text) >= 3) return null;
  if (attachment.kind === "audio") return "NO_SPEECH";
  if (attachment.kind === "image") return "UNREADABLE_IMAGE";
  return "EMPTY_TEXT";
}

const SOURCE_FOR = {
  image: (extraction) => (extraction.method === "vision" ? "image_vision" : "image_ocr"),
  audio: () => "voice_transcript",
  pdf: () => "pdf_text",
};

async function finish(job, status, note, extra = {}) {
  Object.assign(job, extra, { status, lockedAt: null, lockedBy: null });
  if (status === "COMPLETED") job.completedAt = new Date();
  job.history.push({ status, note });
  await job.save();
}

async function processMediaJob(job, overrides = {}) {
  const deps = {
    MediaJobModel: MediaJob,
    downloadMedia: downloadTwilioMedia,
    extractMediaText,
    sendTwilio: sendTwilioWhatsAppText,
    handleIncoming: require("./customerRegistrationService").handleIncomingCustomerMessage,
    ...overrides,
  };
  const sendText = async (to, body) => {
    const sent = await deps.sendTwilio(to, body);
    return { messages: [{ id: sent.sid }] };
  };
  const message = await Message.findById(job.messageId);
  if (!message) {
    await finish(job, "FAILED", "Inbound message record is missing", { lastErrorCode: "MISSING_MESSAGE" });
    return job;
  }

  if (job.pipelineStartedAt && !job.pipelineCompletedAt) {
    // The order pipeline already ran once; repeating it could send a second
    // summary. An administrator decides what to do.
    await finish(job, "NEEDS_REVIEW", "Interrupted after the order pipeline started", {
      lastErrorCode: "PIPELINE_INTERRUPTED",
    });
    return job;
  }

  const { sendAck } = settings();
  if (sendAck && !job.ackMessageId && job.attachments.length) {
    const label = KIND_LABEL[job.attachments[0].kind] || "file";
    const ack = `Thanks, I received your ${label}. I'm reading it now and will reply in a moment.`;
    const sent = await deps.sendTwilio(job.customerPhone, ack);
    job.ackMessageId = sent.sid;
    await job.save();
    const customer = await Customer.findOne({ whatsappPhone: normalizeWhatsAppPhone(job.customerPhone) }).select("_id");
    await recordOutbound({ to: job.customerPhone, text: ack, providerId: sent.sid, customerId: customer && customer._id });
  }

  const rejected = [];
  for (const attachment of job.attachments) {
    if (["COMPLETED", "REUSED", "REJECTED"].includes(attachment.status)) {
      if (attachment.status === "REJECTED") rejected.push(attachment);
      continue;
    }
    try {
      await processAttachment(job, attachment, deps);
    } catch (error) {
      if (!(error instanceof PermanentMediaError)) throw error;
      attachment.status = "REJECTED";
      attachment.errorCode = error.code;
      attachment.errorMessage = error.message;
      rejected.push(attachment);
    }
    await job.save();
  }

  const usable = job.attachments.filter(
    (attachment) => ["COMPLETED", "REUSED"].includes(attachment.status) && !unusableReason(attachment)
  );
  const caption = typeof message.text === "string" ? message.text.trim() : "";
  if (!usable.length && !caption) {
    const first = rejected[0] || job.attachments[0];
    const code = rejected[0] ? rejected[0].errorCode : unusableReason(first);
    await notifyCustomerOnce(job, customerMessageFor(code, rejected[0] && rejected[0].errorMessage), deps);
    const known = await Customer.findOne({ whatsappPhone: normalizeWhatsAppPhone(job.customerPhone) }).select("_id");
    if (known && !message.customerId) message.customerId = known._id;
    message.mediaJobId = job._id;
    message.processingStatus = "PROCESSED";
    await message.save();
    await finish(job, "NEEDS_REVIEW", `Nothing readable (${code})`, { lastErrorCode: code });
    return job;
  }

  const combined = usable
    .map((attachment) => attachment.extraction.text.trim())
    .join("\n\n")
    .slice(0, 7000);
  const firstUsable = usable[0];
  job.combinedText = combined || null;
  job.source = firstUsable ? SOURCE_FOR[firstUsable.kind](firstUsable.extraction) : null;
  job.pipelineStartedAt = new Date();
  await job.save();

  message.extractedText = combined || null;
  message.extractionSource = combined ? job.source : null;
  message.extractionLanguage = firstUsable ? firstUsable.extraction.language || null : null;
  message.mediaJobId = job._id;
  message.mediaAttachments = job.attachments.map((attachment) => ({
    providerMediaId: null,
    contentType: attachment.contentType || attachment.declaredContentType,
    fileSize: attachment.fileSize,
    downloadedAt: attachment.downloadedAt,
  }));
  await message.save();

  try {
    await deps.handleIncoming(message, sendText);
  } catch (error) {
    console.error(
      "Media order pipeline failed:",
      getErrorLogDetails(error, {
        stage: "media_order_pipeline",
        messageId: job.providerMessageId,
        sensitiveValues: [combined, caption, job.customerPhone],
      })
    );
    message.processingStatus = "FAILED";
    await message.save();
    await finish(job, "NEEDS_REVIEW", "Order pipeline failed", {
      lastErrorCode: "PIPELINE_FAILED",
      lastError: error instanceof Error ? error.message.slice(0, 200) : "Unknown error",
    });
    return job;
  }
  job.pipelineCompletedAt = new Date();
  message.processingStatus = "PROCESSED";
  await message.save();
  const note = rejected.length ? `Completed; ${rejected.length} attachment(s) rejected` : "Completed";
  await finish(job, "COMPLETED", note);
  return job;
}

// Claims and runs one job. Transient failures are retried with backoff up to
// maxAttempts; then the customer is told once and the job is FAILED.
async function runOnce(overrides = {}) {
  const MediaJobModel = overrides.MediaJobModel || MediaJob;
  const job = await claimNextJob({ MediaJobModel, now: overrides.now || new Date() });
  if (!job) return null;
  try {
    return await processMediaJob(job, overrides);
  } catch (error) {
    const { retryBaseMs } = settings();
    const code = error && error.code ? String(error.code) : "TRANSIENT_ERROR";
    console.warn(
      "Media job attempt failed:",
      getErrorLogDetails(error, {
        stage: "media_job",
        messageId: job.providerMessageId,
        sensitiveValues: [job.customerPhone],
      })
    );
    job.lastErrorCode = code;
    job.lastError = error instanceof Error ? error.message.slice(0, 200) : "Unknown error";
    // Permanent failures (for example FFmpeg missing, a rejected API key or
    // no credits) fail now instead of repeating the same request.
    const permanent = Boolean(error && error.retryable === false);
    if (permanent || job.attempts >= job.maxAttempts) {
      try {
        await notifyCustomerOnce(job, CUSTOMER_MESSAGES.FAILED, {
          sendTwilio: overrides.sendTwilio || sendTwilioWhatsAppText,
        });
      } catch (_notifyError) {
        // The admin sees the FAILED job; do not loop on notification errors.
      }
      await finish(
        job,
        "FAILED",
        permanent ? `Not retryable (${code})` : `Failed after ${job.attempts} attempts (${code})`
      );
    } else {
      const delay = retryBaseMs * 2 ** (job.attempts - 1);
      job.nextAttemptAt = new Date(Date.now() + delay);
      await finish(job, "QUEUED", `Retry scheduled (${code})`);
    }
    return job;
  }
}

async function retryJob(jobId) {
  const job = await MediaJob.findById(jobId);
  if (!job) return null;
  if (!["FAILED", "NEEDS_REVIEW"].includes(job.status)) {
    throw new Error("Only failed or review jobs can be retried.");
  }
  job.status = "QUEUED";
  job.attempts = 0;
  job.nextAttemptAt = new Date();
  job.pipelineStartedAt = null;
  job.pipelineCompletedAt = null;
  job.customerNotifiedAt = null;
  for (const attachment of job.attachments) {
    if (["REJECTED", "FAILED"].includes(attachment.status)) attachment.status = "PENDING";
  }
  job.history.push({ status: "QUEUED", note: "Retried by administrator" });
  await job.save();
  return job;
}

async function purgeOldMedia({ now = new Date() } = {}) {
  const { retentionDays } = settings();
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
  const jobs = await MediaJob.find({
    updatedAt: { $lt: cutoff },
    status: { $in: ["COMPLETED", "NEEDS_REVIEW", "FAILED"] },
    "attachments.storageName": { $ne: null },
  });
  let purged = 0;
  for (const job of jobs) {
    for (const attachment of job.attachments) {
      if (!attachment.storageName) continue;
      // Another recent job may share the same file (same hash).
      const sharedRecent = await MediaJob.exists({
        _id: { $ne: job._id },
        updatedAt: { $gte: cutoff },
        "attachments.storageName": attachment.storageName,
      });
      if (!sharedRecent) await storage.deleteMedia(attachment.storageName);
      attachment.storageName = null;
      attachment.mediaUrl = null;
      attachment.purgedAt = now;
      purged += 1;
    }
    await job.save();
  }
  return { purged };
}

let timer = null;
let running = false;
let lastPurge = 0;

function startMediaWorker() {
  if (timer) return;
  const { pollMs } = settings();
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      while (await runOnce()) {
        // Drain the queue, one job at a time.
      }
      if (Date.now() - lastPurge > 60 * 60 * 1000) {
        lastPurge = Date.now();
        await purgeOldMedia();
      }
    } catch (error) {
      console.error("Media worker error:", error instanceof Error ? error.message : "Unknown error");
    } finally {
      running = false;
    }
  }, pollMs);
  timer.unref();
}

function stopMediaWorker() {
  if (timer) clearInterval(timer);
  timer = null;
}

function workerStatus() {
  return { running: Boolean(timer), workerId: WORKER_ID, ...settings() };
}

module.exports = {
  kindForContentType,
  sniffType,
  enqueueMediaJob,
  claimNextJob,
  processMediaJob,
  runOnce,
  retryJob,
  purgeOldMedia,
  startMediaWorker,
  stopMediaWorker,
  workerStatus,
  customerMessageFor,
};
