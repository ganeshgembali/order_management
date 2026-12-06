const processingStages = new WeakMap();
const MAX_CAUSE_DEPTH = 4;

function annotateError(error, stage) {
  if (error instanceof Error) {
    if (!processingStages.has(error)) processingStages.set(error, stage);
    return error;
  }
  const wrapped = new Error("A non-Error value was thrown.", { cause: error });
  processingStages.set(wrapped, stage);
  return wrapped;
}

async function withProcessingStage(stage, operation) {
  try {
    return await operation();
  } catch (error) {
    throw annotateError(error, stage);
  }
}

function redactString(value, sensitiveValues = []) {
  let result = String(value || "")
    .replace(/mongodb(?:\+srv)?:\/\/[^\s"'<>]+/gi, "[REDACTED_MONGODB_URI]")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [REDACTED]")
    .replace(/\b(?:AC|SK)[0-9a-f]{32}\b/gi, "[REDACTED_TWILIO_CREDENTIAL]")
    .replace(/\b[a-f0-9]{32,}\b/gi, "[REDACTED_SECRET]")
    .replace(
      /\b(api[_-]?key|key|token|password|secret|authorization)\s*[:=]\s*[^\s,;]+/gi,
      "$1=[REDACTED]"
    )
    .replace(/whatsapp:\+?[1-9]\d{7,14}/gi, "[REDACTED_WHATSAPP_NUMBER]")
    .replace(/\+?[1-9]\d{7,14}/g, "[REDACTED_PHONE_OR_NUMBER]");

  for (const sensitiveValue of sensitiveValues) {
    if (typeof sensitiveValue === "string" && sensitiveValue.length >= 4) {
      result = result.split(sensitiveValue).join("[REDACTED_CUSTOMER_DATA]");
    }
  }
  return result.slice(0, 6000);
}

function serializeError(error, sensitiveValues, seen = new Set(), depth = 0) {
  if (depth >= MAX_CAUSE_DEPTH || error == null) return undefined;
  if (typeof error !== "object" && !(error instanceof Error)) {
    return { message: redactString(error, sensitiveValues) };
  }
  if (seen.has(error)) return { message: "[Circular error cause]" };
  seen.add(error);

  const details = {
    name:
      typeof error.name === "string"
        ? redactString(error.name, sensitiveValues)
        : "UnknownError",
    message: redactString(error.message || "Unknown error.", sensitiveValues),
  };
  if (
    typeof error.code === "string" ||
    (typeof error.code === "number" && Number.isFinite(error.code))
  ) {
    details.code =
      typeof error.code === "number"
        ? error.code
        : redactString(error.code, sensitiveValues);
  }
  if (error.cause !== undefined) {
    details.cause = serializeError(
      error.cause,
      sensitiveValues,
      seen,
      depth + 1
    );
  }
  return details;
}

function getErrorLogDetails(
  error,
  { stage = "unknown", messageId, sensitiveValues = [] } = {}
) {
  const preservedError = annotateError(error, stage);
  const details = {
    stage: processingStages.get(preservedError) || stage,
    messageId,
    error: serializeError(preservedError, sensitiveValues),
  };
  if (process.env.NODE_ENV === "development" && preservedError.stack) {
    details.stack = redactString(preservedError.stack, sensitiveValues)
      .split(/\r?\n/)
      .slice(0, 16)
      .join("\n");
  }
  return details;
}

module.exports = {
  annotateError,
  withProcessingStage,
  getErrorLogDetails,
  redactString,
};
