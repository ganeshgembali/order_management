const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const ALLOWED_MEDIA_HOSTS = ["lookaside.fbsbx.com"];

function getApiConfig() {
  const { WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_API_VERSION } =
    process.env;

  if (
    !WHATSAPP_ACCESS_TOKEN ||
    !WHATSAPP_PHONE_NUMBER_ID ||
    !WHATSAPP_API_VERSION
  ) {
    throw new Error(
      "WhatsApp configuration is incomplete. Check WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID, and WHATSAPP_API_VERSION."
    );
  }

  if (!/^v\d+\.\d+$/.test(WHATSAPP_API_VERSION)) {
    throw new Error("WHATSAPP_API_VERSION must use the format vNN.N.");
  }

  return {
    accessToken: WHATSAPP_ACCESS_TOKEN,
    phoneNumberId: WHATSAPP_PHONE_NUMBER_ID,
    apiVersion: WHATSAPP_API_VERSION,
  };
}

function normalizeRecipient(phoneNumber) {
  if (typeof phoneNumber !== "string" || !/^\+?\d{8,15}$/.test(phoneNumber)) {
    throw new Error("Recipient must be a phone number in international format.");
  }

  return phoneNumber.replace(/^\+/, "");
}

async function readJsonResponse(response) {
  let responseBody = {};
  try {
    responseBody = await response.json();
  } catch (_error) {
    responseBody = {};
  }

  if (!response.ok) {
    const metaCode =
      responseBody && responseBody.error && responseBody.error.code
        ? ` (Meta error ${responseBody.error.code})`
        : "";
    const error = new Error(
      `WhatsApp Graph API returned HTTP ${response.status}${metaCode}.`
    );
    error.status = response.status;
    throw error;
  }

  return responseBody;
}

async function graphRequest(
  path,
  { method = "GET", body, includePhoneNumberId = true } = {}
) {
  const { accessToken, phoneNumberId, apiVersion } = getApiConfig();
  const resourcePath = includePhoneNumberId
    ? `${encodeURIComponent(phoneNumberId)}/${path}`
    : path;
  const url = `https://graph.facebook.com/${apiVersion}/${resourcePath}`;

  let response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch (_error) {
    throw new Error("Unable to reach the WhatsApp Graph API.");
  }

  return readJsonResponse(response);
}

async function sendWhatsAppText(recipientPhoneNumber, messageText) {
  if (typeof messageText !== "string" || !messageText.trim()) {
    throw new Error("Message text is required.");
  }

  return graphRequest("messages", {
    method: "POST",
    body: {
      messaging_product: "whatsapp",
      to: normalizeRecipient(recipientPhoneNumber),
      type: "text",
      text: { body: messageText },
    },
  });
}

async function sendWhatsAppTemplate(
  recipientPhoneNumber,
  templateName,
  languageCode,
  components = []
) {
  if (typeof templateName !== "string" || !templateName.trim()) {
    throw new Error("WhatsApp template name is required.");
  }
  if (typeof languageCode !== "string" || !languageCode.trim()) {
    throw new Error("WhatsApp template language code is required.");
  }
  if (!Array.isArray(components)) {
    throw new Error("WhatsApp template components must be an array.");
  }

  return graphRequest("messages", {
    method: "POST",
    body: {
      messaging_product: "whatsapp",
      to: normalizeRecipient(recipientPhoneNumber),
      type: "template",
      template: {
        name: templateName,
        language: { code: languageCode },
        ...(components.length ? { components } : {}),
      },
    },
  });
}

async function getWhatsAppMedia(mediaId) {
  if (typeof mediaId !== "string" || !mediaId.trim()) {
    throw new Error("WhatsApp media ID is required.");
  }

  return graphRequest(encodeURIComponent(mediaId), {
    includePhoneNumberId: false,
  });
}

function isAllowedMediaUrl(mediaUrl) {
  let parsedUrl;
  try {
    parsedUrl = new URL(mediaUrl);
  } catch (_error) {
    return false;
  }

  const hostAllowed =
    ALLOWED_MEDIA_HOSTS.includes(parsedUrl.hostname) ||
    parsedUrl.hostname.endsWith(".fbcdn.net");

  return parsedUrl.protocol === "https:" && hostAllowed;
}

async function downloadWhatsAppMedia(mediaId, maxBytes = MAX_MEDIA_BYTES) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error("Media download size limit must be a positive integer.");
  }

  const { accessToken } = getApiConfig();
  const metadata = await getWhatsAppMedia(mediaId);
  if (typeof metadata.url !== "string" || !isAllowedMediaUrl(metadata.url)) {
    throw new Error("Meta returned an invalid WhatsApp media download URL.");
  }

  let response;
  try {
    response = await fetch(metadata.url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      redirect: "manual",
    });
  } catch (_error) {
    throw new Error("Unable to download WhatsApp media from Meta.");
  }

  if (!response.ok) {
    throw new Error(`WhatsApp media download returned HTTP ${response.status}.`);
  }

  const declaredSize = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
    throw new Error("WhatsApp media exceeds the configured download size limit.");
  }

  if (!response.body) {
    throw new Error("WhatsApp media response contained no file data.");
  }

  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new Error("WhatsApp media exceeds the configured download size limit.");
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes("size limit")) {
      throw error;
    }
    throw new Error("Unable to read downloaded WhatsApp media.");
  }

  return {
    buffer: Buffer.concat(chunks, totalBytes),
    mimeType: response.headers.get("content-type") || metadata.mime_type || null,
    sha256: metadata.sha256 || null,
    fileSize: totalBytes,
  };
}

module.exports = {
  sendWhatsAppText,
  sendWhatsAppTemplate,
  getWhatsAppMedia,
  downloadWhatsAppMedia,
  sendTextMessage: sendWhatsAppText,
};
