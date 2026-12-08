const Product = require("../models/Product");
const crypto = require("node:crypto");
const { embed } = require("./aiServiceClient");

const EMBEDDING_DIMENSIONS = 1024;
const MAX_EMBEDDING_ATTEMPTS = 3;
const RETRY_DELAY_MS = 250;

function normalizeText(value) {
  return String(value || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9\u0080-\uFFFF]+/g, " ")
    .trim();
}

function getProductPrice(product) {
  const price = product.price ?? product.unitPrice;
  return Number.isFinite(Number(price)) ? Number(price) : null;
}

function getProductStock(product) {
  const stock = product.stock ?? product.stockQuantity;
  return Number.isFinite(Number(stock)) ? Number(stock) : 0;
}

function buildSearchableText(product) {
  return [
    product.name,
    product.productCode || product.sku,
    product.brand,
    product.category,
    product.description,
    product.variant,
    ...(product.aliases || []),
    ...(product.multilingualAliases || []),
    product.packSize ? `${product.packSize}-pack` : "",
    product.unit,
  ]
    .filter(Boolean)
    .join(" ");
}

async function reindexProduct(productId, dependencies = {}) {
  const ProductModel = dependencies.Product || Product;
  const embedText = dependencies.embed || embed;
  const product = await ProductModel.findById(productId).select(
    "+embedding +searchableText +embeddingSourceHash"
  );
  if (!product) {
    throw new Error("Product not found.");
  }

  const searchableText = buildSearchableText(product);
  const sourceHash = crypto
    .createHash("sha256")
    .update(searchableText)
    .digest("hex");
  if (
    product.embeddingStatus === "READY" &&
    product.embeddingSourceHash === sourceHash &&
    Array.isArray(product.embedding) &&
    product.embedding.length === EMBEDDING_DIMENSIONS
  ) {
    return {
      productId: product._id,
      dimensions: EMBEDDING_DIMENSIONS,
      skipped: true,
    };
  }

  const maxAttempts = Number.isInteger(dependencies.attempts) && dependencies.attempts > 0
    ? dependencies.attempts
    : MAX_EMBEDDING_ATTEMPTS;
  let lastEmbeddingError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    product.embeddingStatus = "PENDING";
    product.embeddingError = null;
    product.embeddingAttempts = Number(product.embeddingAttempts || 0) + 1;
    product.embeddingLastAttemptAt = new Date();
    await product.save();

    try {
      const result = await embedText(searchableText);
      if (
        !result ||
        !Array.isArray(result.embedding) ||
        result.embedding.length !== EMBEDDING_DIMENSIONS
      ) {
        throw new Error("AI service returned an invalid embedding.");
      }
      product.searchableText = searchableText;
      product.embedding = result.embedding;
      product.embeddingUpdatedAt = new Date();
      product.embeddingSourceHash = sourceHash;
      product.embeddingStatus = "READY";
      product.embeddingError = null;
      await product.save();
      return {
        productId: product._id,
        dimensions: EMBEDDING_DIMENSIONS,
        skipped: false,
      };
    } catch (error) {
      lastEmbeddingError = error;
      if (attempt < maxAttempts) {
        await new Promise((resolve) =>
          setTimeout(resolve, RETRY_DELAY_MS * attempt)
        );
      }
    }
  }

  product.embeddingStatus = "FAILED";
  product.embeddingError = "Embedding generation failed after retries.";
  await product.save();
  throw new Error("Embedding generation failed after retries.", {
    cause: lastEmbeddingError,
  });
}

async function reindexAllProducts(dependencies = {}) {
  const ProductModel = dependencies.Product || Product;
  const products = await ProductModel.find({ isActive: true });
  const results = [];
  for (const product of products) {
    try {
      results.push(await reindexProduct(product._id, dependencies));
    } catch (error) {
      results.push({
        productId: product._id,
        status: "FAILED",
        error: "Embedding generation failed after retries.",
      });
    }
  }
  return results;
}

function sourceHashOf(product) {
  return crypto.createHash("sha256").update(buildSearchableText(product)).digest("hex");
}

// Products whose search index is missing, failed or out of date. Text search
// works without it; this only restores meaning-based search.
function needsSearchRefresh(product) {
  if (product.isActive === false) return false;
  return (
    product.embeddingStatus !== "READY" ||
    !Array.isArray(product.embedding) ||
    product.embedding.length !== EMBEDDING_DIMENSIONS ||
    product.embeddingSourceHash !== sourceHashOf(product)
  );
}

// Waits longer after each failure (1, 2, 4 ... up to 60 minutes).
function retryDue(product, now) {
  if (product.embeddingStatus !== "FAILED") return true;
  const attempts = Number(product.embeddingAttempts || 0);
  const waitMinutes = Math.min(60, 2 ** Math.min(6, Math.max(0, Math.floor(attempts / 3) - 1)));
  const last = product.embeddingLastAttemptAt ? new Date(product.embeddingLastAttemptAt).getTime() : 0;
  return now - last >= waitMinutes * 60 * 1000;
}

async function refreshProductSearchIndex({ limit = 20, now = Date.now(), dependencies = {} } = {}) {
  const ProductModel = dependencies.Product || Product;
  const products = await ProductModel.find({ isActive: true }).select("+embedding +embeddingSourceHash");
  const due = products.filter((product) => needsSearchRefresh(product) && retryDue(product, now)).slice(0, limit);
  const summary = { checked: products.length, attempted: due.length, refreshed: 0, failed: 0 };
  for (const product of due) {
    try {
      await reindexProduct(product._id, { ...dependencies, attempts: 1 });
      summary.refreshed += 1;
    } catch (_error) {
      summary.failed += 1;
    }
  }
  return summary;
}

async function productSearchSummary(dependencies = {}) {
  const ProductModel = dependencies.Product || Product;
  const products = await ProductModel.find({ isActive: true }).select("+embedding +embeddingSourceHash");
  const pending = products.filter(needsSearchRefresh);
  return {
    active: products.length,
    ready: products.length - pending.length,
    updating: pending.filter((product) => product.embeddingStatus !== "FAILED").length,
    failed: pending.filter((product) => product.embeddingStatus === "FAILED").length,
  };
}

let refreshTimer = null;
let refreshRunning = false;

function startProductSearchRefresher({ intervalMs = 5 * 60 * 1000 } = {}) {
  if (refreshTimer || process.env.PRODUCT_SEARCH_REFRESH_DISABLED === "1") return;
  const run = async () => {
    if (refreshRunning) return;
    refreshRunning = true;
    try {
      const summary = await refreshProductSearchIndex();
      if (summary.attempted) {
        console.log(`Product search refresh: ${summary.refreshed} updated, ${summary.failed} will be retried.`);
      }
    } catch (error) {
      console.warn("Product search refresh skipped:", error instanceof Error ? error.message : "Unknown error");
    } finally {
      refreshRunning = false;
    }
  };
  setTimeout(run, 15 * 1000).unref();
  refreshTimer = setInterval(run, intervalMs);
  refreshTimer.unref();
}

module.exports = {
  needsSearchRefresh,
  refreshProductSearchIndex,
  productSearchSummary,
  startProductSearchRefresher,
  normalizeText,
  getProductPrice,
  getProductStock,
  buildSearchableText,
  reindexProduct,
  reindexAllProducts,
};
