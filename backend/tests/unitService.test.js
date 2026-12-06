const assert = require("node:assert/strict");
const { test } = require("node:test");

const { normalizeUnit, unitsMatch } = require("../services/unitService");

test("plural and singular catalogue units match", () => {
  for (const [requested, product] of [
    ["bags", "bag"],
    ["boxes", "box"],
    ["bottles", "bottle"],
    ["pieces", "piece"],
    ["cases", "case"],
    ["pouches", "pouch"],
    ["cartons", "carton"],
    ["Bags ", "bag"],
    ["sacks", "bag"],
    ["pcs", "piece"],
  ]) {
    assert.equal(unitsMatch(requested, product), true, `${requested} vs ${product}`);
  }
});

test("different units do not match and a missing requested unit matches anything", () => {
  assert.equal(unitsMatch("tin", "box"), false);
  assert.equal(unitsMatch("bottles", "can"), false);
  assert.equal(unitsMatch(null, "box"), true);
  assert.equal(unitsMatch("bag", null), false);
  assert.equal(normalizeUnit(undefined), "");
});
