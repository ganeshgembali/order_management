const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const twilio = require("twilio");

const {
  parseTwilioForm,
  createTwilioWebhookHandler,
  processTwilioIncomingMessage,
  validateTwilioSignature,
} = require("../controllers/twilioWebhookController");
const { downloadTwilioMedia } = require("../services/twilioMediaService");
const {
  sendTwilioWhatsAppText,
} = require("../services/twilioWhatsAppService");
const { withProcessingStage } = require("../utils/errorDiagnostics");
const { hasOrderText } = require("../services/customerRegistrationService");

const originalEnv = {};
const testEnv = {
  TWILIO_ACCOUNT_SID: "test-account-sid",
  TWILIO_AUTH_TOKEN: "twilio-test-auth-token",
  TWILIO_WHATSAPP_FROM: "whatsapp:+14155238886",
  TWILIO_WEBHOOK_PUBLIC_URL:
    "https://example.ngrok-free.app/webhooks/twilio/whatsapp",
  TWILIO_SANDBOX_TEST_MODE: "1",
  TWILIO_SANDBOX_EXPECTED_FROM: "whatsapp:+14155238886",
  TWILIO_SANDBOX_ALLOWED_TO: "+15551234567",
};

before(() => {
  for (const [key, value] of Object.entries(testEnv)) {
    originalEnv[key] = process.env[key];
    process.env[key] = value;
  }
});

