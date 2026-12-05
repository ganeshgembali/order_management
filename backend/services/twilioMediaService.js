const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const TWILIO_API_HOST = "api.twilio.com";

function isTwilioCdnHost(hostname) {
  return hostname === "twiliocdn.com" || hostname.endsWith(".twiliocdn.com");
}

function validateMediaUrl(mediaUrl, accountSid) {
  let url;
  try {
    url = new URL(mediaUrl);
  } catch (_error) {
    throw new Error("Twilio media URL is invalid.");
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== TWILIO_API_HOST ||
    !url.pathname.startsWith(
      `/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/`
    )
  ) {
    throw new Error("Twilio media URL is not an allowed Twilio resource.");
  }
  return url;
}

function isSupportedContentType(contentType) {
  const type = String(contentType || "").split(";")[0].trim().toLowerCase();
  return (
    type.startsWith("image/") ||
    type.startsWith("audio/") ||
    type === "application/pdf"
  );
}

async function readBoundedBody(response, maxBytes) {
  const declaredSize = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
    throw new Error("Twilio media exceeds the download size limit.");
  }
  if (!response.body) {
    throw new Error("Twilio media response contained no file data.");
  }

  const reader = response.body.getReader();
  const chunks = [];
  let fileSize = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    fileSize += value.byteLength;
    if (fileSize > maxBytes) {
      await reader.cancel();
      throw new Error("Twilio media exceeds the download size limit.");
    }
    chunks.push(Buffer.from(value));
  }
  return { buffer: Buffer.concat(chunks, fileSize), fileSize };
}

async function downloadTwilioMedia(
  mediaUrl,
  {
    expectedContentType,
    fetchImpl = fetch,
    accountSid = process.env.TWILIO_ACCOUNT_SID,
    authToken = process.env.TWILIO_AUTH_TOKEN,
    maxBytes = MAX_MEDIA_BYTES,
  } = {}
) {
  if (!accountSid || !authToken) {
    throw new Error("Twilio media download credentials are not configured.");
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error("Twilio media size limit must be a positive integer.");
  }
  if (!isSupportedContentType(expectedContentType)) {
    throw new Error("Twilio media type is not supported.");
  }

  const url = validateMediaUrl(mediaUrl, accountSid);
  const credentials = Buffer.from(`${accountSid}:${authToken}`).toString("base64");
  let response = await fetchImpl(url, {
    headers: { Authorization: `Basic ${credentials}` },
    redirect: "manual",
  });

  if ([301, 302, 303, 307, 308].includes(response.status)) {
    const location = response.headers.get("location");
    if (!location) throw new Error("Twilio media redirect was missing a location.");
    const redirectedUrl = new URL(location, url);
    if (
      redirectedUrl.protocol !== "https:" ||
      !isTwilioCdnHost(redirectedUrl.hostname)
    ) {
      throw new Error("Twilio media redirected to an untrusted host.");
    }
    response = await fetchImpl(redirectedUrl, {
      redirect: "manual",
    });
  }

  if (!response.ok) {
    throw new Error(`Twilio media download returned HTTP ${response.status}.`);
  }
  const contentType =
    response.headers.get("content-type") || expectedContentType;
  if (!isSupportedContentType(contentType)) {
    throw new Error("Twilio media response type is not supported.");
  }
  const content = await readBoundedBody(response, maxBytes);
  return {
    buffer: content.buffer,
    fileSize: content.fileSize,
    contentType: contentType.split(";")[0].trim().toLowerCase(),
  };
}

module.exports = {
  downloadTwilioMedia,
  validateMediaUrl,
  isSupportedContentType,
};
