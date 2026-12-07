const twilio = require("twilio");
const TWILIO_SANDBOX_SENDER = "whatsapp:+14155238886";

function parseAllowedSandboxRecipients(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(
      "Sandbox sending requires TWILIO_SANDBOX_ALLOWED_TO to be configured."
    );
  }
  const recipients = value.split(",").map((number) => number.trim());
  if (recipients.some((number) => !number)) {
    throw new Error("TWILIO_SANDBOX_ALLOWED_TO contains an invalid entry.");
  }
  return new Set(recipients.map(normalizeWhatsAppAddress));
}

function getTwilioConfig(env = process.env) {
  const accountSid = env.TWILIO_ACCOUNT_SID;
  const authToken = env.TWILIO_AUTH_TOKEN;
  const configuredFrom = env.TWILIO_WHATSAPP_FROM;
  if (!accountSid || !authToken || !configuredFrom) {
    throw new Error(
      "Twilio configuration is incomplete. Check TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_WHATSAPP_FROM."
    );
  }
  const from = normalizeWhatsAppAddress(configuredFrom);
  const sandboxMode = env.TWILIO_SANDBOX_TEST_MODE === "1";
  if (from === TWILIO_SANDBOX_SENDER || sandboxMode) {
    if (!sandboxMode) {
      throw new Error(
        "Twilio Sandbox sending is disabled; set TWILIO_SANDBOX_TEST_MODE=1 for an explicitly initiated test."
      );
    }
    if (!env.TWILIO_SANDBOX_EXPECTED_FROM) {
      throw new Error(
        "Sandbox sending requires TWILIO_SANDBOX_EXPECTED_FROM."
      );
    }
    const expectedFrom = normalizeWhatsAppAddress(
      env.TWILIO_SANDBOX_EXPECTED_FROM
    );
    if (
      expectedFrom !== TWILIO_SANDBOX_SENDER ||
      from !== expectedFrom
    ) {
      throw new Error(
        "Configured Twilio sender does not match the expected Sandbox sender."
      );
    }
    return {
      accountSid,
      authToken,
      from,
      sandboxMode: true,
      allowedRecipients: parseAllowedSandboxRecipients(
        env.TWILIO_SANDBOX_ALLOWED_TO
      ),
    };
  }
  return { accountSid, authToken, from, sandboxMode: false };
}

function normalizeWhatsAppAddress(address) {
  if (typeof address !== "string" || !address.trim()) {
    throw new Error("A WhatsApp phone number is required.");
  }
  const normalized = address.trim().replace(/^whatsapp:/i, "");
  if (!/^\+[1-9]\d{7,14}$/.test(normalized)) {
    throw new Error("WhatsApp phone number must use international E.164 format.");
  }
  return `whatsapp:${normalized}`;
}

async function sendTwilioWhatsAppText(to, body, clientOverride) {
  if (typeof body !== "string" || !body.trim()) {
    throw new Error("Message text is required.");
  }
  const config = getTwilioConfig();
  const recipient = normalizeWhatsAppAddress(to);
  if (
    config.sandboxMode &&
    !config.allowedRecipients.has(recipient)
  ) {
    throw new Error(
      "Recipient is not included in TWILIO_SANDBOX_ALLOWED_TO."
    );
  }
  const client =
    clientOverride || twilio(config.accountSid, config.authToken);

  try {
    const message = await client.messages.create({
      from: config.from,
      to: recipient,
      body,
    });
    if (!message || typeof message.sid !== "string" || !message.sid) {
      throw new Error("Twilio did not return a message SID.");
    }
    return {
      sid: message.sid,
      status: message.status || "accepted",
      to: message.to || recipient,
      from: message.from || config.from,
    };
  } catch (error) {
    if (error && error.message === "Twilio did not return a message SID.") {
      throw error;
    }
    const code = error && Number.isInteger(error.code) ? ` (Twilio ${error.code})` : "";
    throw new Error(`Twilio WhatsApp message request failed${code}.`, {
      cause: error,
    });
  }
}

// Approved WhatsApp template (Twilio Content API), required outside the
// 24-hour customer-service window.
async function sendTwilioWhatsAppTemplate(to, contentSid, variables = {}, clientOverride) {
  if (typeof contentSid !== "string" || !/^HX[0-9a-f]{32}$/i.test(contentSid)) {
    throw new Error("A valid Twilio content template SID is required.");
  }
  const config = getTwilioConfig();
  const recipient = normalizeWhatsAppAddress(to);
  if (config.sandboxMode && !config.allowedRecipients.has(recipient)) {
    throw new Error("Recipient is not included in TWILIO_SANDBOX_ALLOWED_TO.");
  }
  const client = clientOverride || twilio(config.accountSid, config.authToken);
  try {
    const message = await client.messages.create({
      from: config.from,
      to: recipient,
      contentSid,
      contentVariables: JSON.stringify(variables),
    });
    if (!message || typeof message.sid !== "string" || !message.sid) {
      throw new Error("Twilio did not return a message SID.");
    }
    return { sid: message.sid, status: message.status || "accepted" };
  } catch (error) {
    if (error && error.message === "Twilio did not return a message SID.") throw error;
    const code = error && Number.isInteger(error.code) ? ` (Twilio ${error.code})` : "";
    throw new Error(`Twilio WhatsApp template request failed${code}.`, { cause: error });
  }
}

module.exports = {
  sendTwilioWhatsAppTemplate,
  getTwilioConfig,
  normalizeWhatsAppAddress,
  sendTwilioWhatsAppText,
};
