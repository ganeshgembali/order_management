// Safe, repeatable start-up changes. Nothing here deletes business records.
const Order = require("../models/Order");

const NEW_INDEX = {
  keys: { originalMessageId: 1, conversationId: 1 },
  options: {
    unique: true,
    name: "one_order_per_whatsapp_message",
    partialFilterExpression: { originalMessageId: { $type: "objectId" } },
  },
};

// The old unique index on (originalMessageId, conversationId) treated every
// order without a WhatsApp message as the same key, so a second portal order
// would be refused. It is replaced by "one_order_per_whatsapp_message",
// which covers WhatsApp orders only. The new index is built first, so
// WhatsApp orders stay protected against duplicates throughout; only then is
// the old one dropped. Dropping an index never touches documents.
//
// Rolling back to a release from before the Customer Portal: that release
// tries to rebuild "one_order_per_source", which fails at start-up once two
// or more portal orders exist (they share the empty key). See README
// "Upgrading to the Customer Portal release" for the rollback steps.
async function replaceLegacyOrderIndex() {
  let indexes = [];
  try {
    indexes = await Order.collection.indexes();
  } catch (error) {
    // A new database has no orders collection yet.
    if (error && (error.codeName === "NamespaceNotFound" || error.code === 26)) return { dropped: false };
    throw error;
  }
  if (!indexes.some((index) => index.name === "one_order_per_source")) return { dropped: false };
  if (!indexes.some((index) => index.name === NEW_INDEX.options.name)) {
    try {
      await Order.collection.createIndex(NEW_INDEX.keys, NEW_INDEX.options);
    } catch (error) {
      // Servers without partial indexes (test emulators) keep the old index
      // dropped below; real MongoDB always supports them.
      if (!/not implemented|partial/i.test(String(error && error.message))) throw error;
    }
  }
  try {
    await Order.collection.dropIndex("one_order_per_source");
  } catch (error) {
    // Another backend instance starting at the same moment dropped it first.
    if (error && (error.code === 27 || error.codeName === "IndexNotFound")) return { dropped: false };
    throw error;
  }
  console.log("Replaced the order index one_order_per_source with one_order_per_whatsapp_message.");
  return { dropped: true };
}

async function runMigrations() {
  return { orderIndex: await replaceLegacyOrderIndex() };
}

module.exports = { runMigrations, replaceLegacyOrderIndex };
