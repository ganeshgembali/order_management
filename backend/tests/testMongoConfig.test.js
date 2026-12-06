const assert = require("node:assert/strict");
const { test } = require("node:test");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const {
  parseMongoTestUri,
  assertOwnedTestDatabase,
} = require("../config/testMongoConfig");
const { getReindexTarget, main } = require("../scripts/reindexProducts");

const workflowTarget = {
  expectedDatabaseName: "orders_workflow_test",
  allowedHostname: "workflow.mongo.test",
};
const reindexTarget = {
  REINDEX_TEST_EXPECTED_DATABASE: "orders_reindex_test",
  REINDEX_TEST_ALLOWED_HOSTNAME: "reindex.mongo.test",
  TEST_MONGO_EXPECTED_DATABASE: "orders_workflow_test",
};

test("MongoDB test operations require a URI and explicit expected target", () => {
  assert.throws(
    () => parseMongoTestUri(undefined, workflowTarget),
    /TEST_MONGO_URI is required/
  );
  assert.throws(
    () =>
      parseMongoTestUri("mongodb://workflow.mongo.test/orders_workflow_test", {
        allowedHostname: workflowTarget.allowedHostname,
      }),
    /TEST_MONGO_EXPECTED_DATABASE is required/
  );
  assert.throws(
    () =>
      parseMongoTestUri("mongodb://workflow.mongo.test/orders_workflow_test", {
        expectedDatabaseName: workflowTarget.expectedDatabaseName,
      }),
    /TEST_MONGO_ALLOWED_HOSTNAME/
  );
});

test("MongoDB test URI must exactly match the expected database name", () => {
  assert.throws(
    () =>
      parseMongoTestUri(
        "mongodb://workflow.mongo.test/orders_other_test",
        workflowTarget
      ),
    /database does not match TEST_MONGO_EXPECTED_DATABASE/
  );
  assert.throws(
    () =>
      parseMongoTestUri(
        "mongodb://workflow.mongo.test/orders_workflow_test",
        { ...workflowTarget, expectedDatabaseName: "orders_prod_test" }
      ),
    /non-production test database/
  );
});

test("MongoDB test URI must exactly match the allowed hostname", () => {
  assert.throws(
    () =>
      parseMongoTestUri(
        "mongodb://other.mongo.test/orders_workflow_test",
        workflowTarget
      ),
    /hostname does not match TEST_MONGO_ALLOWED_HOSTNAME/
  );
});

test("MongoDB test URI rejects unsafe protocols, production targets, and invalid URIs", () => {
  const unsafeTargets = [
    ["mongodb://workflow.mongo.test/orders_prod", "orders_prod"],
    ["mongodb://prod.mongo.test/orders_workflow_test", "orders_workflow_test"],
    ["https://workflow.mongo.test/orders_workflow_test", "orders_workflow_test"],
    ["not-a-mongodb-uri", "orders_workflow_test"],
  ];
  for (const [uri, expectedDatabaseName] of unsafeTargets) {
    assert.throws(() =>
      parseMongoTestUri(uri, {
        ...workflowTarget,
        expectedDatabaseName,
      })
    );
  }
});

test("MongoDB validation errors never include URI credentials", () => {
  assert.throws(
    () =>
      parseMongoTestUri(
        "mongodb://unit-user:unit-password@other.mongo.test/orders_workflow_test",
        workflowTarget
      ),
    (error) => {
      assert.match(error.message, /hostname does not match/);
      assert.doesNotMatch(error.message, /unit-user|unit-password|mongodb:\/\//);
      return true;
    }
  );
});

test("database ownership checks require the exact configured fixed test database", () => {
  assertOwnedTestDatabase(
    "orders_workflow_test",
    "orders_workflow_test"
  );
  assert.throws(
    () => assertOwnedTestDatabase("orders_prod", "orders_workflow_test"),
    /outside the configured test target/
  );
  assert.throws(
    () =>
      assertOwnedTestDatabase(
        "orders_workflow_test_other",
        "orders_workflow_test"
      ),
    /outside the configured test target/
  );
});

test("integration test module aborts without explicit safe target configuration", () => {
  const testFile = path.join(
    __dirname,
    "customerOrderResumption.integration.test.js"
  );
  const child = spawnSync(
    process.execPath,
    [
      "-e",
      "process.env.RUN_ORDER_WORKFLOW_INTEGRATION='1';" +
        "process.env.TEST_MONGO_URI='';" +
        "process.env.TEST_MONGO_EXPECTED_DATABASE='orders_workflow_test';" +
        "process.env.TEST_MONGO_ALLOWED_HOSTNAME='workflow.mongo.test';" +
        "process.env.MONGO_URI='mongodb://prod.mongo.test/orders_prod';" +
        `require(${JSON.stringify(testFile)});`,
    ],
    { cwd: path.resolve(__dirname, ".."), encoding: "utf8" }
  );
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /TEST_MONGO_URI is required/);
  assert.doesNotMatch(child.stderr, /orders_prod|mongodb:\/\//);
});

test("integration test module rejects hostname mismatch before connecting", () => {
  const testFile = path.join(
    __dirname,
    "customerOrderResumption.integration.test.js"
  );
  const child = spawnSync(
    process.execPath,
    [
      "-e",
      "process.env.RUN_ORDER_WORKFLOW_INTEGRATION='1';" +
        "process.env.TEST_MONGO_URI='mongodb://unit-user:unit-password@other.mongo.test/orders_workflow_test';" +
        "process.env.TEST_MONGO_EXPECTED_DATABASE='orders_workflow_test';" +
        "process.env.TEST_MONGO_ALLOWED_HOSTNAME='workflow.mongo.test';" +
        `require(${JSON.stringify(testFile)});`,
    ],
    { cwd: path.resolve(__dirname, ".."), encoding: "utf8" }
  );
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /hostname does not match/);
  assert.doesNotMatch(
    child.stderr,
    /unit-user|unit-password|other\.mongo\.test|mongodb:\/\//
  );
});

