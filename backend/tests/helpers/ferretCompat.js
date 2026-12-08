// Test-only helper. Not loaded by the application.
const mongoose = require("mongoose");
const Product = require("../../models/Product");

// FerretDB compatibility (opt-in, TEST_MONGO_FERRETDB_COMPAT=1).
// approveOrder() deducts stock with an aggregation-pipeline update guarded by
// $expr, which FerretDB does not implement. With this flag set, that statement
// is replaced by an equivalent read + optimistic-concurrency write. Against
// real MongoDB leave the flag unset: the production statements run unmodified.
function installFerretCompatShim() {
  const originalProductUpdate = Product.findOneAndUpdate.bind(Product);
  Product.findOneAndUpdate = async (filter, update, options) => {
    if (!Array.isArray(update)) return originalProductUpdate(filter, update, options);
    const quantity = filter.$expr.$gte[1];
    const doc = await Product.collection.findOne({ _id: filter._id, isActive: true });
    const current = doc ? doc.stock ?? doc.stockQuantity : null;
    if (!doc || !(current >= quantity)) return null;
    const next = Math.max(0, current - quantity);
    const guard = { _id: doc._id };
    if (doc.stock !== undefined && doc.stock !== null) guard.stock = doc.stock;
    const result = await Product.collection.updateOne(guard, {
      $set: { stock: next, stockQuantity: next },
    });
    return result.modifiedCount === 1 ? { ...doc, stock: next, stockQuantity: next } : null;
  };

  // Rollback path: FerretDB rejects the projection Mongoose adds for the
  // select:false embedding fields on findAndModify.
  // Returns the updated product, as Mongoose's { new: true } would, so admin
  // product edits work under the emulator too.
  Product.findByIdAndUpdate = async (id, update) => {
    const _id = new mongoose.Types.ObjectId(String(id));
    const result = await Product.collection.updateOne({ _id }, update);
    return result.matchedCount ? Product.findById(_id) : null;
  };
}

module.exports = { installFerretCompatShim };
