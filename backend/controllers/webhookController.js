const crypto = require("crypto");
const Message = require("../models/Message");
const { handleIncomingCustomerMessage } = require("../services/customerRegistrationService");

function safeTimingEqual(leftHex, rightHex) {
  const left = Buffer.from(leftHex);
  const right = Buffer.from(rightHex);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

const verifyWebhook = async (req, res) => {
  const mode = req.query["hub.mode"];
  const suppliedToken = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN;

  if (mode === "subscribe" && verifyToken && suppliedToken === verifyToken) {
    return res.status(200).send(String(challenge || ""));
  };

  return res.sendStatus(403);
}

const verifySignature = (req) => {
  const appSecret = process.env.META_APP_SECRET;
  const signatureHeader = req.get("X-Hub-Signature-256");

  if (!appSecret || !signatureHeader) {
    return false;
  };

  const match = /^sha256=([a-fA-F0-9]{64})$/.exec(signatureHeader);
  if (!match) {
    return false;
  }

  const payload = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
  const expected = crypto
    .createHmac("sha256", appSecret)
    .update(payload)
    .digest("hex");

  return safeTimingEqual(match[1].toLowerCase(), expected);
}

async function saveMessageForIdempotency(message, phoneNumberId) {
  const supportedTypes = ["text", "image", "audio", "document"];
  const content = message[supportedTypes.includes(message.type) ? message.type : ""];
  try {
    const savedMessage = await Message.create({
      messageId: message.id,
      senderPhone: typeof message.from === "string" ? message.from : null,
      type: supportedTypes.includes(message.type) ? message.type : "other",
      text:
        message.type === "text" && content && typeof content.body === "string"
          ? content.body
          : null,
      mediaId: content && typeof content.id === "string" ? content.id : null,
      mimeType:
        content && typeof content.mime_type === "string"
          ? content.mime_type
          : null,
      caption:
        content && typeof content.caption === "string" ? content.caption : null,
      filename:
        content && typeof content.filename === "string"
          ? content.filename
          : null,
      sha256:
        content && typeof content.sha256 === "string" ? content.sha256 : null,
      isVoice: message.type === "audio" && content && content.voice === true,
      providerTimestamp:
        typeof message.timestamp === "string" ? message.timestamp : null,
      phoneNumberId,
    });
    return savedMessage;
  } catch (error) {
    if (error && error.code === 11000) {
      const existingMessage = await Message.findOne({
        messageId: message.id,
      });
      if (existingMessage) {
        return existingMessage;
      }
    }
    throw error;
  }
}

async function parseAndLogMessage(value, phoneNumberId) {
  if (!value || typeof value !== "object") {
    return;
  }

  if (Array.isArray(value.statuses)) {
    for (const status of value.statuses) {
      if (
        typeof status.id === "string" &&
        ["sent", "delivered", "read", "failed"].includes(status.status)
      ) {
        await Message.findOneAndUpdate(
          { messageId: status.id },
          {
            $set: {
              deliveryStatus: status.status,
              recipientPhone:
                typeof status.recipient_id === "string"
                  ? `+${status.recipient_id}`
                  : undefined,
              providerTimestamp:
                typeof status.timestamp === "string"
                  ? status.timestamp
                  : undefined,
            },
          }
        );
      }
      console.log("WhatsApp status notification:", {
        phoneNumberId,
        messageId: status.id || null,
        recipient: status.recipient_id || null,
        status: status.status || null,
        timestamp: status.timestamp || null,
      });
    }
  }

  if (!Array.isArray(value.messages)) {
    return;
  }

  for (const message of value.messages) {
    if (!message || typeof message !== "object") {
      console.warn("WhatsApp webhook contained a malformed message.");
      continue;
    }

    const messageId =
      typeof message.id === "string" && message.id ? message.id : null;

    if (!messageId) {
      console.warn("WhatsApp message received without a message ID.");
      continue;
    }

    const savedMessage = await saveMessageForIdempotency(
      message,
      phoneNumberId
    );
    if (!savedMessage) {
      console.warn("WhatsApp duplicate message record could not be loaded.");
      continue;
    }

    const staleProcessingTime = new Date(Date.now() - 2 * 60 * 1000);
    const claimedMessage = await Message.findOneAndUpdate(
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
    );

    if (!claimedMessage) {
      console.log("Duplicate WhatsApp message ignored:", { messageId });
      continue;
    }

    try {
      await handleIncomingCustomerMessage(claimedMessage);
      claimedMessage.processingStatus = "PROCESSED";
      claimedMessage.processingStartedAt = null;
      await claimedMessage.save();
    } catch (error) {
      claimedMessage.processingStatus = "FAILED";
      claimedMessage.processingStartedAt = null;
      await claimedMessage.save();
      throw error;
    }

    const baseLog = {
      phoneNumberId,
      sender: message.from || null,
      messageId,
      type: message.type || null,
      timestamp: message.timestamp || null,
    };

    if (message.type === "text") {
      console.log("Incoming WhatsApp text message:", {
        ...baseLog,
        text: message.text && typeof message.text.body === "string"
          ? message.text.body
          : "",
      });
      continue;
    }

    if (message.type === "image") {
      console.log("Incoming WhatsApp image message:", {
        ...baseLog,
        mediaId: message.image && message.image.id ? message.image.id : null,
        mimeType: message.image && message.image.mime_type ? message.image.mime_type : null,
        caption: message.image && typeof message.image.caption === "string"
          ? message.image.caption
          : "",
        sha256: message.image && message.image.sha256 ? message.image.sha256 : null,
      });
      continue;
    }

    if (message.type === "audio") {
      console.log("Incoming WhatsApp audio message:", {
        ...baseLog,
        mediaId: message.audio && message.audio.id ? message.audio.id : null,
        mimeType: message.audio && message.audio.mime_type ? message.audio.mime_type : null,
        voice: message.audio && message.audio.voice ? true : false,
        sha256: message.audio && message.audio.sha256 ? message.audio.sha256 : null,
      });
      continue;
    }

    if (message.type === "document") {
      console.log("Incoming WhatsApp document message:", {
        ...baseLog,
        mediaId: message.document && message.document.id ? message.document.id : null,
        mimeType: message.document && message.document.mime_type ? message.document.mime_type : null,
        filename: message.document && message.document.filename
          ? message.document.filename
          : null,
        caption: message.document && typeof message.document.caption === "string"
          ? message.document.caption
          : "",
        sha256: message.document && message.document.sha256 ? message.document.sha256 : null,
      });
      continue;
    }

    console.log("Incoming unsupported WhatsApp message:", baseLog);

  }
}

const receiveWebhook = async (req, res) => {
  if (!verifySignature(req)) {
    return res.sendStatus(401);
  };

  let payload;
  try {
    payload = JSON.parse(req.body.toString("utf8"));
  } catch (_error) {
    console.warn("Received malformed JSON at WhatsApp webhook.");
    return res.sendStatus(400);
  }

  try {
    if (!payload || typeof payload !== "object") {
      console.warn("Received unexpected WhatsApp webhook payload.");
      return res.sendStatus(400);
    }

    if (payload.object !== "whatsapp_business_account") {
      console.warn("Ignoring webhook payload for unexpected object type.");
      return res.sendStatus(200);
    }

    if (!Array.isArray(payload.entry)) {
      console.warn("WhatsApp webhook payload contained no entry array.");
      return res.sendStatus(200);
    }

    for (const entry of payload.entry) {
      if (!entry || !Array.isArray(entry.changes)) {
        continue;
      }

      for (const change of entry.changes) {
        if (!change || change.field !== "messages" || !change.value) {
          continue;
        }

        await parseAndLogMessage(
          change.value,
          change.value.metadata && change.value.metadata.phone_number_id
            ? change.value.metadata.phone_number_id
            : null
        );
      }
    }

    return res.sendStatus(200);
  } catch (error) {
    console.error(
      "WhatsApp webhook processing failed:",
      error && error.name ? error.name : "UnknownError"
    );
    return res.sendStatus(503);
  }
}

module.exports = {
  verifyWebhook,
  receiveWebhook,
};
