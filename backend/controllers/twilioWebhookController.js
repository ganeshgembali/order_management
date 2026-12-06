const twilio = require("twilio");
const Message = require("../models/Message");
const { handleIncomingCustomerMessage } = require("../services/customerRegistrationService");
const {
  sendTwilioWhatsAppText,
} = require("../services/twilioWhatsAppService");
const {
  downloadTwilioMedia,
} = require("../services/twilioMediaService");
const {
  annotateError,
  withProcessingStage,
  getErrorLogDetails,
} = require("../utils/errorDiagnostics");

const MAX_MEDIA_COUNT = 10;

function parseTwilioForm(body = {}) {
  const messageSid =
    typeof body.MessageSid === "string" ? body.MessageSid.trim() : "";
  const from = typeof body.From === "string" ? body.From.trim() : "";
  const to = typeof body.To === "string" ? body.To.trim() : "";
  const text = typeof body.Body === "string" ? body.Body : "";
  const mediaCount = body.NumMedia || "0";
  const parsedCount = /^\d+$/.test(mediaCount)
    ? Number.parseInt(mediaCount, 10)
    : Number.NaN;
  if (
    !messageSid ||
    !/^whatsapp:\+\d{8,15}$/i.test(from) ||
    !/^whatsapp:\+\d{8,15}$/i.test(to) ||
    !Number.isInteger(parsedCount) ||
    parsedCount < 0 ||
    parsedCount > MAX_MEDIA_COUNT
  ) {
    throw new Error("Twilio webhook payload is invalid.");
  }

  const media = [];
  for (let index = 0; index < parsedCount; index += 1) {
    const mediaUrl = body[`MediaUrl${index}`];
    const contentType = body[`MediaContentType${index}`];
    if (typeof mediaUrl !== "string" || typeof contentType !== "string") {
      throw new Error("Twilio webhook media metadata is incomplete.");
    }
    if (
      !contentType.toLowerCase().startsWith("image/") &&
      !contentType.toLowerCase().startsWith("audio/") &&
      contentType.toLowerCase() !== "application/pdf"
    ) {
      throw new Error("Twilio webhook contains an unsupported media type.");
    }
    media.push({ index, mediaUrl, contentType: contentType.toLowerCase() });
  }

  const primaryMedia = media[0] || null;
  const type = !primaryMedia
    ? "text"
    : primaryMedia.contentType.startsWith("image/")
      ? "image"
      : primaryMedia.contentType.startsWith("audio/")
        ? "audio"
        : "document";

  return {
    provider: "TWILIO",
    messageId: messageSid,
    senderPhone: from.replace(/^whatsapp:/i, ""),
    recipientPhone: to.replace(/^whatsapp:/i, ""),
    text: text || null,
    caption: text || null,
    type,
    mimeType: primaryMedia ? primaryMedia.contentType : null,
    media,
  };
}

function getPublicWebhookUrl() {
  const configuredUrl = process.env.TWILIO_WEBHOOK_PUBLIC_URL;
  if (!configuredUrl) return null;

  try {
    if (new URL(configuredUrl).protocol !== "https:") return null;
  } catch (_error) {
    return null;
  }

  return configuredUrl;
}

function validateTwilioSignature(req) {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const signature = req && typeof req.get === "function"
    ? req.get("X-Twilio-Signature")
    : null;
  const url = getPublicWebhookUrl();
  if (
    !accountSid ||
    !token ||
    !signature ||
    !url ||
    !req.body ||
    typeof req.body !== "object" ||
    Array.isArray(req.body)
  ) {
    return false;
  }
  if (req.body.AccountSid !== accountSid) return false;
  return twilio.validateRequest(token, signature, url, req.body);
}

function createTwiml(message) {
  const response = new twilio.twiml.MessagingResponse();
  if (message) response.message(message);
  return response.toString();
}

function sendTwiml(res, status, message = "") {
  return res.status(status).type("text/xml").send(createTwiml(message));
}

function isDuplicateKeyError(error) {
  return error && error.code === 11000;
}

