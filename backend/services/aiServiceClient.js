const DEFAULT_AI_SERVICE_URL = "http://127.0.0.1:8000";
const DEFAULT_TIMEOUT_MS = 30000;

function getConfig() {
  const baseUrl = (process.env.AI_SERVICE_URL || DEFAULT_AI_SERVICE_URL).replace(
    /\/+$/,
    ""
  );
  const parsedTimeout = Number(process.env.AI_SERVICE_TIMEOUT_MS);
  const timeoutMs =
    Number.isSafeInteger(parsedTimeout) && parsedTimeout > 0
      ? parsedTimeout
      : DEFAULT_TIMEOUT_MS;

  let url;
  try {
    url = new URL(baseUrl);
  } catch (_error) {
    throw new Error("AI_SERVICE_URL is not a valid URL.");
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("AI_SERVICE_URL must use HTTP or HTTPS.");
  }

  return { baseUrl: url.toString().replace(/\/+$/, ""), timeoutMs };
}

async function postJson(path, body) {
  const { baseUrl, timeoutMs } = getConfig();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    if (error && error.name === "AbortError") {
      throw new Error("AI service request timed out.");
    }
    throw new Error("Unable to connect to the AI service.");
  } finally {
    clearTimeout(timeout);
  }

  let payload;
  try {
    payload = await response.json();
  } catch (_error) {
    throw new Error("AI service returned invalid JSON.");
  }

  if (!response.ok) {
    throw new Error(`AI service returned HTTP ${response.status}.`);
  }
  return payload;
}

async function healthCheck() {
  const { baseUrl, timeoutMs } = getConfig();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${baseUrl}/health`, {
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`AI service health check returned HTTP ${response.status}.`);
    }
    const payload = await response.json();
    if (!payload || payload.status !== "ok") {
      throw new Error("AI service health response is invalid.");
    }
    return payload;
  } catch (error) {
    if (error && error.name === "AbortError") {
      throw new Error("AI service health check timed out.");
    }
    if (error instanceof Error && error.message.startsWith("AI service")) {
      throw error;
    }
    throw new Error("Unable to connect to the AI service.");
  } finally {
    clearTimeout(timeout);
  }
}

async function extractOrder(text) {
  if (typeof text !== "string" || !text.trim()) {
    throw new Error("Customer message text is required.");
  }

  const payload = await postJson("/extract-order", { text: text.trim() });
  if (
    !payload ||
    typeof payload.intent !== "string" ||
    typeof payload.language !== "string" ||
    !Array.isArray(payload.items) ||
    typeof payload.needsClarification !== "boolean"
  ) {
    throw new Error("AI service returned an invalid order extraction.");
  }

  for (const item of payload.items) {
    if (
      !item ||
      typeof item.requestedName !== "string" ||
      !(
        item.quantity === null ||
        (typeof item.quantity === "number" && item.quantity > 0)
      ) ||
      !(item.brand === undefined || item.brand === null || typeof item.brand === "string") ||
      !(item.unit === undefined || item.unit === null || typeof item.unit === "string") ||
      !(
        item.packSize === undefined ||
        item.packSize === null ||
        typeof item.packSize === "string" ||
        (typeof item.packSize === "number" && Number.isFinite(item.packSize))
      )
    ) {
      throw new Error("AI service returned an invalid order item.");
    }
  }
  return payload;
}

async function generate(prompt, maxCompletionTokens = 256) {
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("Prompt is required.");
  }
  const payload = await postJson("/generate", {
    prompt: prompt.trim(),
    max_completion_tokens: maxCompletionTokens,
  });
  if (!payload || typeof payload.text !== "string") {
    throw new Error("AI service returned an invalid generation response.");
  }
  return payload;
}

async function embed(text) {
  if (typeof text !== "string" || !text.trim()) {
    throw new Error("Text to embed is required.");
  }
  const payload = await postJson("/embed", { text: text.trim() });
  if (
    !payload ||
    !Array.isArray(payload.embedding) ||
    payload.dimensions !== 1024 ||
    payload.embedding.length !== 1024 ||
    payload.embedding.some((value) => typeof value !== "number" || !Number.isFinite(value))
  ) {
    throw new Error("AI service returned an invalid embedding.");
  }
  return payload;
}

module.exports = {
  healthCheck,
  extractOrder,
  generate,
  embed,
};
