// Matches a product request from a customer message to the catalogue.
//
// Product identity is found first (exact, normalised/fuzzy text, then
// embeddings), and only then are the requested brand, pack size and unit
// checked. A relevant product is therefore never dropped because one
// extracted attribute disagrees; the caller is told what needs confirming.
//
// Result statuses:
//   MATCHED      one product chosen (all constraints compatible)
//   AMBIGUOUS    several similar products; ask the customer to pick
//   MISMATCH     the product exists but the brand / pack size / unit differs
//   UNAVAILABLE  the product exists but is not available for ordering
//   NO_MATCH     nothing in the catalogue is relevant
const Product = require("../models/Product");
const { normalizeUnit, unitsMatch } = require("./unitService");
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

const EMBEDDING_DIMENSIONS = 1024;

function setting(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function thresholds() {
  return {
    // Lowest text similarity that makes a product a candidate at all.
    lexicalMin: setting("PRODUCT_LEXICAL_MIN_SCORE", 0.5),
    // Lowest embedding similarity that makes a product a candidate.
    semanticMin: setting("PRODUCT_SEMANTIC_MIN_SCORE", 0.6),
    // A single candidate is chosen without asking only at or above this...
    autoSelect: setting("PRODUCT_AUTO_SELECT_SCORE", 0.9),
    // ...and only when it leads the next candidate by at least this much.
    gap: setting("PRODUCT_AMBIGUITY_GAP", 0.12),
    rerankConfidence: setting("PRODUCT_RERANK_CONFIDENCE_THRESHOLD", 0.75),
    // A match found only by embeddings is used without AI confirmation only
    // when it is this close (the AI ranker is preferred).
    semanticFallback: setting("PRODUCT_SEMANTIC_AUTOSELECT", 0.9),
    // An unavailable product is reported only when it clearly is the one asked for.
    unavailable: 0.75,
  };
}

// ------------------------------------------------------------------ text

// Common customer spellings and shorthand mapped to one form. Applied to both
// the request and the catalogue, so it only makes equal words compare equal.
const TOKEN_SYNONYMS = new Map([
  ["daal", "dal"], ["dhal", "dal"], ["dall", "dal"],
  ["chawal", "rice"], ["chaawal", "rice"],
  ["namak", "salt"], ["cheeni", "sugar"], ["chini", "sugar"], ["shakkar", "sugar"],
  ["tel", "oil"], ["aata", "atta"],
  ["ltr", "l"], ["litre", "l"], ["liter", "l"], ["lt", "l"],
  ["gm", "g"], ["gms", "g"], ["gram", "g"], ["grams", "g"], ["grm", "g"],
  ["kgs", "kg"], ["kilo", "kg"], ["kilos", "kg"], ["kilogram", "kg"],
  ["pkt", "packet"], ["pkts", "packet"], ["pcs", "piece"], ["pc", "piece"],
  ["btl", "bottle"], ["ctn", "carton"], ["sack", "bag"],
]);
const SIZE_UNITS = "kg|g|gm|gms|grams?|l|ltr|lt|litres?|liters?|ml";
const STOP_WORDS = new Set(["of", "the", "a", "an", "and", "for", "with", "x"]);

function canonicalToken(token) {
  const mapped = TOKEN_SYNONYMS.get(token);
  if (mapped) return mapped;
  if (/^\d/.test(token)) return token;
  const singular = normalizeUnit(token);
  return TOKEN_SYNONYMS.get(singular) || singular || token;
}

// "Tata Salt 1 Kg." -> ["tata", "salt", "1kg"]; "TATA-SALT-1" -> ["tata", "salt", "1"]
function tokenize(value) {
  const text = normalizeText(value)
    .replace(new RegExp(`(\\d+(?:\\.\\d+)?)\\s+(${SIZE_UNITS})\\b`, "g"), "$1$2");
  return text
    .split(" ")
    .filter((token) => token && !STOP_WORDS.has(token))
    .map((token) => {
      const size = new RegExp(`^(\\d+(?:\\.\\d+)?)(${SIZE_UNITS})$`).exec(token);
      return size ? `${size[1]}${canonicalToken(size[2])}` : canonicalToken(token);
    });
}

function compact(value) {
  return normalizeText(value).replace(/\s+/g, "");
}

// Damerau-Levenshtein distance, capped for speed.
function editDistance(left, right, cap = 3) {
  if (Math.abs(left.length - right.length) > cap) return cap + 1;
  const rows = left.length + 1;
  const cols = right.length + 1;
  const d = Array.from({ length: rows }, (_, i) => [i, ...Array(cols - 1).fill(0)]);
  for (let j = 0; j < cols; j += 1) d[0][j] = j;
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[rows - 1][cols - 1];
}

// How closely one request word matches one catalogue word (0..1).
function tokenSimilarity(query, target) {
  if (query === target) return 1;
  // Numbers and sizes must be identical: 1kg is not 5kg.
  if (/\d/.test(query) || /\d/.test(target)) return 0;
  if (query.length >= 4 && target.length >= 4 && (target.startsWith(query) || query.startsWith(target))) {
    return 0.85;
  }
  const shorter = Math.min(query.length, target.length);
  if (shorter < 3 || query[0] !== target[0]) return 0;
  const allowed = shorter >= 8 ? 2 : 1;
  const distance = editDistance(query, target, allowed);
  return distance <= allowed ? 0.8 : 0;
}

// Sizes and packaging words describe a product but customers often leave
// them out ("toor dal" for "Toor Dal 10kg Bag"), so they are optional.
const DESCRIPTOR_WORDS = new Set(
  ["bag", "box", "tin", "pack", "packet", "pouch", "carton", "bottle", "jar", "can", "roll", "piece", "case", "dozen", "kg", "g", "l", "ml"]
);
const isDescriptor = (token) => DESCRIPTOR_WORDS.has(token) || /^\d/.test(token);

// Order-independent similarity between a request and one catalogue name.
// precision: share of the request explained by the name;
// coverage: share of the name's essential words the request mentions.
function phraseScore(queryTokens, targetTokens) {
  if (!queryTokens.length || !targetTokens.length) return { score: 0, precision: 0 };
  const used = new Set();
  let matched = 0;
  // Sizes and packaging words in the request ("rice 5kg") must not make a
  // product look unrelated: precision counts the identifying words only, and
  // a size that differs is reported later as a pack-size conflict.
  const identifying = queryTokens.filter((token) => !isDescriptor(token));
  let identifyingMatched = 0;
  for (const query of queryTokens) {
    let best = 0;
    let bestIndex = -1;
    targetTokens.forEach((target, index) => {
      if (used.has(index)) return;
      const similarity = tokenSimilarity(query, target);
      if (similarity > best) {
        best = similarity;
        bestIndex = index;
      }
    });
    if (bestIndex >= 0) used.add(bestIndex);
    matched += best;
    if (!isDescriptor(query)) identifyingMatched += best;
  }
  const precision = identifying.length ? identifyingMatched / identifying.length : matched / queryTokens.length;
  const essential = targetTokens.filter((token, index) => !isDescriptor(token) || used.has(index));
  let essentialMatched = 0;
  targetTokens.forEach((token, index) => {
    if (used.has(index) && (!isDescriptor(token) || essential.includes(token))) essentialMatched += 1;
  });
  const coverage = essential.length ? Math.min(1, essentialMatched / essential.length) : 0;
  // Full credit is reserved for exact names; similar names top out just below.
  return { score: Math.min(0.96, 0.75 * precision + 0.25 * coverage), precision };
}

function productNames(product) {
  return [
    product.name,
    ...(product.aliases || []),
    ...(product.multilingualAliases || []),
    product.brand && product.name && !normalizeText(product.name).includes(normalizeText(product.brand))
      ? `${product.brand} ${product.name}`
      : null,
  ].filter((value) => typeof value === "string" && value.trim());
}

// Text similarity of a request to a product: exact name/alias/code = 1.
function lexicalMatch(requestedName, product) {
  const query = normalizeText(requestedName);
  if (!query) return { score: 0, method: null };
  const queryCompact = compact(requestedName);
  for (const code of [product.productCode, product.sku]) {
    if (code && compact(code) === queryCompact) return { score: 1, method: "code" };
  }
  const names = productNames(product);
  if (names.some((name) => normalizeText(name) === query)) return { score: 1, method: "exact" };
  // Purchase orders often put the code next to the description:
  // "RICE-BAS-25 Basmati Rice 25kg". The code counts when the rest of the
  // text also describes this product, so a wrong code cannot win alone.
  for (const code of [product.productCode, product.sku]) {
    const codeText = normalizeText(code);
    if (!codeText || compact(code).length < 4) continue;
    const padded = ` ${query} `;
    if (!padded.includes(` ${codeText} `)) continue;
    const rest = padded.replace(` ${codeText} `, " ").trim();
    if (!rest) return { score: 1, method: "code" };
    const restTokens = tokenize(rest);
    const describes = names.some((name) => phraseScore(restTokens, tokenize(name)).precision >= 0.6);
    if (describes) return { score: 0.98, method: "code" };
  }
  const queryTokens = tokenize(requestedName);
  const tokenKey = [...queryTokens].sort().join(" ");
  if (names.some((name) => [...tokenize(name)].sort().join(" ") === tokenKey)) {
    return { score: 0.97, method: "normalized" };
  }
  let best = 0;
  for (const name of names) {
    const phrase = phraseScore(queryTokens, tokenize(name));
    // Most of the request must be explained: "rock salt" is not "Tata Salt".
    if (phrase.precision >= 0.6) best = Math.max(best, phrase.score);
  }
  return { score: Math.round(best * 1000) / 1000, method: best > 0 ? "similar" : null };
}

// Kept for compatibility with existing callers: 1 exact, 0.92 close, 0 none.
function exactNameScore(requestedName, product) {
  const { score } = lexicalMatch(requestedName, product);
  if (score >= 1) return 1;
  return score >= 0.85 ? 0.92 : 0;
}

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

// ------------------------------------------------------------------ constraints

function parsePackSize(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const match = /^\s*(\d+(?:\.\d+)?)/.exec(String(value || ""));
  return match ? Number(match[1]) : null;
}

function brandConflicts(requestedBrand, product) {
  if (!requestedBrand) return false;
  const requested = normalizeText(requestedBrand);
  if (!requested) return false;
  const brand = normalizeText(product.brand);
  if (brand) {
    // A recorded brand is authoritative.
    return !(brand === requested || brand.startsWith(`${requested} `) || requested.startsWith(`${brand} `));
  }
  // No brand recorded: accept it when the name or an alias carries it ("Tata Salt").
  const haystack = normalizeText(`${product.name || ""} ${(product.aliases || []).join(" ")}`);
  return !` ${haystack} `.includes(` ${requested} `);
}

function packSizeConflicts(requestedPackSize, product) {
  if (requestedPackSize === null || requestedPackSize === undefined || requestedPackSize === "") return false;
  const requested = parsePackSize(requestedPackSize);
  if (requested === null) return false;
  if (product.packSize === null || product.packSize === undefined) return false;
  return Number(product.packSize) !== requested;
}

// Sizes written in a name, in grams or millilitres: "1kg" -> 1000 (mass).
const SIZE_FACTORS = { kg: ["mass", 1000], g: ["mass", 1], l: ["volume", 1000], ml: ["volume", 1] };
function sizesIn(text) {
  return tokenize(text)
    .map((token) => /^(\d+(?:\.\d+)?)(kg|g|l|ml)$/.exec(token))
    .filter(Boolean)
    .map(([, amount, unit]) => `${SIZE_FACTORS[unit][0]}:${Number(amount) * SIZE_FACTORS[unit][1]}`);
}

// "Tata Salt 5kg" when the product is "Tata Salt 1kg": a size written in the
// request name that none of the product's names carry.
function namedSizeConflicts(requestedName, product) {
  const requested = sizesIn(requestedName);
  if (!requested.length) return false;
  const offered = new Set(productNames(product).flatMap(sizesIn));
  if (!offered.size) return false;
  return !requested.some((size) => offered.has(size));
}

// The list of attributes that disagree with what the customer asked for.
function constraintConflicts(item, product) {
  const conflicts = [];
  if (brandConflicts(item.brand, product)) conflicts.push("BRAND");
  if (packSizeConflicts(item.packSize, product) || namedSizeConflicts(item.requestedName, product)) {
    conflicts.push("PACK_SIZE");
  }
  if (item.unit && !unitsMatch(item.unit, product.unit)) conflicts.push("UNIT");
  return conflicts;
}

// Used by order creation as a final safety check: a product may be ordered
// only when nothing the customer explicitly asked for contradicts it.
function matchesProductConstraints(item, product) {
  return constraintConflicts(item, product).length === 0;
}

// ------------------------------------------------------------------ matching

function searchReady(product) {
  return (
    product.embeddingStatus === "READY" &&
    Array.isArray(product.embedding) &&
    product.embedding.length === EMBEDDING_DIMENSIONS
  );
}

function toCandidate(candidate, score = candidate.score) {
  const product = candidate.product;
  return {
    productId: product._id,
    productName: product.name,
    productCode: product.productCode || product.sku || null,
    brand: product.brand || null,
    score: Math.round(Number(score || 0) * 1000) / 1000,
    price: getProductPrice(product),
    stock: getProductStock(product),
    unit: product.unit,
    packSize: product.packSize ?? null,
    isActive: product.isActive !== false,
    conflicts: candidate.conflicts || [],
    searchReady: searchReady(product),
  };
}

function sortCandidates(list) {
  return list.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    return String(left.product.name).localeCompare(String(right.product.name));
  });
}

