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

  let lastEmbeddingError;
  for (let attempt = 1; attempt <= MAX_EMBEDDING_ATTEMPTS; attempt += 1) {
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
      if (attempt < MAX_EMBEDDING_ATTEMPTS) {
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

module.exports = {
  normalizeText,
  getProductPrice,
  getProductStock,
  buildSearchableText,
  reindexProduct,
  reindexAllProducts,
};
