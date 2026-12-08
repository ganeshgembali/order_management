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
    context: [],
  });
  assert.equal(result.items[0].quantity, 10);
  assert.equal(result.items[0].brand, "Maggi");
});

test("extractOrder sends bounded conversation context", async () => {
  let request;
  global.fetch = async (_url, options) => {
    request = JSON.parse(options.body);
    return new Response(
      JSON.stringify({
        intent: "PLACE_ORDER",
        language: "English",
        items: [],
        needsClarification: true,
        orderNumber: null,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };
  await aiServiceClient.extractOrder("two more", [
    { role: "customer", content: "I want rice" },
  ]);
  assert.deepEqual(request.context, [
    { role: "customer", content: "I want rice" },
  ]);
});

test("product reranking rejects IDs outside the retrieved candidates", async () => {
  global.fetch = async () =>
    new Response(
      JSON.stringify({
        selectedProductId: "invented-id",
        confidence: 0.99,
        ambiguous: false,
        reason: "match",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  await assert.rejects(
    aiServiceClient.rerankProducts({
      request: "rice",
      intent: "CHECK_STOCK",
      candidates: [{ productId: "catalogue-id", name: "Rice", unit: "bag" }],
    }),
    /invalid product ranking/
  );
});

test("grounded response client validates generated reply shape", async () => {
  global.fetch = async () =>
    new Response(JSON.stringify({ reply: "There are 4 bags." }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  const reply = await aiServiceClient.generateGroundedResponse({
    intent: "CHECK_STOCK",
    language: "English",
    question: "How many?",
    facts: { stock: 4, unit: "bag" },
  });
  assert.equal(reply, "There are 4 bags.");
});

test("AI service request timeout also covers response-body reads", async () => {
  process.env.AI_SERVICE_TIMEOUT_MS = "5";
  global.fetch = async (_url, options) => ({
    ok: true,
    json: () =>
      new Promise((_resolve, reject) => {
        options.signal.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      }),
  });

  try {
    await assert.rejects(
      aiServiceClient.extractOrder("I need rice"),
      /AI service request timed out/
    );
  } finally {
    process.env.AI_SERVICE_TIMEOUT_MS = "1000";
  }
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
  const cause = Object.assign(new Error("private socket details"), {
    code: "ECONNREFUSED",
  });
  global.fetch = async () => {
    throw cause;
  };

  await assert.rejects(
    aiServiceClient.extractOrder("I need Maggi"),
    (error) =>
      error.message === "Unable to connect to the AI service." &&
      error.cause === cause &&
      error.cause.code === "ECONNREFUSED" &&
      !error.message.includes("private")
  );
});

test("every AI service request carries the service key; health checks do not need it", async () => {
  const previous = process.env.AI_SERVICE_API_KEY;
  process.env.AI_SERVICE_API_KEY = "node-test-service-key-0123456789abcdef";
  const seen = [];
  global.fetch = async (url, options = {}) => {
    seen.push({ url: String(url), key: new Headers(options.headers || {}).get("x-service-key") });
    if (String(url).endsWith("/config")) return new Response(JSON.stringify({ models: {} }), { status: 200 });
    return new Response(JSON.stringify({ embedding: Array(1024).fill(0), dimensions: 1024 }), { status: 200 });
  };
  try {
    await aiServiceClient.embed("rice");
    await aiServiceClient.getAiConfig();
    assert.equal(seen.length, 2);
    for (const entry of seen) assert.equal(entry.key, "node-test-service-key-0123456789abcdef", entry.url);
  } finally {
    if (previous === undefined) delete process.env.AI_SERVICE_API_KEY;
    else process.env.AI_SERVICE_API_KEY = previous;
  }
});

test("a 401 from the AI service is reported as a non-retryable error without the key", async () => {
  const previous = process.env.AI_SERVICE_API_KEY;
  process.env.AI_SERVICE_API_KEY = "node-test-service-key-0123456789abcdef";
  global.fetch = async () =>
    new Response(JSON.stringify({ detail: { code: "UNAUTHORIZED", retryable: false, message: "A valid service key is required." } }), { status: 401 });
  try {
    await assert.rejects(aiServiceClient.embed("rice"), (error) => {
      assert.equal(error.status, 401);
      assert.equal(error.code, "UNAUTHORIZED");
      assert.equal(error.retryable, false);
      assert.doesNotMatch(error.message, /node-test-service-key/);
      return true;
    });
  } finally {
    if (previous === undefined) delete process.env.AI_SERVICE_API_KEY;
    else process.env.AI_SERVICE_API_KEY = previous;
  }
});
