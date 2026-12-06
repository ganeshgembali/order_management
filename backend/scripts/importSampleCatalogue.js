const fs = require("node:fs");
const path = require("node:path");
const mongoose = require("mongoose");
const Product = require("../models/Product");
const connectDatabase = require("../config/db");
const { reindexAllProducts } = require("../services/productService");

const DEFAULT_CATALOGUE_PATH = path.join(
  __dirname,
  "..",
  "data",
  "wholesale_sample_products.json"
);

function prepareProducts(sourceProducts, ProductModel = Product) {
  if (!Array.isArray(sourceProducts) || sourceProducts.length === 0) {
    throw new Error("The sample catalogue must contain at least one product.");
  }

  const productCodes = new Set();
  return sourceProducts.map((source, index) => {
    if (!source || typeof source !== "object" || Array.isArray(source)) {
      throw new Error(`Catalogue entry ${index + 1} must be a product object.`);
    }

    const productCode =
      typeof source.productCode === "string"
        ? source.productCode.trim().toUpperCase()
        : "";
    if (!productCode) {
      throw new Error(`Catalogue entry ${index + 1} has no product code.`);
    }
    if (productCodes.has(productCode)) {
      throw new Error(`Duplicate product code in sample catalogue: ${productCode}.`);
    }
    productCodes.add(productCode);

    const product = new ProductModel({
      productCode,
      sku: productCode,
      name: source.name,
      aliases: source.aliases || [],
      multilingualAliases: source.multilingualAliases || [],
      description: source.description || "",
      category: source.category || "",
      brand: source.brand || "",
      variant: source.variant || "",
      packSize: source.packSize ?? null,
      unit: source.unit,
      price: source.price,
      unitPrice: source.price,
      stock: source.stock,
      stockQuantity: source.stock,
      reorderLevel: source.reorderLevel ?? 0,
      currency: source.currency || "INR",
      isActive: source.isActive !== false,
    });
    const validationError = product.validateSync();
    if (validationError) {
      throw new Error(
        `Catalogue entry ${index + 1} is invalid: ${validationError.message}`
      );
    }
    return product.toObject({ depopulate: true });
  });
}

async function importSampleCatalogue({
  cataloguePath = DEFAULT_CATALOGUE_PATH,
  ProductModel = Product,
  reindexAll = reindexAllProducts,
} = {}) {
  let sourceProducts;
  try {
    sourceProducts = JSON.parse(fs.readFileSync(cataloguePath, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error("The sample catalogue contains invalid JSON.");
    }
    throw error;
  }

  const products = prepareProducts(sourceProducts, ProductModel);
  const result = await ProductModel.bulkWrite(
    products.map((product) => ({
      updateOne: {
        filter: {
          $or: [
            { productCode: product.productCode },
            { sku: product.sku },
          ],
        },
        update: { $setOnInsert: product },
        upsert: true,
      },
    })),
    { ordered: true }
  );
  const indexingResults = await reindexAll();
  const failed = indexingResults.filter((entry) => entry.status === "FAILED");
  if (failed.length) {
    throw new Error(
      `Catalogue products were imported, but embeddings failed for ${failed.length} product(s). Run the product reindex command after the AI service is available.`
    );
  }
  return result.upsertedCount;
}

async function main() {
  require("dotenv").config({
    path: path.resolve(__dirname, "..", ".env"),
  });
  if (!process.env.MONGO_URI && !process.env.MONGODB_URI) {
    throw new Error("MONGO_URI or MONGODB_URI must be configured.");
  }

  try {
    await connectDatabase();
    const insertedCount = await importSampleCatalogue();
    console.log(
      `Sample catalogue import complete: ${insertedCount} new products added; existing products were left unchanged.`
    );
  } finally {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error("Sample catalogue import failed:", error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  prepareProducts,
  importSampleCatalogue,
};
