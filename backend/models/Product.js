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
    name: {
      type: String,
      required: true,
      trim: true,
    },
    aliases: {
      type: [String],
      default: [],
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
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { timestamps: true, collection: "products" }
);

productSchema.index({ name: 1 });
productSchema.index({ aliases: 1 });

module.exports =
  mongoose.models.Product || mongoose.model("Product", productSchema);
