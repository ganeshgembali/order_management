const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const Product = require("../models/Product");
const {
  prepareProducts,
  importSampleCatalogue,
} = require("../scripts/importSampleCatalogue");

const cataloguePath = path.join(
  __dirname,
  "..",
  "data",
  "wholesale_sample_products.json"
);
const sourceProducts = JSON.parse(fs.readFileSync(cataloguePath, "utf8"));

test("sample catalogue validates and maps to the product model", () => {
  const products = prepareProducts(sourceProducts);

  assert.equal(products.length, 70);
  assert.equal(products[0].productCode, "RICE-BAS-25");
  assert.equal(products[0].sku, "RICE-BAS-25");
  assert.equal(products[0].unitPrice, 1450);
  assert.equal(products[0].stockQuantity, 40);
  assert.equal(new Set(products.map((product) => product.productCode)).size, 70);
});

test("sample catalogue import uses insert-only upserts", async () => {
  const originalBulkWrite = Product.bulkWrite;
  let operations;
  let reindexed = false;
  Product.bulkWrite = async (updates) => {
    operations = updates;
    return { upsertedCount: 70 };
  };

  try {
    const insertedCount = await importSampleCatalogue({
      reindexAll: async () => {
        reindexed = true;
        return [];
      },
    });
    assert.equal(insertedCount, 70);
    assert.equal(reindexed, true);
    assert.equal(operations.length, 70);
    assert.equal(
      operations[0].updateOne.update.$setOnInsert.productCode,
      "RICE-BAS-25"
    );
    assert.equal(operations[0].updateOne.update.$set, undefined);
  } finally {
    Product.bulkWrite = originalBulkWrite;
  }
});

test("sample catalogue import reports embedding failures for retry", async () => {
  const originalBulkWrite = Product.bulkWrite;
  Product.bulkWrite = async () => ({ upsertedCount: 1 });
  try {
    await assert.rejects(
      importSampleCatalogue({
        reindexAll: async () => [
          { productId: "catalogue-product", status: "FAILED" },
        ],
      }),
      /Run the product reindex command/
    );
  } finally {
    Product.bulkWrite = originalBulkWrite;
  }
});

test("sample catalogue rejects duplicate product codes", () => {
  assert.throws(
    () => prepareProducts([sourceProducts[0], sourceProducts[0]]),
    /Duplicate product code/
  );
});
