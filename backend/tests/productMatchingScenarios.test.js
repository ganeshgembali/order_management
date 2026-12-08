// Product matching scenarios. No AI service: embeddings and ranking are
// test doubles, so these run anywhere and cost nothing.
const assert = require("node:assert/strict");
const { describe, test } = require("node:test");

const { matchExtractedItem, tokenize, lexicalMatch } = require("../services/productMatchingService");

const VEC = (index) => Array.from({ length: 1024 }, (_, i) => (i === index ? 1 : 0));

function product(overrides) {
  return {
    isActive: true,
    price: 100,
    stock: 50,
    aliases: [],
    multilingualAliases: [],
    embeddingStatus: "READY",
    embedding: VEC(0),
    brand: "",
    ...overrides,
  };
}

const CATALOGUE = [
  product({ _id: "tata-salt", name: "Tata Salt 1kg", productCode: "SALT-TATA-1", sku: "TS1KG", brand: "Tata", packSize: 1, unit: "pouch", aliases: ["tata namak"], embedding: VEC(1) }),
  product({ _id: "basmati-25", name: "Basmati Rice 25kg Bag", productCode: "RICE-BAS-25", brand: "India Gate", packSize: 25, unit: "bag", aliases: ["basmati rice"], multilingualAliases: ["बासमती चावल"], embedding: VEC(2) }),
  product({ _id: "toor-dal", name: "Toor Dal 10kg Bag", productCode: "DAL-TOOR-10", packSize: 10, unit: "bag", embedding: VEC(3) }),
  product({ _id: "sunflower-15", name: "Sunflower Oil 15L Tin", productCode: "OIL-SUN-15", brand: "Gold Drop", packSize: 15, unit: "tin", embedding: VEC(4) }),
  product({ _id: "maggi-box", name: "Maggi Noodles 12-Pack Box", productCode: "MAGGI-12", brand: "Maggi", packSize: 12, unit: "box", embeddingStatus: "PENDING", embedding: null }),
  product({ _id: "parle-g", name: "Parle-G Biscuits Carton", productCode: "PARLEG-CTN", brand: "Parle", unit: "carton", embeddingStatus: "FAILED", embedding: null }),
  product({ _id: "sugar-50", name: "Sugar 50kg Bag", productCode: "SUGAR-50", packSize: 50, unit: "bag", isActive: false, embedding: VEC(5) }),
  product({ _id: "atta-5", name: "Aashirvaad Atta 5kg", productCode: "ATTA-5", brand: "Aashirvaad", packSize: 5, unit: "bag", embedding: VEC(6) }),
  product({ _id: "atta-10", name: "Aashirvaad Atta 10kg", productCode: "ATTA-10", brand: "Aashirvaad", packSize: 10, unit: "bag", embedding: VEC(7) }),
];

function deps({ catalogue = CATALOGUE, embedding = VEC(99), embedFails = false, rerank } = {}) {
  const calls = { embed: 0, rerank: 0 };
  return {
    calls,
    Product: {
      find: () => ({ select: async () => catalogue }),
      findOne: (filter) => ({
        select: async () => catalogue.find((p) => p._id === filter._id && p.isActive !== false) || null,
      }),
    },
    embed: async () => {
      calls.embed += 1;
      if (embedFails) throw new Error("AI service request timed out.");
      return { embedding };
    },
    rerankProducts: async (request) => {
      calls.rerank += 1;
      if (rerank) return rerank(request);
      throw new Error("ranking unavailable");
    },
  };
}

async function match(item, options) {
  const d = deps(options);
  const result = await matchExtractedItem({ intent: "PLACE_ORDER", ...item }, d);
  return { ...result, calls: d.calls };
}

const selected = (result) => String(result.selectedProductId || "");