after(() => {
  for (const key of Object.keys(testEnv)) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

function sampleForm(overrides = {}) {
  return {
    AccountSid: testEnv.TWILIO_ACCOUNT_SID,
    From: "whatsapp:+15551234567",
    To: "whatsapp:+14155238886",
    Body: "Please help with my order",
    MessageSid: "SM12345678901234567890123456789012",
    NumMedia: "0",
    ...overrides,
  };
}

async function withEnvOverrides(overrides, callback) {
  const previous = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await callback();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

test("parses Twilio form-encoded inbound text and addresses", () => {
  const parsed = parseTwilioForm(sampleForm());

  assert.equal(parsed.provider, "TWILIO");
  assert.equal(parsed.messageId, "SM12345678901234567890123456789012");
  assert.equal(parsed.senderPhone, "+15551234567");
  assert.equal(parsed.recipientPhone, "+14155238886");
  assert.equal(parsed.text, "Please help with my order");
  assert.equal(parsed.type, "text");
  assert.deepEqual(parsed.media, []);
});

test("parses multiple image, audio and PDF attachments", () => {
  const parsed = parseTwilioForm(
    sampleForm({
      NumMedia: "3",
      MediaUrl0:
        "https://api.twilio.com/2010-04-01/Accounts/AC123/Messages/SM123/Media/ME1",
      MediaContentType0: "image/jpeg",
      MediaUrl1:
        "https://api.twilio.com/2010-04-01/Accounts/AC123/Messages/SM123/Media/ME2",
      MediaContentType1: "audio/ogg",
      MediaUrl2:
        "https://api.twilio.com/2010-04-01/Accounts/AC123/Messages/SM123/Media/ME3",
      MediaContentType2: "application/pdf",
    })
  );

  assert.equal(parsed.type, "image");
  assert.equal(parsed.media.length, 3);
  assert.deepEqual(
    parsed.media.map((item) => item.contentType),
    ["image/jpeg", "audio/ogg", "application/pdf"]
  );
});

test("Twilio media captions use the existing order text path", () => {
  assert.equal(
    hasOrderText({
      provider: "TWILIO",
      type: "image",
      text: "I need 10 boxes",
    }),
    true
  );
  assert.equal(
    hasOrderText({
      provider: "TWILIO",
      type: "audio",
      text: null,
    }),
    false
  );
  assert.equal(
    hasOrderText({
      provider: "META",
      type: "image",
      text: "caption",
    }),
    false
  );
});

test("authenticates media download and follows only Twilio CDN redirects", async () => {
  const requests = [];
  const responses = [
    new Response(null, {
      status: 302,
      headers: { Location: "https://media.twiliocdn.com/media/file?token=signed" },
    }),
    new Response(Buffer.from("pdf-data"), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Length": "8",
      },
    }),
  ];
  const result = await downloadTwilioMedia(
    `https://api.twilio.com/2010-04-01/Accounts/${testEnv.TWILIO_ACCOUNT_SID}/Messages/SM1/Media/ME1`,
    {
      expectedContentType: "application/pdf",
      fetchImpl: async (url, options) => {
        requests.push({ url: String(url), options });
        return responses.shift();
      },
    }
  );

  assert.equal(result.fileSize, 8);
  assert.equal(result.contentType, "application/pdf");
  assert.equal(result.buffer.toString(), "pdf-data");
  assert.equal(
    requests[0].options.headers.Authorization,
    `Basic ${Buffer.from(
      `${testEnv.TWILIO_ACCOUNT_SID}:${testEnv.TWILIO_AUTH_TOKEN}`
    ).toString("base64")}`
  );
  assert.equal(requests[1].options.headers, undefined);
});

test("claims a MessageSid once, queues media for the worker and skips a duplicate", async () => {
  const records = new Map();
  let processCount = 0;
  let enqueueCount = 0;
  const MessageModel = {
    async create(document) {
      if (records.has(document.messageId)) {
        const duplicate = new Error("duplicate");
        duplicate.code = 11000;
        throw duplicate;
      }
      const saved = {
        ...document,
        _id: document.messageId,
        async save() {
          records.set(this.messageId, this);
        },
      };
      records.set(saved.messageId, saved);
      return saved;
    },
    async findOne(query) {
      return records.get(query.messageId) || null;
    },
    async findOneAndUpdate(filter, update) {
      const saved = [...records.values()].find((item) => item._id === filter._id);
      if (!saved || !["PENDING", "FAILED"].includes(saved.processingStatus)) {
        return null;
      }
      Object.assign(saved, update.$set);
      return saved;
    },
  };
  const parsed = parseTwilioForm(
    sampleForm({
      NumMedia: "1",
      MediaUrl0:
        "https://api.twilio.com/2010-04-01/Accounts/AC1/Messages/SM1/Media/ME1",
      MediaContentType0: "image/jpeg",
    })
  );
  const deps = {
    MessageModel,
    processIncoming: async () => {
      processCount += 1;
    },
    sendMessage: async () => ({ sid: "SM-OUT" }),
    enqueueJob: async (message, form) => {
      enqueueCount += 1;
      assert.equal(form.media[0].contentType, "image/jpeg");
      return { _id: "job-1", messageId: message._id };
    },
  };

  const first = await processTwilioIncomingMessage(parsed, deps);
  const duplicate = await processTwilioIncomingMessage(parsed, deps);

  assert.equal(first.duplicate, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(first.queued, true);
  assert.equal(processCount, 0, "media is not processed inside the webhook");
  assert.equal(enqueueCount, 1);
  assert.equal(records.get(parsed.messageId).provider, "TWILIO");
  assert.equal(records.get(parsed.messageId).processingStatus, "QUEUED");
});

test("webhook handler returns valid TwiML and rejects invalid signatures", async () => {
  const body = sampleForm();
  const request = {
    body,
    get: (name) => {
      if (name.toLowerCase() === "host") return "localhost:5000";
      if (name.toLowerCase() === "x-forwarded-proto") return "http";
      return null;
    },
    protocol: "http",
    originalUrl: "/webhooks/twilio/whatsapp",
  };
  const url = testEnv.TWILIO_WEBHOOK_PUBLIC_URL;
  const signature = twilio.getExpectedTwilioSignature(
    testEnv.TWILIO_AUTH_TOKEN,
    url,
    body
  );
  request.get = (name) => {
    if (name.toLowerCase() === "host") return "localhost:5000";
    if (name.toLowerCase() === "x-forwarded-proto") return "http";
    if (name.toLowerCase() === "x-twilio-signature") return signature;
    return null;
  };
  assert.equal(validateTwilioSignature(request), true);
  assert.equal(
    validateTwilioSignature({
      ...request,
      body: { ...body, Body: "tampered message" },
    }),
    false
  );
  assert.equal(
    validateTwilioSignature({
      ...request,
      body: { ...body, AccountSid: "invalid-test-account-sid" },
    }),
    false
  );
  const configuredUrl = process.env.TWILIO_WEBHOOK_PUBLIC_URL;
  delete process.env.TWILIO_WEBHOOK_PUBLIC_URL;
  try {
    assert.equal(validateTwilioSignature(request), false);
  } finally {
    process.env.TWILIO_WEBHOOK_PUBLIC_URL = configuredUrl;
  }

  let called = 0;
  const handler = createTwilioWebhookHandler({
    validateSignature: () => false,
    processMessage: async () => {
      called += 1;
    },
  });
  const response = {
    statusCode: null,
    contentType: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    type(type) {
      this.contentType = type;
      return this;
    },
    send(bodyText) {
      this.body = bodyText;
      return this;
    },
  };

  const signatureLogs = [];
  const originalConsoleInfo = console.info;
  console.info = (...args) => signatureLogs.push(args);
  try {
    await handler(request, response);
  } finally {
    console.info = originalConsoleInfo;
  }
  assert.equal(response.statusCode, 403);
  assert.equal(response.contentType, "text/xml");
  assert.match(response.body, /<Response/);
  assert.equal(called, 0);

  const successfulHandler = createTwilioWebhookHandler({
    validateSignature: () => true,
    processMessage: async (parsed) => {
      called += 1;
      assert.equal(parsed.messageId, body.MessageSid);
      assert.equal(parsed.senderPhone, "+15551234567");
    },
  });
  const successResponse = {
    statusCode: null,
    contentType: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    type(type) {
      this.contentType = type;
      return this;
    },
    send(bodyText) {
      this.body = bodyText;
      return this;
    },
  };
  console.info = (...args) => signatureLogs.push(args);
  try {
    await successfulHandler(request, successResponse);
  } finally {
    console.info = originalConsoleInfo;
  }
  assert.equal(successResponse.statusCode, 200);
  assert.equal(successResponse.contentType, "text/xml");
  assert.match(successResponse.body, /<Response/);
  assert.equal(called, 1);
  assert.deepEqual(
    signatureLogs.map((entry) => entry[1]),
    [
      { valid: false, accountSidMatches: true },
      { valid: true, accountSidMatches: true },
    ]
  );
  assert.doesNotMatch(
    JSON.stringify(signatureLogs),
    /Please help with my order|twilio-test-auth-token/
  );
});

test("webhook failure logs the stage and SID without message or phone", async () => {
  const body = sampleForm({
    Body: "Do not log this private message",
    MessageSid: "SM-CORRELATION-123",
  });
  const request = {
    body,
    get: (name) =>
      name.toLowerCase() === "x-twilio-signature" ? "test-signature" : null,
  };
  const cause = Object.assign(new Error("network request failed"), {
    code: "ECONNREFUSED",
  });
  const original = new Error("AI service connection failure", { cause });
  const stagedError = await withProcessingStage("intent_extraction", async () => {
    throw original;
  }).catch((error) => error);
  const logs = [];
  const originalError = console.error;
  console.error = (...args) => logs.push(args);
  const response = {
    statusCode: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    type() {
      return this;
    },
    send(value) {
      this.body = value;
      return this;
    },
  };
  try {
    await createTwilioWebhookHandler({
      validateSignature: () => true,
      processMessage: async () => {
        throw stagedError;
      },
    })(request, response);
  } finally {
    console.error = originalError;
  }

  assert.equal(response.statusCode, 503);
  assert.equal(logs[0][1].stage, "intent_extraction");
  assert.equal(logs[0][1].messageId, "SM-CORRELATION-123");
  assert.equal(logs[0][1].error.cause.code, "ECONNREFUSED");
  assert.doesNotMatch(
    JSON.stringify(logs),
    /Do not log this private message|\+15551234567|twilio-test-auth-token/
  );
});

test("Twilio outbound uses the SDK message API with WhatsApp addresses", async () => {
  let payload;
  const client = {
    messages: {
      create: async (body) => {
        payload = body;
        return { sid: "SM-OUTBOUND", status: "queued", to: body.to, from: body.from };
      },
    },
  };

  const result = await sendTwilioWhatsAppText(
    "+15551234567",
    "Test message",
    client
  );

  assert.deepEqual(payload, {
    from: "whatsapp:+14155238886",
    to: "whatsapp:+15551234567",
    body: "Test message",
  });
  assert.equal(result.sid, "SM-OUTBOUND");
});

test("Twilio outbound preserves provider errors as the original cause", async () => {
  const providerError = Object.assign(
    new Error("provider rejected test recipient +15551234567"),
    { code: 63016 }
  );
  const client = {
    messages: {
      create: async () => {
        throw providerError;
      },
    },
  };

  await assert.rejects(
    sendTwilioWhatsAppText("+15551234567", "Test message", client),
    (error) =>
      error.message === "Twilio WhatsApp message request failed (Twilio 63016)." &&
      error.cause === providerError
  );
});

test("Sandbox outbound blocks messages when explicit test mode is missing", async () => {
  let sendCalls = 0;
  const client = {
    messages: {
      create: async () => {
        sendCalls += 1;
        return { sid: "SM-UNEXPECTED" };
      },
    },
  };

  await withEnvOverrides(
    { TWILIO_SANDBOX_TEST_MODE: undefined },
    async () => {
      await assert.rejects(
        sendTwilioWhatsAppText("+15551234567", "Manual test", client),
        /TWILIO_SANDBOX_TEST_MODE=1/
      );
    }
  );
  assert.equal(sendCalls, 0);
});

test("Sandbox outbound blocks messages when the allowlist is missing", async () => {
  let sendCalls = 0;
  const client = {
    messages: {
      create: async () => {
        sendCalls += 1;
        return { sid: "SM-UNEXPECTED" };
      },
    },
  };

  await withEnvOverrides(
    { TWILIO_SANDBOX_ALLOWED_TO: undefined },
    async () => {
      await assert.rejects(
        sendTwilioWhatsAppText("+15551234567", "Manual test", client),
        /TWILIO_SANDBOX_ALLOWED_TO/
      );
    }
  );
  assert.equal(sendCalls, 0);
});

test("Sandbox outbound blocks messages when the expected sender is missing", async () => {
  let sendCalls = 0;
  const client = {
    messages: {
      create: async () => {
        sendCalls += 1;
        return { sid: "SM-UNEXPECTED" };
      },
    },
  };

  await withEnvOverrides(
    { TWILIO_SANDBOX_EXPECTED_FROM: undefined },
    async () => {
      await assert.rejects(
        sendTwilioWhatsAppText("+15551234567", "Manual test", client),
        /TWILIO_SANDBOX_EXPECTED_FROM/
      );
    }
  );
  assert.equal(sendCalls, 0);
});

test("Sandbox outbound blocks an incorrectly configured sender", async () => {
  let sendCalls = 0;
  const client = {
    messages: {
      create: async () => {
        sendCalls += 1;
        return { sid: "SM-UNEXPECTED" };
      },
    },
  };

  await withEnvOverrides(
    { TWILIO_WHATSAPP_FROM: "whatsapp:+15005550006" },
    async () => {
      await assert.rejects(
        sendTwilioWhatsAppText("+15551234567", "Manual test", client),
        /does not match the expected Sandbox sender/
      );
    }
  );
  assert.equal(sendCalls, 0);
});

test("Sandbox outbound blocks recipients outside the explicit allowlist", async () => {
  let sendCalls = 0;
  const client = {
    messages: {
      create: async () => {
        sendCalls += 1;
        return { sid: "SM-UNEXPECTED" };
      },
    },
  };

  await assert.rejects(
    sendTwilioWhatsAppText("+15557654321", "Manual test", client),
    /not included in TWILIO_SANDBOX_ALLOWED_TO/
  );
  assert.equal(sendCalls, 0);
});

test("Sandbox mode does not change sending through a non-Sandbox production sender", async () => {
  let payload;
  const client = {
    messages: {
      create: async (message) => {
        payload = message;
        return { sid: "SM-PRODUCTION-MOCK", status: "queued" };
      },
    },
  };

  await withEnvOverrides(
    {
      TWILIO_WHATSAPP_FROM: "whatsapp:+15005550006",
      TWILIO_SANDBOX_TEST_MODE: undefined,
      TWILIO_SANDBOX_EXPECTED_FROM: undefined,
      TWILIO_SANDBOX_ALLOWED_TO: undefined,
    },
    async () => {
      await sendTwilioWhatsAppText(
        "+15551234567",
        "Mocked production sender",
        client
      );
    }
  );

  assert.equal(payload.from, "whatsapp:+15005550006");
  assert.equal(payload.to, "whatsapp:+15551234567");
});
