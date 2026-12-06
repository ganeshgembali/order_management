const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  getErrorLogDetails,
  redactString,
  withProcessingStage,
} = require("../utils/errorDiagnostics");

test("processing-stage annotation preserves the original error and cause", async () => {
  const cause = Object.assign(new Error("connection refused"), {
    code: "ECONNREFUSED",
  });
  const original = new Error("AI request failed", { cause });

  await assert.rejects(
    withProcessingStage("intent_extraction", async () => {
      throw original;
    }),
    (error) => error === original
  );
  const details = getErrorLogDetails(original, { stage: "fallback" });

  assert.equal(details.stage, "intent_extraction");
  assert.equal(details.error.message, "AI request failed");
  assert.equal(details.error.cause.message, "connection refused");
  assert.equal(details.error.cause.code, "ECONNREFUSED");
});

test("diagnostic messages redact URIs, tokens, phone numbers, and customer text", () => {
  const customerText = "I need 20 bags of private rice";
  const value =
    "mongodb+srv://db-user:db-password@cluster.example/db?retryWrites=true " +
    "Bearer secret-token phone +15551234567 key=hidden-key " +
    `request=${customerText}`;
  const redacted = redactString(value, [
    customerText,
    "+15551234567",
  ]);

  assert.doesNotMatch(
    redacted,
    /db-user|db-password|cluster\.example|secret-token|15551234567|hidden-key|private rice/
  );
  assert.match(redacted, /\[REDACTED_MONGODB_URI\]/);
  assert.match(redacted, /\[REDACTED_CUSTOMER_DATA\]/);
});

test("diagnostic details include message SID, code, cause, and development stack only", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const cause = Object.assign(new Error("Twilio request rejected"), {
    code: 63016,
  });
  const error = new Error("Sandbox outbound failed", { cause });
  try {
    process.env.NODE_ENV = "development";
    const development = getErrorLogDetails(error, {
      stage: "twilio_outbound",
      messageId: "SM12345678901234567890123456789012",
      sensitiveValues: ["customer private text"],
    });
    assert.equal(development.stage, "twilio_outbound");
    assert.equal(
      development.messageId,
      "SM12345678901234567890123456789012"
    );
    assert.equal(development.error.name, "Error");
    assert.equal(development.error.cause.code, 63016);
    assert.match(development.stack, /Sandbox outbound failed/);

    process.env.NODE_ENV = "production";
    const production = getErrorLogDetails(error, {
      stage: "twilio_outbound",
    });
    assert.equal(production.stack, undefined);
  } finally {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  }
});
