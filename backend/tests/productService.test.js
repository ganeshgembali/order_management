const assert = require("node:assert/strict");
const { test } = require("node:test");
const { reindexProduct } = require("../services/productService");

function createProduct(overrides = {}) {
  return {
    _id: "catalogue-product",
    name: "Rice",
    productCode: "RICE-1",
    brand: "Brand",
    category: "Staples",
    description: "Long grain rice",
    variant: "",
    aliases: ["rice bag"],
    multilingualAliases: [],
    packSize: 25,
    unit: "bag",
    embeddingStatus: "PENDING",
    embeddingAttempts: 0,
    embedding: null,
    async save() {},
    ...overrides,
  };
}

function createProductModel(product) {
  return {
    findById: () => ({
      select: async () => product,
    }),
  };
}

test("reindexProduct generates one 1024-dimension embedding and skips unchanged data", async () => {
  const product = createProduct();
  let embedCalls = 0;
  const embed = async (text) => {
    embedCalls += 1;
    assert.match(text, /rice bag/);
    return { dimensions: 1024, embedding: Array(1024).fill(0.25) };
  };
  const dependencies = {
    Product: createProductModel(product),
    embed,
  };

  const first = await reindexProduct(product._id, dependencies);
  const second = await reindexProduct(product._id, dependencies);

  assert.equal(first.skipped, false);
  assert.equal(second.skipped, true);
  assert.equal(product.embeddingStatus, "READY");
  assert.equal(product.embedding.length, 1024);
  assert.equal(embedCalls, 1);
});

test("reindexProduct retries failures and records a safe failure state", async () => {
  const product = createProduct();
  let embedCalls = 0;
  const cause = new Error("private provider response");

  await assert.rejects(
    reindexProduct(product._id, {
      Product: createProductModel(product),
      embed: async () => {
        embedCalls += 1;
        throw cause;
      },
    }),
    (error) =>
      error.message === "Embedding generation failed after retries." &&
      error.cause === cause
  );

  assert.equal(embedCalls, 3);
  assert.equal(product.embeddingStatus, "FAILED");
  assert.equal(
    product.embeddingError,
    "Embedding generation failed after retries."
  );
  assert.equal(product.embeddingAttempts, 3);
});