describe("product matching: products that exist are found", () => {
  test("1. exact product name", async () => {
    const result = await match({ requestedName: "Tata Salt 1kg" });
    assert.equal(result.status, "MATCHED");
    assert.equal(selected(result), "tata-salt");
  });

  test("2. exact product code, without depending on embeddings", async () => {
    const result = await match({ requestedName: "RICE-BAS-25" }, { embedFails: true });
    assert.equal(result.status, "MATCHED");
    assert.equal(selected(result), "basmati-25");
    assert.equal(result.reason, "CODE_MATCH");
  });

  test("3. exact SKU, including spacing and case differences", async () => {
    for (const request of ["TS1KG", "ts 1kg", "ts1kg"]) {
      const result = await match({ requestedName: request });
      assert.equal(selected(result), "tata-salt", request);
    }
  });

  test("4. alias", async () => {
    const result = await match({ requestedName: "basmati rice" });
    assert.equal(selected(result), "basmati-25");
  });

  test("5. multilingual alias and mixed-language words", async () => {
    assert.equal(selected(await match({ requestedName: "बासमती चावल" })), "basmati-25");
    assert.equal(selected(await match({ requestedName: "tata namak" })), "tata-salt");
  });

  test("6. uppercase and lowercase", async () => {
    for (const request of ["TATA SALT", "tata salt", "Tata Salt"]) {
      assert.equal(selected(await match({ requestedName: request })), "tata-salt", request);
    }
  });

  test("7. extra spaces, punctuation, size spacing and word order", async () => {
    for (const request of ["  tata   salt  ", "Tata salt 1 kg", "tata-salt, 1kg.", "salt tata 1kg"]) {
      assert.equal(selected(await match({ requestedName: request })), "tata-salt", request);
    }
  });

  test("8. common spelling mistakes", async () => {
    for (const [request, id] of [["tata slt", "tata-salt"], ["toor daal", "toor-dal"], ["sunflowr oil", "sunflower-15"], ["basmathi rice", "basmati-25"]]) {
      assert.equal(selected(await match({ requestedName: request })), id, request);
    }
  });

  test("9. singular and plural", async () => {
    assert.equal(selected(await match({ requestedName: "parle-g biscuit" })), "parle-g");
    assert.equal(selected(await match({ requestedName: "maggi noodle" })), "maggi-box");
    assert.equal(selected(await match({ requestedName: "toor dals" })), "toor-dal");
  });

  test("10. product whose search index is still being built (PENDING)", async () => {
    const result = await match({ requestedName: "Maggi Noodles 12-Pack Box" });
    assert.equal(selected(result), "maggi-box");
  });

  test("11. product whose search index failed (FAILED)", async () => {
    const result = await match({ requestedName: "Parle-G Biscuits Carton" });
    assert.equal(selected(result), "parle-g");
  });

  test("12. AI embedding service unavailable", async () => {
    const result = await match({ requestedName: "toor dal" }, { embedFails: true });
    assert.equal(result.status, "MATCHED");
    assert.equal(selected(result), "toor-dal");
  });

  test("a catalogue with no search index at all never calls the embedding service", async () => {
    const catalogue = CATALOGUE.map((p) => ({ ...p, embeddingStatus: "PENDING", embedding: null }));
    const result = await match({ requestedName: "sunflower oil" }, { catalogue });
    assert.equal(selected(result), "sunflower-15");
    assert.equal(result.calls.embed, 0);
  });
});

describe("product matching: attribute conflicts ask instead of failing", () => {
  test("13. brand mismatch is a clarification with the real product, never auto-selected", async () => {
    const result = await match({ requestedName: "salt", brand: "Annapurna" });
    assert.equal(result.status, "MISMATCH");
    assert.equal(result.reason, "BRAND_MISMATCH");
    assert.equal(result.candidates[0].productName, "Tata Salt 1kg");
    assert.deepEqual(result.candidates[0].conflicts, ["BRAND"]);
    assert.equal(result.selectedProductId, undefined);
  });

  test("14. pack-size mismatch", async () => {
    const result = await match({ requestedName: "tata salt", packSize: "5kg" });
    assert.equal(result.status, "MISMATCH");
    assert.equal(result.reason, "PACK_SIZE_MISMATCH");
    assert.equal(result.candidates[0].productName, "Tata Salt 1kg");
  });

  test("15. unit mismatch", async () => {
    const result = await match({ requestedName: "basmati rice", unit: "kg" });
    assert.equal(result.status, "MISMATCH");
    assert.equal(result.reason, "UNIT_MISMATCH");
    assert.equal(result.candidates[0].productName, "Basmati Rice 25kg Bag");
    assert.equal(result.candidates[0].unit, "bag");
  });

  test("a requested pack size picks the right variant among several", async () => {
    const result = await match({ requestedName: "aashirvaad atta", packSize: "10kg" });
    assert.equal(result.status, "MATCHED");
    assert.equal(selected(result), "atta-10");
  });

  test("brand recorded only in the product name is accepted", async () => {
    const catalogue = [product({ _id: "salt-noband", name: "Tata Salt 1kg", unit: "pouch", packSize: 1 })];
    const result = await match({ requestedName: "salt", brand: "Tata" }, { catalogue });
    assert.notEqual(result.status, "MISMATCH");
  });
});

