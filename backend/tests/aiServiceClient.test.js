const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");

const aiServiceClient = require("../services/aiServiceClient");

const originalFetch = global.fetch;
const originalUrl = process.env.AI_SERVICE_URL;
const originalTimeout = process.env.AI_SERVICE_TIMEOUT_MS;

before(() => {
  process.env.AI_SERVICE_URL = "http://127.0.0.1:8000";
  process.env.AI_SERVICE_TIMEOUT_MS = "1000";
});

after(() => {
  global.fetch = originalFetch;
  if (originalUrl === undefined) delete process.env.AI_SERVICE_URL;
  else process.env.AI_SERVICE_URL = originalUrl;
  if (originalTimeout === undefined) delete process.env.AI_SERVICE_TIMEOUT_MS;
  else process.env.AI_SERVICE_TIMEOUT_MS = originalTimeout;
});

test("extractOrder sends text and validates the structured response", async () => {
  let request;
  global.fetch = async (url, options) => {
    request = { url, options };
    return new Response(
      JSON.stringify({
        intent: "PLACE_ORDER",
        language: "English",
        items: [
          {
            requestedName: "Maggi",
            brand: "Maggi",
            quantity: 10,
            unit: "box",
            packSize: null,
          },
        ],
        needsClarification: false,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  const result = await aiServiceClient.extractOrder("I need 10 Maggi boxes");

  assert.equal(request.url, "http://127.0.0.1:8000/extract-order");
  assert.deepEqual(JSON.parse(request.options.body), {
    text: "I need 10 Maggi boxes",
  });
  assert.equal(result.items[0].quantity, 10);
  assert.equal(result.items[0].brand, "Maggi");
});

test("extractOrder rejects a malformed response", async () => {
  global.fetch = async () =>
    new Response(JSON.stringify({ intent: "PLACE_ORDER" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  await assert.rejects(
    aiServiceClient.extractOrder("I need Maggi"),
    /invalid order extraction/
  );
});

test("AI client reports connection failures without response internals", async () => {
  global.fetch = async () => {
    throw new Error("private socket details");
  };

  await assert.rejects(
    aiServiceClient.extractOrder("I need Maggi"),
    (error) =>
      error.message === "Unable to connect to the AI service." &&
      !error.message.includes("private")
  );
});
