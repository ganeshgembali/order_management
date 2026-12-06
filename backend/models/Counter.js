const mongoose = require("mongoose");

// Atomic named sequences (for example order numbers per year).
const counterSchema = new mongoose.Schema(
  { _id: { type: String, required: true }, seq: { type: Number, default: 0 } },
  { collection: "counters" }
);

module.exports =
  mongoose.models.Counter || mongoose.model("Counter", counterSchema);