test("integration test module rejects database mismatch before connecting", () => {
  const testFile = path.join(
    __dirname,
    "customerOrderResumption.integration.test.js"
  );
  const child = spawnSync(
    process.execPath,
    [
      "-e",
      "process.env.RUN_ORDER_WORKFLOW_INTEGRATION='1';" +
        "process.env.TEST_MONGO_URI='mongodb://workflow.mongo.test/orders_other_test';" +
        "process.env.TEST_MONGO_EXPECTED_DATABASE='orders_workflow_test';" +
        "process.env.TEST_MONGO_ALLOWED_HOSTNAME='workflow.mongo.test';" +
        `require(${JSON.stringify(testFile)});`,
    ],
    { cwd: path.resolve(__dirname, ".."), encoding: "utf8" }
  );
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /database does not match/);
});

test("reindex command requires explicit test mode before connecting", async () => {
  let connectCalls = 0;
  await assert.rejects(
    main({
      env: {
        ...reindexTarget,
        REINDEX_TEST_MODE: "0",
      },
      connect: async () => {
        connectCalls += 1;
      },
      reindex: async () => [],
      log: () => {},
    }),
    /REINDEX_TEST_MODE=1/
  );
  assert.equal(connectCalls, 0);
});

test("reindex command refuses missing, unsafe, or mismatched targets before connecting", async () => {
  const unsafeUris = [
    undefined,
    "mongodb://reindex.mongo.test/orders_other_test",
    "mongodb://other.mongo.test/orders_reindex_test",
    "mongodb://reindex.mongo.test/orders_prod_test",
  ];
  for (const uri of unsafeUris) {
    let connectCalls = 0;
    await assert.rejects(
      main({
        env: {
          ...reindexTarget,
          REINDEX_TEST_MODE: "1",
          REINDEX_TEST_MONGO_URI: uri,
        },
        connect: async () => {
          connectCalls += 1;
        },
        reindex: async () => [],
        log: () => {},
      })
    );
    assert.equal(connectCalls, 0);
  }
});

test("reindexing refuses to share the workflow test database", () => {
  assert.throws(
    () =>
      getReindexTarget({
        ...reindexTarget,
        REINDEX_TEST_MODE: "1",
        REINDEX_TEST_MONGO_URI:
          "mongodb://reindex.mongo.test/orders_reindex_test",
        TEST_MONGO_EXPECTED_DATABASE: "orders_reindex_test",
      }),
    /separate explicitly named databases/
  );
});

test("reindex command targets only the validated database and does not log credentials", async () => {
  const output = [];
  let connectedUri;
  const previousExitCode = process.exitCode;
  try {
    await main({
      env: {
        ...reindexTarget,
        REINDEX_TEST_MODE: "1",
        REINDEX_TEST_MONGO_URI:
          "mongodb://unit-user:unit-password@reindex.mongo.test/orders_reindex_test?authSource=admin",
      },
      connect: async (uri) => {
        connectedUri = uri;
      },
      disconnect: async () => {},
      reindex: async () => [
        { skipped: false },
        { skipped: true },
        { status: "FAILED" },
      ],
      log: (message) => output.push(message),
    });
  } finally {
    process.exitCode = previousExitCode;
  }
  assert.equal(new URL(connectedUri).pathname, "/orders_reindex_test");
  assert.match(output[0], /^Reindex target database: orders_reindex_test$/);
  assert.match(output[1], /1 generated, 1 unchanged, 1 failed/);
  assert.doesNotMatch(output.join("\n"), /unit-user|unit-password|mongodb:\/\//);
});
