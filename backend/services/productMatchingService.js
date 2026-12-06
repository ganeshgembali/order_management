const Product = require("../models/Product");
const { embed, rerankProducts } = require("./aiServiceClient");
const {
  normalizeText,
  getProductPrice,
  getProductStock,
} = require("./productService");
const {
  getErrorLogDetails,
  withProcessingStage,
} = require("../utils/errorDiagnostics");

function cosineSimilarity(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
    return 0;
  }
  let dot = 0;
  let leftMagnitude = 0;
  let rightMagnitude = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index] * right[index];
    leftMagnitude += left[index] * left[index];
    rightMagnitude += right[index] * right[index];
  }
  if (!leftMagnitude || !rightMagnitude) {
    return 0;
  }
  return dot / (Math.sqrt(leftMagnitude) * Math.sqrt(rightMagnitude));
}

function unitsMatch(requestedUnit, productUnit) {
  if (!requestedUnit) {
    return true;
  }
  if (!productUnit) {
    return false;
  }
  function singular(unit) {
    const value = normalizeText(unit);
    if (value.endsWith("boxes")) return value.slice(0, -2);
    if (value.endsWith("es")) return value.slice(0, -2);
    if (value.endsWith("s")) return value.slice(0, -1);
    return value;
  }
  const requested = singular(requestedUnit);
  const actual = singular(productUnit);
  return requested === actual;
}

function parsePackSize(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const match = /^\s*(\d+(?:\.\d+)?)/.exec(String(value || ""));
  return match ? Number(match[1]) : null;
}

function matchesProductConstraints(item, product) {
  if (item.unit && !unitsMatch(item.unit, product.unit)) return false;

  if (item.brand) {
    const requestedBrand = normalizeText(item.brand);
    const productBrand = normalizeText(product.brand);
    if (
      !requestedBrand ||
      !productBrand ||
      (requestedBrand !== productBrand &&
        !productBrand.startsWith(`${requestedBrand} `))
    ) {
      return false;
    }
  }

  if (item.packSize !== null && item.packSize !== undefined) {
    const requestedPackSize = parsePackSize(item.packSize);
    if (
      requestedPackSize === null ||
      Number(product.packSize) !== requestedPackSize
    ) {
      return false;
    }
  }

  return true;
}

function exactNameScore(requestedName, product) {
  const query = normalizeText(requestedName);
  if (!query) {
    return 0;
  }
  const names = [
    product.name,
    product.productCode,
    product.sku,
    ...(product.aliases || []),
    ...(product.multilingualAliases || []),
  ]
    .filter(Boolean)
    .map(normalizeText);

  if (names.includes(query)) {
    return 1;
  }
  if (names.some((name) => name.includes(query) || query.includes(name))) {
    return 0.92;
  }
  return 0;
}

function rankProductCandidates(
  requestedName,
  requestedUnit,
  products,
  constraints = {}
) {
  return products
    .filter(
      (product) =>
        product.isActive !== false &&
        matchesProductConstraints(
          { ...constraints, unit: requestedUnit },
          product
        )
    )
    .map((product) => {
      const exactScore = exactNameScore(requestedName, product);
      return {
        product,
        exactScore,
        score: exactScore,
        unitCompatible: unitsMatch(requestedUnit, product.unit),
      };
    })
    .filter((candidate) => candidate.score > 0 || candidate.unitCompatible)
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      if (left.unitCompatible !== right.unitCompatible) {
        return left.unitCompatible ? -1 : 1;
      }
      return left.product.name.localeCompare(right.product.name);
    });
}

function toCandidate(candidate, score = candidate.score) {
  const product = candidate.product;
  return {
    productId: product._id,
    productName: product.name,
    score,
    price: getProductPrice(product),
    stock: getProductStock(product),
    unit: product.unit,
    packSize: product.packSize ?? null,
  };
}

function chooseDeterministicMatch(candidates) {
  const pool = candidates.filter((candidate) => candidate.unitCompatible);
  if (!pool.length) {
    return { status: "NO_MATCH", candidates: [] };
  }

  const top = pool[0];
  const second = pool[1];
  const ambiguityGap = second ? top.score - second.score : 1;
  const ambiguityThreshold = Number(process.env.PRODUCT_AMBIGUITY_GAP || 0.08);
  const multipleVariants =
    second &&
    normalizeText(top.product.name).split(" ")[0] ===
      normalizeText(second.product.name).split(" ")[0];

  if (
    multipleVariants ||
    (second && ambiguityGap < ambiguityThreshold) ||
    (top.exactScore === 0 &&
      top.score < Number(process.env.PRODUCT_MATCH_THRESHOLD || 0.72))
  ) {
    return {
      status: "AMBIGUOUS",
      candidates: pool.slice(0, 5).map((candidate) => toCandidate(candidate)),
    };
  }

  return {
    status: "MATCHED",
    candidates: pool.slice(0, 5).map((candidate) => toCandidate(candidate)),
    selectedProductId: top.product._id,
  };
}