describe("product matching: unavailable, ambiguous and missing products", () => {
  test("16. inactive product is reported as unavailable, not missing", async () => {
    const result = await match({ requestedName: "sugar 50kg bag" });
    assert.equal(result.status, "UNAVAILABLE");
    assert.equal(result.reason, "INACTIVE");
    assert.equal(result.candidates[0].productName, "Sugar 50kg Bag");
    assert.equal(result.candidates[0].isActive, false);
  });

  test("17. two similar variants ask the customer to choose", async () => {
    const result = await match({ requestedName: "aashirvaad atta" });
    assert.equal(result.status, "AMBIGUOUS");
    assert.deepEqual(result.candidates.map((c) => c.productName).sort(), ["Aashirvaad Atta 10kg", "Aashirvaad Atta 5kg"]);
    assert.equal(result.selectedProductId, undefined);
  });

  test("17b. the AI ranker may resolve similar variants, but only to a listed product", async () => {
    const result = await match({ requestedName: "aashirvaad atta" }, {
      rerank: (request) => {
        assert.ok(request.candidates.every((c) => ["atta-5", "atta-10"].includes(c.productId)));
        return { selectedProductId: "atta-10", confidence: 0.95, ambiguous: false, reason: "pack" };
      },
    });
    assert.equal(selected(result), "atta-10");
  });

  test("18. a product that genuinely does not exist is NO_MATCH", async () => {
    for (const request of ["unobtainium powder", "laptop charger", "rock salt"]) {
      const result = await match({ requestedName: request });
      assert.equal(result.status, "NO_MATCH", request);
      assert.equal(result.candidates.length, 0);
    }
  });

  test("a single loosely matching product is offered for confirmation, not auto-selected", async () => {
    const result = await match({ requestedName: "salt" });
    assert.equal(result.status, "AMBIGUOUS");
    assert.equal(result.candidates[0].productName, "Tata Salt 1kg");
  });

  test("an embedding-only match is confirmed by the ranker, and a weak one is not used", async () => {
    const semantic = await match({ requestedName: "cooking medium" }, {
      embedding: VEC(4),
      rerank: () => ({ selectedProductId: "sunflower-15", confidence: 0.9, ambiguous: false, reason: "oil" }),
    });
    assert.equal(selected(semantic), "sunflower-15");
    assert.equal(semantic.calls.rerank, 1);

    const tooWeak = await match({ requestedName: "cooking medium" }, {
      embedding: VEC(4).map((v, i) => (i === 4 ? 0.62 : i === 500 ? 0.78 : v)),
    });
    assert.equal(tooWeak.status, "AMBIGUOUS");
    assert.equal(tooWeak.selectedProductId, undefined);
  });

  test("search index problems are flagged for the admin", async () => {
    const result = await match({ requestedName: "maggi" });
    assert.equal(result.searchIndexIssue, true);
  });
});

test("normalisation helpers", () => {
  assert.deepEqual(tokenize("Tata Salt 1 Kg."), ["tata", "salt", "1kg"]);
  assert.deepEqual(tokenize("Sunflower Oil 15 Ltr"), ["sunflower", "oil", "15l"]);
  assert.deepEqual(tokenize("chawal"), ["rice"]);
  assert.equal(lexicalMatch("rice", { name: "Rice Bran Oil 1L" }).score < 0.9, true);
});

test("a product code next to its description (purchase-order style) is found", async () => {
  const result = await match({ requestedName: "RICE-BAS-25 Basmati Rice 25kg", quantity: 20, unit: "bag" });
  assert.equal(result.status, "MATCHED");
  assert.equal(selected(result), "basmati-25");
  // A code next to a different product's description does not win on the code alone.
  assert.ok(lexicalMatch("RICE-BAS-25 Toor Dal", CATALOGUE[1]).score < 0.9);
});

test("a size in the request does not hide the product; a different size is a pack-size mismatch", async () => {
  const result = await match({ requestedName: "basmati rice 5kg", quantity: 2, unit: "bag" });
  assert.equal(result.status, "MISMATCH");
  assert.equal(result.reason, "PACK_SIZE_MISMATCH");
  assert.equal(String(result.candidates[0].productId), "basmati-25");
  const same = await match({ requestedName: "basmati rice 25 kg", quantity: 2, unit: "bag" });
  assert.equal(same.status, "MATCHED");
  assert.equal(selected(same), "basmati-25");
});

test("a weaker compatible product is not chosen over a closer product with a different size", async () => {
  const catalogue = [
    product({ _id: "atta-10", name: "Aashirvaad Atta 10kg", brand: "Aashirvaad", packSize: 10, unit: "bag", embedding: null, embeddingStatus: "PENDING" }),
    product({ _id: "atta-plain", name: "Aashirvaad Atta Bag", brand: "Aashirvaad", unit: "bag", embedding: null, embeddingStatus: "PENDING" }),
  ];
  const result = await match({ requestedName: "aashirvaad atta 10kg", packSize: 5, unit: "bag" }, { catalogue });
  assert.notEqual(result.status, "MATCHED");
  assert.ok(result.candidates.some((c) => String(c.productId) === "atta-10"));
});