const CONFLICT_REASON = { BRAND: "BRAND_MISMATCH", PACK_SIZE: "PACK_SIZE_MISMATCH", UNIT: "UNIT_MISMATCH" };

function result(status, reason, candidates, extra = {}) {
  return {
    status,
    reason,
    candidates: candidates.slice(0, 5).map((candidate) => toCandidate(candidate)),
    searchIndexIssue: candidates.some((candidate) => !searchReady(candidate.product)),
    ...extra,
  };
}

// Picks one compatible candidate only when the evidence is clear.
function decide(compatible, limits) {
  const exact = compatible.filter((candidate) => candidate.lexical >= 1);
  if (exact.length === 1) return { pick: exact[0], method: exact[0].method };
  if (exact.length > 1) return { pick: null, reason: "SIMILAR_PRODUCTS" };
  const [top, second] = compatible;
  if (!top) return { pick: null, reason: "NO_RELEVANT_PRODUCT" };
  const gap = second ? top.score - second.score : 1;
  const reason = second ? "SIMILAR_PRODUCTS" : "LOW_CONFIDENCE";
  if (top.method === "semantic") {
    // Meaning-only matches are confirmed by the AI ranker first.
    const clear = top.score >= limits.semanticFallback && gap >= limits.gap;
    return { pick: null, fallback: clear ? top : null, reason };
  }
  if (top.score >= limits.autoSelect && gap >= limits.gap) return { pick: top, method: top.method };
  return { pick: null, reason };
}

