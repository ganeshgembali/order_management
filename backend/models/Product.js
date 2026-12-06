const mongoose = require("mongoose");

const productSchema = new mongoose.Schema(
  {
    sku: {
      type: String,
      trim: true,
      uppercase: true,
      sparse: true,
      unique: true,
    },
    productCode: {
      type: String,
      trim: true,
      uppercase: true,
      sparse: true,
      unique: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    aliases: {
      type: [String],
      default: [],
    },
    multilingualAliases: {
      type: [String],
      default: [],
    },
    brand: {
      type: String,
      default: "",
      trim: true,
    },
    category: {
      type: String,
      default: "",
      trim: true,
    },
    description: {
      type: String,
      default: "",
      trim: true,
    },
    variant: {
      type: String,
      default: "",
      trim: true,
    },
    unit: {
      type: String,
      required: true,
      trim: true,
    },
    packSize: {
      type: Number,
      min: 0,
      default: null,
    },
    unitPrice: {
      type: Number,
      min: 0,
      required: true,
    },
    price: {
      type: Number,
      min: 0,
      default: null,
    },
    currency: {
      type: String,
      default: "INR",
      uppercase: true,
      trim: true,
    },
    stockQuantity: {
      type: Number,
      min: 0,
      required: true,
      default: 0,
    },
    stock: {
      type: Number,
      min: 0,
      default: null,
    },
    reorderLevel: {
      type: Number,
      min: 0,
      default: 0,
    },
    embedding: {
      type: [Number],
      default: null,
      select: false,
    },
    embeddingUpdatedAt: {
      type: Date,
      default: null,
    },
    embeddingSourceHash: {
      type: String,
      default: null,
      select: false,
    },
    embeddingStatus: {
      type: String,
      enum: ["PENDING", "READY", "FAILED"],
      default: "PENDING",
    },
    embeddingError: {
      type: String,
      default: null,
    },
    embeddingAttempts: {
      type: Number,
      min: 0,
      default: 0,
    },
    embeddingLastAttemptAt: {
      type: Date,
      default: null,
    },
    searchableText: {
      type: String,
      default: "",
      trim: true,
      select: false,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { timestamps: true, collection: "products" }
);

productSchema.index({ name: 1 });
productSchema.index({ aliases: 1 });
productSchema.index({ brand: 1, category: 1 });

module.exports =
  mongoose.models.Product || mongoose.model("Product", productSchema);
