const twilio = require("twilio");

function getTwilioConfig() {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_WHATSAPP_FROM;
  if (!accountSid || !authToken || !from) {
    throw new Error(
      "Twilio configuration is incomplete. Check TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_WHATSAPP_FROM."
    );
  }
  return { accountSid, authToken, from: normalizeWhatsAppAddress(from) };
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
  const client =
    clientOverride || twilio(config.accountSid, config.authToken);

  try {
    const message = await client.messages.create({
      from: config.from,
      to: normalizeWhatsAppAddress(to),
      body,
    });
    if (!message || typeof message.sid !== "string" || !message.sid) {
      throw new Error("Twilio did not return a message SID.");
    }
    return {
      sid: message.sid,
      status: message.status || "accepted",
      to: message.to || normalizeWhatsAppAddress(to),
      from: message.from || config.from,
    };
  } catch (error) {
    if (error && error.message === "Twilio did not return a message SID.") {
      throw error;
    }
    const code = error && Number.isInteger(error.code) ? ` (Twilio ${error.code})` : "";
    throw new Error(`Twilio WhatsApp message request failed${code}.`);
  }
}

module.exports = {
  getTwilioConfig,
  normalizeWhatsAppAddress,
  sendTwilioWhatsAppText,
};
