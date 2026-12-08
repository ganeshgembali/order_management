// Test helper: configures a throwaway admin account and returns a signed
// session token for calling the protected admin API. The session record is
// written to whichever auth store is active (MongoDB in the workflow suites,
// memory in unit tests).
const crypto = require("node:crypto");
const { authConfig, createSessionToken } = require("../../services/authService");

const TEST_EMAIL = "owner@example.test";
const TEST_PASSWORD = "correct horse battery staple";
const TEST_SECRET = "test-session-secret-that-is-long-enough-123456";

function testPasswordHash(password = TEST_PASSWORD) {
  const salt = Buffer.from("fixed-test-salt!");
  const key = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return ["scrypt", 16384, 8, 1, salt.toString("base64url"), key.toString("base64url")].join("$");
}

const KEYS = ["ADMIN_EMAIL", "ADMIN_PASSWORD_HASH", "ADMIN_SESSION_SECRET", "ADMIN_API_TOKEN", "ALLOW_LEGACY_ADMIN_TOKEN", "AUTH_FAILURE_DELAY_MS"];

// Sets the admin env vars and resolves to { token, email, password, restore }.
async function useAdminSession(overrides = {}) {
  const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  const values = {
    ADMIN_EMAIL: TEST_EMAIL,
    ADMIN_PASSWORD_HASH: testPasswordHash(),
    ADMIN_SESSION_SECRET: TEST_SECRET,
    ADMIN_API_TOKEN: undefined,
    ALLOW_LEGACY_ADMIN_TOKEN: undefined,
    AUTH_FAILURE_DELAY_MS: "0",
    ...overrides,
  };
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined || value === null) delete process.env[key];
    else process.env[key] = value;
  }
  const config = authConfig();
  const token = config.configured ? (await createSessionToken(config)).token : null;
  return {
    token,
    email: TEST_EMAIL,
    password: TEST_PASSWORD,
    restore() {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

module.exports = { useAdminSession, testPasswordHash, TEST_EMAIL, TEST_PASSWORD, TEST_SECRET };