async function processTwilioIncomingMessage(
  parsed,
  {
    MessageModel = Message,
    processIncoming = handleIncomingCustomerMessage,
    sendMessage = sendTwilioWhatsAppText,
    mediaDownloader = downloadTwilioMedia,
  } = {}
) {
  let savedMessage;
  try {
    savedMessage = await withProcessingStage("inbound_message_persistence", () =>
      MessageModel.create({
        provider: "TWILIO",
        messageId: parsed.messageId,
        direction: "INBOUND",
        senderPhone: parsed.senderPhone,
        recipientPhone: parsed.recipientPhone,
        type: parsed.type,
        text: parsed.text,
        caption: parsed.caption,
        mimeType: parsed.mimeType,
        mediaId: parsed.media[0]
          ? parsed.media[0].mediaUrl.split("/").pop().split("?")[0]
          : null,
        mediaAttachments: parsed.media.map((media) => ({
          providerMediaId: media.mediaUrl.split("/").pop().split("?")[0],
          contentType: media.contentType,
          fileSize: null,
          downloadedAt: null,
        })),
        processingStatus: "PENDING",
      })
    );
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    savedMessage = await withProcessingStage("duplicate_webhook_lookup", () =>
      MessageModel.findOne({
        messageId: parsed.messageId,
        provider: "TWILIO",
      })
    );
    if (!savedMessage) throw error;
  }

  const staleProcessingTime = new Date(Date.now() - 2 * 60 * 1000);
  const claimed = await withProcessingStage("duplicate_webhook_claim", () =>
    MessageModel.findOneAndUpdate(
      {
        _id: savedMessage._id,
        $or: [
          { processingStatus: { $in: ["PENDING", "FAILED"] } },
          {
            processingStatus: "PROCESSING",
            processingStartedAt: { $lt: staleProcessingTime },
          },
          { processingStatus: "PROCESSING", processingStartedAt: null },
        ],
      },
      {
        $set: {
          processingStatus: "PROCESSING",
          processingStartedAt: new Date(),
        },
      },
      { new: true }
    )
  );
  if (!claimed) return { duplicate: true, message: savedMessage };

  const sendText = async (recipient, body) => {
    return withProcessingStage("twilio_outbound", async () => {
      const sent = await sendMessage(recipient, body);
      return { messages: [{ id: sent.sid }] };
    });
  };

  try {
    const downloadedMedia = [];
    for (const media of parsed.media) {
      const downloaded = await withProcessingStage("twilio_media_download", () =>
        mediaDownloader(media.mediaUrl, {
          expectedContentType: media.contentType,
        })
      );
      downloadedMedia.push({
        providerMediaId: media.mediaUrl.split("/").pop().split("?")[0],
        contentType: downloaded.contentType || media.contentType,
        fileSize: downloaded.fileSize,
        downloadedAt: new Date(),
      });
    }
    if (downloadedMedia.length) {
      claimed.mediaAttachments = downloadedMedia;
      await withProcessingStage("inbound_media_persistence", () =>
        claimed.save()
      );
    }

    await withProcessingStage("customer_order_processing", () =>
      processIncoming(claimed, sendText)
    );
    claimed.processingStatus = "PROCESSED";
    claimed.processingStartedAt = null;
    await withProcessingStage("inbound_message_completion", () =>
      claimed.save()
    );
    return { duplicate: false, message: claimed };
  } catch (error) {
    const originalError = annotateError(error, "customer_order_processing");
    claimed.processingStatus = "FAILED";
    claimed.processingStartedAt = null;
    try {
      await withProcessingStage("inbound_failure_status_update", () =>
        claimed.save()
      );
    } catch (statusError) {
      console.error(
        "Unable to persist Twilio inbound failure status:",
        getErrorLogDetails(statusError, {
          stage: "inbound_failure_status_update",
          messageId: parsed.messageId,
          sensitiveValues: [
            parsed.text,
            parsed.caption,
            parsed.senderPhone,
            parsed.recipientPhone,
          ],
        })
      );
    }
    throw originalError;
  }
}

function createTwilioWebhookHandler(dependencies = {}) {
  const validateSignature = dependencies.validateSignature || validateTwilioSignature;
  const processMessage =
    dependencies.processMessage || processTwilioIncomingMessage;

  return async function twilioWebhookHandler(req, res) {
    const signatureValid = validateSignature(req);
    console.info("Twilio webhook signature validation:", {
      valid: signatureValid,
      accountSidMatches:
        Boolean(req.body && req.body.AccountSid) &&
        req.body.AccountSid === process.env.TWILIO_ACCOUNT_SID,
    });
    if (!signatureValid) {
      return sendTwiml(res, 403);
    }

    let parsed;
    try {
      parsed = parseTwilioForm(req.body);
    } catch (_error) {
      return sendTwiml(res, 400, "The WhatsApp message could not be read.");
    }

    try {
      await processMessage(parsed, dependencies);
      return sendTwiml(res, 200);
    } catch (error) {
      console.error(
        "Twilio WhatsApp webhook processing failed:",
        getErrorLogDetails(error, {
          stage: "webhook_processing",
          messageId: parsed.messageId,
          sensitiveValues: [
            parsed.text,
            parsed.caption,
            parsed.senderPhone,
            parsed.recipientPhone,
          ],
        })
      );
      return sendTwiml(
        res,
        503,
        "We could not process your message right now. Please try again shortly."
      );
    }
  };
}

module.exports = {
  parseTwilioForm,
  validateTwilioSignature,
  createTwiml,
  processTwilioIncomingMessage,
  createTwilioWebhookHandler,
};
