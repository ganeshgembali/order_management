const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");

const whatsappService = require("../services/whatsappService");

const originalFetch = global.fetch;
const originalEnvironment = {};
const testEnvironment = {
  WHATSAPP_ACCESS_TOKEN: "unit-test-token",
  WHATSAPP_PHONE_NUMBER_ID: "123456789",
  WHATSAPP_API_VERSION: "v99.0",
};

before(() => {
  for (const [key, value] of Object.entries(testEnvironment)) {
    originalEnvironment[key] = process.env[key];
    process.env[key] = value;
  }
});

after(() => {
  global.fetch = originalFetch;
  for (const key of Object.keys(testEnvironment)) {
    if (originalEnvironment[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = originalEnvironment[key];
    }
  }
});

test("sends text using the configured Graph API endpoint and bearer token", async () => {
  let request;
  global.fetch = async (url, options) => {
    request = { url, options };
    return new Response(JSON.stringify({ messages: [{ id: "wamid.test" }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  await whatsappService.sendWhatsAppText("+15551234567", "Test message");

  assert.equal(
    request.url,
    "https://graph.facebook.com/v99.0/123456789/messages"
  );
  assert.equal(
    request.options.headers.Authorization,
    "Bearer unit-test-token"
  );
  assert.deepEqual(JSON.parse(request.options.body), {
    messaging_product: "whatsapp",
    to: "15551234567",
    type: "text",
    text: { body: "Test message" },
  });
});

test("sends template messages with language and components", async () => {
  let requestBody;
  global.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return new Response("{}", { status: 200 });
  };

  await whatsappService.sendWhatsAppTemplate(
    "15551234567",
    "order_update",
    "en",
    [{ type: "body", parameters: [{ type: "text", text: "123" }] }]
  );

  assert.equal(requestBody.type, "template");
  assert.equal(requestBody.template.name, "order_update");
  assert.equal(requestBody.template.language.code, "en");
  assert.equal(requestBody.template.components.length, 1);
});

test("gets media metadata from the media ID endpoint and downloads bounded content", async () => {
  const requests = [];
  global.fetch = async (url, options) => {
    requests.push({ url, options });
    if (requests.length === 1) {
      return new Response(
        JSON.stringify({
          url: "https://lookaside.fbsbx.com/attachment/test",
          mime_type: "image/jpeg",
          sha256: "abc",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(Buffer.from("image-data"), {
      status: 200,
      headers: { "Content-Type": "image/jpeg" },
    });
  };

  const result = await whatsappService.downloadWhatsAppMedia("media-id", 100);

  assert.equal(requests[0].url, "https://graph.facebook.com/v99.0/media-id");
  assert.equal(requests[1].options.redirect, "manual");
  assert.equal(result.buffer.toString(), "image-data");
  assert.equal(result.mimeType, "image/jpeg");
  assert.equal(result.sha256, "abc");
});

test("does not include response details or access token in API errors", async () => {
  global.fetch = async () =>
    new Response(
      JSON.stringify({
        error: {
          code: 190,
          message: "Invalid token unit-test-token",
        },
      }),
      { status: 401, headers: { "Content-Type": "application/json" } }
    );

  await assert.rejects(
    whatsappService.sendWhatsAppText("15551234567", "Test"),
    (error) => {
      assert.match(error.message, /HTTP 401/);
      assert.doesNotMatch(error.message, /unit-test-token/);
      return true;
    }
  );
});
