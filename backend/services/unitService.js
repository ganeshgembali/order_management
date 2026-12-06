// Shared unit normalization so retrieval, drafting and order creation agree on
// what "bags", "Bag", "sack" or "pcs" mean.

const UNIT_SYNONYMS = new Map([
  ["sack", "bag"],
  ["pkt", "packet"],
  ["pc", "piece"],
  ["pcs", "piece"],
  ["ctn", "carton"],
  ["btl", "bottle"],
  ["kgs", "kg"],
  ["kilo", "kg"],
  ["kilogram", "kg"],
  ["dozen", "dozen"],
]);

// Words ending in "s" or "es" that are already singular.
const SINGULAR_EXCEPTIONS = new Set(["glass", "gas"]);

function singularize(word) {
  if (word.length <= 3 || SINGULAR_EXCEPTIONS.has(word)) return word;
  // box -> boxes, dish -> dishes, batch -> batches (but NOT bottle -> bottles)
  if (/(?:x|ch|sh|ss|zz)es$/.test(word)) return word.slice(0, -2);
  if (word.endsWith("ies") && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

function normalizeUnit(value) {
  if (typeof value !== "string") return "";
  const cleaned = value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  const singular = singularize(cleaned);
  return UNIT_SYNONYMS.get(singular) || UNIT_SYNONYMS.get(cleaned) || singular;
}

function unitsMatch(requestedUnit, productUnit) {
  if (!requestedUnit) return true;
  if (!productUnit) return false;
  const requested = normalizeUnit(requestedUnit);
  if (!requested) return true;
  return requested === normalizeUnit(productUnit);
}

module.exports = { normalizeUnit, unitsMatch };
