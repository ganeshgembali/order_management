const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const Conversation = require("../models/Conversation");

const {
  cosineSimilarity,
  unitsMatch,
  exactNameScore,
  matchesProductConstraints,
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