async function matchExtractedItem(item, dependencies = {}) {
  if (!item || typeof item.requestedName !== "string" || !item.requestedName.trim()) {
    return { status: "NO_MATCH", reason: "NO_RELEVANT_PRODUCT", candidates: [], searchIndexIssue: false };
  }
  const limits = thresholds();
  const ProductModel = dependencies.Product || Product;
  const embedText = dependencies.embed || embed;
  const rerank = dependencies.rerankProducts || rerankProducts;

  // Inactive products are loaded too, so they can be reported as unavailable
  // instead of "not found".
  const products = await withProcessingStage("catalogue_retrieval", () =>
    ProductModel.find({}).select("+embedding +searchableText")
  );

  // 1-2. Exact and normalised/fuzzy text matching: needs no AI service.
  const scored = products.map((product) => {
    const lexical = lexicalMatch(item.requestedName, product);
    return { product, lexical: lexical.score, semantic: 0, score: lexical.score, method: lexical.method };
  });

  // 3. Embeddings add products described differently. Failure is not fatal.
  const embeddable = scored.filter((candidate) => searchReady(candidate.product));
  if (embeddable.length) {
    try {
      const query = await embedText(item.requestedName);
      for (const candidate of embeddable) {
        candidate.semantic = cosineSimilarity(query.embedding, candidate.product.embedding);
        if (candidate.semantic > candidate.score) {
          candidate.score = candidate.semantic;
          candidate.method = "semantic";
        }
      }
    } catch (error) {
      console.warn(
        "Semantic product retrieval failed; using text matching only.",
        getErrorLogDetails(error, {
          stage: "query_embedding",
          messageId: dependencies.messageId,
          sensitiveValues: [item.requestedName],
        })
      );
    }
  }

  const relevant = sortCandidates(
    scored.filter((candidate) => candidate.lexical >= limits.lexicalMin || candidate.semantic >= limits.semanticMin)
  ).slice(0, 12);
  if (!relevant.length) return result("NO_MATCH", "NO_RELEVANT_PRODUCT", []);

  // 4. Only now compare the requested brand, pack size and unit.
  for (const candidate of relevant) candidate.conflicts = constraintConflicts(item, candidate.product);
  const active = relevant.filter((candidate) => candidate.product.isActive !== false);
  if (!active.length) {
    return relevant[0].score >= limits.unavailable
      ? result("UNAVAILABLE", "INACTIVE", relevant)
      : result("NO_MATCH", "NO_RELEVANT_PRODUCT", []);
  }

  const compatible = active.filter((candidate) => !candidate.conflicts.length);
  const conflicting = active.filter((candidate) => candidate.conflicts.length);
  const bestCompatible = compatible[0] ? compatible[0].score : 0;
  const bestConflicting = conflicting[0] ? conflicting[0].score : 0;

  // An inactive product that is a clearly better match than anything active.
  const inactiveTop = relevant[0].product.isActive === false && relevant[0].lexical >= 1;
  if (inactiveTop && bestCompatible < 1) return result("UNAVAILABLE", "INACTIVE", [relevant[0], ...active]);

  // The product the customer means exists, but an attribute disagrees.
  if (!compatible.length && bestConflicting < limits.unavailable) {
    // Only loosely related products: offer them as suggestions.
    return result("AMBIGUOUS", "POSSIBLE_PRODUCTS", conflicting);
  }
  if (!compatible.length || (bestConflicting >= limits.autoSelect && bestConflicting > bestCompatible + 0.1)) {
    const top = conflicting[0];
    const reason = CONFLICT_REASON[top.conflicts[0]];
    return result("MISMATCH", reason, [...conflicting, ...compatible], { conflicts: top.conflicts });
  }

  const decision = decide(compatible, limits);
  if (decision.pick && decision.pick.score < bestConflicting) {
    // A closer name exists but differs in brand or size: let the customer choose.
    return result("AMBIGUOUS", "SIMILAR_PRODUCTS", sortCandidates([...compatible, ...conflicting]));
  }
  if (decision.pick) {
    return {
      ...result("MATCHED", decision.method === "code" ? "CODE_MATCH" : "MATCHED", [decision.pick, ...compatible.filter((c) => c !== decision.pick)]),
      selectedProductId: decision.pick.product._id,
      method: decision.method,
    };
  }

  // 5. Let the language model choose among compatible candidates only.
  {
    try {
      const ranked = await rerank({
        request: item.requestedName,
        intent: item.intent || "PLACE_ORDER",
        candidates: compatible.slice(0, 8).map(({ product }) => ({
          productId: String(product._id),
          name: product.name,
          productCode: product.productCode || product.sku || null,
          brand: product.brand || null,
          unit: product.unit,
          packSize: product.packSize ?? null,
        })),
      });
      const selected = compatible.find(({ product }) => String(product._id) === ranked.selectedProductId);
      if (!ranked.ambiguous && selected && ranked.confidence >= limits.rerankConfidence) {
        const verified = await ProductModel.findOne({ _id: ranked.selectedProductId, isActive: true }).select(
          "+embedding +searchableText"
        );
        if (verified && matchesProductConstraints(item, verified)) {
          return {
            ...result("MATCHED", "MATCHED", [{ ...selected, product: verified }, ...compatible.filter((c) => c !== selected)]),
            selectedProductId: verified._id,
            method: "reranked",
            reason: "MATCHED",
          };
        }
      }
    } catch (error) {
      console.warn(
        "AI product ranking failed; asking the customer to choose.",
        getErrorLogDetails(error, {
          stage: "product_reranking",
          messageId: dependencies.messageId,
          sensitiveValues: [item.requestedName],
        })
      );
    }
  }

  if (decision.fallback) {
    return {
      ...result("MATCHED", "MATCHED", [decision.fallback, ...compatible.filter((c) => c !== decision.fallback)]),
      selectedProductId: decision.fallback.product._id,
      method: "semantic",
    };
  }
  return result("AMBIGUOUS", decision.reason, compatible);
}

module.exports = {
  cosineSimilarity,
  unitsMatch,
  constraintConflicts,
  matchesProductConstraints,
  exactNameScore,
  lexicalMatch,
  tokenize,
  matchExtractedItem,
};
