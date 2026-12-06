const path = require("node:path");
const mongoose = require("mongoose");
const { parseMongoTestUri } = require("../config/testMongoConfig");
const { reindexAllProducts } = require("../services/productService");

function getReindexTarget(env = process.env) {
  if (env.REINDEX_TEST_MODE !== "1") {
    throw new Error(
      "Refusing to reindex without REINDEX_TEST_MODE=1."
    );
  }
  if (
    !env.TEST_MONGO_EXPECTED_DATABASE ||
    !env.REINDEX_TEST_EXPECTED_DATABASE ||
    env.TEST_MONGO_EXPECTED_DATABASE === env.REINDEX_TEST_EXPECTED_DATABASE
  ) {
    throw new Error(
      "Reindex and workflow tests require separate explicitly named databases."
    );
  }
  return parseMongoTestUri(env.REINDEX_TEST_MONGO_URI, {
    uriVariableName: "REINDEX_TEST_MONGO_URI",
    expectedDatabaseName: env.REINDEX_TEST_EXPECTED_DATABASE,
    expectedDatabaseVariableName: "REINDEX_TEST_EXPECTED_DATABASE",
    allowedHostname: env.REINDEX_TEST_ALLOWED_HOSTNAME,
    allowedHostnameVariableName: "REINDEX_TEST_ALLOWED_HOSTNAME",
  });
}

async function main(dependencies = {}) {
  const env = dependencies.env || process.env;
  const target = getReindexTarget(env);
  const log = dependencies.log || console.log;
  const connect =
    dependencies.connect || ((uri) => mongoose.connect(uri));
  const disconnect =
    dependencies.disconnect || (() => mongoose.disconnect());
  const reindex = dependencies.reindex || reindexAllProducts;

  log(`Reindex target database: ${target.databaseName}`);
  let connected = false;
  try {
    await connect(target.parsed.toString());
    connected = true;
    const results = await reindex();
    const failed = results.filter((result) => result.status === "FAILED");
    const updated = results.filter((result) => result.skipped === false).length;
    const skipped = results.filter((result) => result.skipped === true).length;
    log(
      `Product reindex complete: ${updated} generated, ${skipped} unchanged, ${failed.length} failed.`
    );
    if (failed.length) process.exitCode = 1;
  } finally {
    if (connected) await disconnect();
  }
}

if (require.main === module) {
  require("dotenv").config({
    path: path.resolve(__dirname, "..", ".env"),
  });
  main().catch((error) => {
    console.error(
      `Product reindex failed (${error instanceof Error ? error.name : "UnknownError"}).`
    );
    process.exitCode = 1;
  });
}

module.exports = { getReindexTarget, main };