async function matchExtractedItem(item, dependencies = {}) {
  if (!item || typeof item.requestedName !== "string") {
    return { status: "NO_MATCH", candidates: [] };
  }

  const ProductModel = dependencies.Product || Product;
  const embedText = dependencies.embed || embed;
  const rerank = dependencies.rerankProducts || rerankProducts;
  const products = await withProcessingStage(
    "active_catalogue_retrieval",
    () =>
      ProductModel.find({ isActive: true }).select(
        "+embedding +searchableText"
      )
  );
  const eligible = products.filter(
    (product) =>
      product.isActive !== false && matchesProductConstraints(item, product)
  );
  if (!eligible.length) return { status: "NO_MATCH", candidates: [] };

  let candidates = eligible
    .map((product) => ({
      product,
      exactScore: exactNameScore(item.requestedName, product),
      score: exactNameScore(item.requestedName, product),
      unitCompatible: unitsMatch(item.unit, product.unit),
    }))
    .filter((candidate) => candidate.score > 0);

  try {
    const queryEmbedding = await embedText(item.requestedName);
    candidates = eligible
      .map((product) => {
        const exactScore = exactNameScore(item.requestedName, product);
        const embeddingScore =
          product.embeddingStatus === "READY" &&
          Array.isArray(product.embedding) &&
          product.embedding.length === 1024
            ? cosineSimilarity(queryEmbedding.embedding, product.embedding)
            : 0;
        const score = Math.max(exactScore, embeddingScore);
        return {
          product,
          exactScore,
          score,
          unitCompatible: unitsMatch(item.unit, product.unit),
        };
      })
      .filter((candidate) =>
        candidate.exactScore > 0 ||
        candidate.score >= Number(process.env.PRODUCT_MATCH_THRESHOLD || 0.72)
      )
      .sort((left, right) => {
        if (right.score !== left.score) return right.score - left.score;
        if (left.unitCompatible !== right.unitCompatible) {
          return left.unitCompatible ? -1 : 1;
        }
        return left.product.name.localeCompare(right.product.name);
      });
  } catch (error) {
    console.warn(
      "Semantic product retrieval failed; using exact catalogue matches.",
      getErrorLogDetails(error, {
        stage: "query_embedding_and_semantic_retrieval",
        messageId: dependencies.messageId,
        sensitiveValues: [item.requestedName],
      })
    );
  }

  const filtered = candidates
    .filter((candidate) => candidate.unitCompatible)
    .slice(0, 8);
  if (!filtered.length) return { status: "NO_MATCH", candidates: [] };

  const exactCandidates = filtered.filter((candidate) => candidate.exactScore === 1);
  if (exactCandidates.length === 1) {
    return {
      status: "MATCHED",
      candidates: [toCandidate(exactCandidates[0], 1)],
      selectedProductId: exactCandidates[0].product._id,
    };
  }

  const deterministicResult = chooseDeterministicMatch(filtered);
  if (
    filtered.every(
      (candidate) =>
        candidate.product.embeddingStatus !== "READY" ||
        !candidate.product.embedding?.length
    )
  ) {
    return deterministicResult;
  }

  let rerankingStage = "qwen_product_reranking";
  try {
    const ranked = await rerank({
      request: item.requestedName,
      intent: item.intent || "PLACE_ORDER",
      candidates: filtered.map(({ product }) => ({
        productId: String(product._id),
        name: product.name,
        productCode: product.productCode || product.sku || null,
        brand: product.brand || null,
        unit: product.unit,
        packSize: product.packSize ?? null,
      })),
    });
    const confidenceThreshold = Number(
      process.env.PRODUCT_RERANK_CONFIDENCE_THRESHOLD || 0.75
    );
    if (
      ranked.ambiguous ||
      !ranked.selectedProductId ||
      ranked.confidence < confidenceThreshold
    ) {
      return {
        status: "AMBIGUOUS",
        reason: ranked.reason,
        candidates: filtered.slice(0, 5).map((candidate) =>
          toCandidate(candidate, candidate.score)
        ),
      };
    }

    const selected = filtered.find(
      ({ product }) => String(product._id) === ranked.selectedProductId
    );
    if (
      !selected ||
      !matchesProductConstraints(item, selected.product) ||
      !selected.unitCompatible
    ) {
      return deterministicResult;
    }

    rerankingStage = "reranked_product_database_revalidation";
    const verifiedProduct = await ProductModel.findOne({
      _id: ranked.selectedProductId,
      isActive: true,
    }).select("+embedding +searchableText");
    if (!verifiedProduct || !matchesProductConstraints(item, verifiedProduct)) {
      return deterministicResult;
    }
    return {
      status: "MATCHED",
      candidates: [
        toCandidate(
          { ...selected, product: verifiedProduct },
          ranked.confidence
        ),
        ...filtered
          .filter(
            ({ product }) => String(product._id) !== ranked.selectedProductId
          )
          .slice(0, 4)
          .map((candidate) => toCandidate(candidate, candidate.score)),
      ],
      selectedProductId: verifiedProduct._id,
      reason: ranked.reason,
    };
  } catch (error) {
    console.warn(
      "LLM product reranking failed; using validated retrieval results.",
      getErrorLogDetails(error, {
        stage: rerankingStage,
        messageId: dependencies.messageId,
        sensitiveValues: [item.requestedName],
      })
    );
    return deterministicResult;
  }
}

module.exports = {
  cosineSimilarity,
  unitsMatch,
  matchesProductConstraints,
  exactNameScore,
  matchExtractedItem,
};
