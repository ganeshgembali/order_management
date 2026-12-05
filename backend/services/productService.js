const Product = require("../models/Product");
const { embed } = require("./aiServiceClient");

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

async function reindexProduct(productId) {
  const product = await Product.findById(productId);
  if (!product) {
    throw new Error("Product not found.");
  }

  const searchableText = buildSearchableText(product);
  const result = await embed(searchableText);
  product.searchableText = searchableText;
  product.embedding = result.embedding;
  product.embeddingUpdatedAt = new Date();
  await product.save();
  return {
    productId: product._id,
    dimensions: result.dimensions,
    searchableText,
  };
}

async function reindexAllProducts() {
  const products = await Product.find({ isActive: true });
  const results = [];
  for (const product of products) {
    results.push(await reindexProduct(product._id));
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
