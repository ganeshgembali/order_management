const TEST_DATABASE_TOKEN = /(^|[-_])test(ing)?($|[-_])/i;
const PRODUCTION_TOKEN = /(^|[-_.])(prod(?:uction)?|live|primary)(?=$|[-_.])/i;
const HOSTNAME_PATTERN = /^[a-z0-9.-]+$/i;

function parseMongoTestUri(
  uri,
  {
    uriVariableName = "TEST_MONGO_URI",
    expectedDatabaseName,
    expectedDatabaseVariableName = "TEST_MONGO_EXPECTED_DATABASE",
    allowedHostname,
    allowedHostnameVariableName = "TEST_MONGO_ALLOWED_HOSTNAME",
  } = {}
) {
  if (typeof uri !== "string" || !uri.trim()) {
    throw new Error(`${uriVariableName} is required for MongoDB test operations.`);
  }
  if (
    typeof expectedDatabaseName !== "string" ||
    !expectedDatabaseName.trim()
  ) {
    throw new Error(
      `${expectedDatabaseVariableName} is required for MongoDB test operations.`
    );
  }
  if (
    typeof allowedHostname !== "string" ||
    !allowedHostname.trim() ||
    !HOSTNAME_PATTERN.test(allowedHostname)
  ) {
    throw new Error(
      `${allowedHostnameVariableName} must contain one exact MongoDB hostname.`
    );
  }

  let parsed;
  try {
    parsed = new URL(uri);
  } catch (_error) {
    throw new Error(`${uriVariableName} is not a valid MongoDB URI.`);
  }

  if (
    !["mongodb:", "mongodb+srv:"].includes(parsed.protocol) ||
    !parsed.hostname
  ) {
    throw new Error(`${uriVariableName} must be a valid MongoDB URI.`);
  }

  let databaseName;
  try {
    databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
  } catch (_error) {
    throw new Error(`${uriVariableName} has an invalid database name.`);
  }
  if (!databaseName || databaseName.includes("/")) {
    throw new Error(`${uriVariableName} must specify an explicit database name.`);
  }
  if (
    !TEST_DATABASE_TOKEN.test(expectedDatabaseName) ||
    PRODUCTION_TOKEN.test(expectedDatabaseName)
  ) {
    throw new Error(
      `${expectedDatabaseVariableName} must identify a non-production test database.`
    );
  }
  if (
    databaseName !== expectedDatabaseName ||
    !TEST_DATABASE_TOKEN.test(databaseName) ||
    PRODUCTION_TOKEN.test(databaseName)
  ) {
    throw new Error(
      `${uriVariableName} database does not match ${expectedDatabaseVariableName}.`
    );
  }

  const expectedHost = allowedHostname.toLowerCase();
  if (
    parsed.hostname.toLowerCase() !== expectedHost ||
    PRODUCTION_TOKEN.test(parsed.hostname)
  ) {
    throw new Error(
      `${uriVariableName} hostname does not match ${allowedHostnameVariableName}.`
    );
  }

  return { parsed, databaseName, hostname: parsed.hostname };
}

function assertOwnedTestDatabase(actualName, expectedName) {
  if (
    !actualName ||
    actualName !== expectedName ||
    !TEST_DATABASE_TOKEN.test(actualName) ||
    PRODUCTION_TOKEN.test(actualName)
  ) {
    throw new Error("Refusing to modify a database outside the configured test target.");
  }
}

module.exports = {
  parseMongoTestUri,
  assertOwnedTestDatabase,
};
