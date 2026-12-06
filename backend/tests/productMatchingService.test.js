const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const Conversation = require("../models/Conversation");

const {
  cosineSimilarity,
  unitsMatch,
  exactNameScore,
  matchesProductConstraints,
  matchExtractedItem,
} = require("../services/productMatchingService");

test("exact product matching recognizes names and aliases", () => {
  const product = {
    name: "Maggi 12-pack box",
    productCode: "SKU101",
    aliases: ["Maggi box", "Maggi 12 wala"],
  };

  assert.equal(exactNameScore("Maggi 12-pack box", product), 1);
  assert.equal(exactNameScore("Maggi box", product), 1);
  assert.equal(exactNameScore("Rice", product), 0);
});

test("unit compatibility rejects incompatible units", () => {
  assert.equal(unitsMatch("box", "box"), true);
  assert.equal(unitsMatch("boxes", "box"), true);
  assert.equal(unitsMatch("tin", "box"), false);
  assert.equal(unitsMatch(null, "box"), true);
});

test("product matching enforces requested brand and pack size", () => {
  const product = {
    name: "Maggi Noodles 12-Pack Box",
    brand: "Maggi",
    packSize: 12,
    unit: "box",
  };

  assert.equal(
    matchesProductConstraints(
      { brand: "Maggi", packSize: "12-pack", unit: "boxes" },
      product
    ),
    true
  );
  assert.equal(
    matchesProductConstraints({ brand: "Other", unit: "box" }, product),
    false
  );
  assert.equal(
    matchesProductConstraints({ packSize: 24, unit: "box" }, product),
    false
  );
  assert.equal(
    matchesProductConstraints({ unit: "tin" }, product),
    false
  );
});

test("conversation drafts accept extracted pack sizes and keep them matchable", () => {
  const conversation = new Conversation({
    customerId: new mongoose.Types.ObjectId(),
    draftItems: [
      {
        requestedName: "Maggi noodles",
        packSize: "12-pack",
      },
    ],
    pendingClarification: {
      kind: "PRODUCT_NAME",
      itemIndex: 0,
    },
  });

  assert.equal(conversation.validateSync(), undefined);
  assert.equal(
    matchesProductConstraints(
      conversation.draftItems[0],
      {
        name: "Maggi Noodles 12-Pack Box",
        brand: "Maggi",
        packSize: 12,
        unit: "box",
      }
    ),
    true
  );
});

test("cosine similarity ranks identical vectors above unrelated vectors", () => {
  const identical = cosineSimilarity(
    [1, 0, 1],
    [1, 0, 1]
  );
  const unrelated = cosineSimilarity(
    [1, 0, 0],
    [0, 1, 0]
  );

  assert.ok(Math.abs(identical - 1) < 1e-12);
  assert.ok(Math.abs(unrelated) < 1e-12);
});

test("LLM reranking only receives eligible catalogue products and revalidates its selection", async () => {
  const valid = {
    _id: "valid-product-id",
    isActive: true,
    name: "Brand Noodle 12-Pack",
    productCode: "NOODLE-12",
    brand: "Brand",
    packSize: 12,
    unit: "box",
    embeddingStatus: "READY",
    embedding: Array(1024).fill(1),
    price: 10,
    stock: 5,
    aliases: [],
  };
  const products = [
    valid,
    { ...valid, _id: "wrong-brand", brand: "Other" },
    { ...valid, _id: "wrong-unit", unit: "tin" },
    { ...valid, _id: "wrong-pack", packSize: 24 },
  ];
  let selectedFilter;
  const ProductModel = {
    find: () => ({ select: async () => products }),
    findOne: (filter) => {
      selectedFilter = filter;
      return { select: async () => valid };
    },
  };
  let rerankedIds;

  const result = await matchExtractedItem(
    {
      requestedName: "spicy noodle block",
      brand: "Brand",
      packSize: 12,
      unit: "box",
      intent: "PLACE_ORDER",
    },
    {
      Product: ProductModel,
      embed: async () => ({ embedding: Array(1024).fill(1) }),
      rerankProducts: async (request) => {
        rerankedIds = request.candidates.map((candidate) => candidate.productId);
        return {
          selectedProductId: "valid-product-id",
          confidence: 0.94,
          ambiguous: false,
          reason: "Brand and pack match",
        };
      },
    }
  );

  assert.deepEqual(rerankedIds, ["valid-product-id"]);
  assert.deepEqual(selectedFilter, {
    _id: "valid-product-id",
    isActive: true,
  });
  assert.equal(result.status, "MATCHED");
  assert.equal(String(result.selectedProductId), "valid-product-id");
});

test("product matcher falls back to safe deterministic retrieval when reranking fails", async () => {
  const product = {
    _id: "fallback-product",
    isActive: true,
    name: "Long grain rice bag",
    productCode: "RICE-25",
    brand: "Farm",
    packSize: 25,
    unit: "bag",
    embeddingStatus: "READY",
    embedding: Array(1024).fill(1),
    price: 100,
    stock: 20,
    aliases: [],
  };
  const result = await matchExtractedItem(
    { requestedName: "long grain staple", unit: "bag" },
    {
      Product: {
        find: () => ({ select: async () => [product] }),
      },
      embed: async () => ({ embedding: Array(1024).fill(1) }),
      rerankProducts: async () => {
        throw new Error("model unavailable");
      },
    }
  );

  assert.equal(result.status, "MATCHED");
  assert.equal(String(result.selectedProductId), "fallback-product");
});
