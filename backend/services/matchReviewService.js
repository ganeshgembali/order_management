// Lets the admin finish a product line that automatic matching could not
// settle. Choosing a product never creates or approves an order by itself:
// the draft goes back through the normal checks (stock, credit) and the
// customer must reply CONFIRM to the summary they are sent.
const Conversation = require("../models/Conversation");
const Customer = require("../models/Customer");
const Product = require("../models/Product");
const { unitsMatch } = require("./unitService");
const { lexicalMatch, tokenize } = require("./productMatchingService");
const { getProductPrice, getProductStock, reindexProduct } = require("./productService");
const { sendTwilioWhatsAppText } = require("./twilioWhatsAppService");
const { sendWhatsAppText } = require("./whatsappService");

class ReviewError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function senderFor(conversation, overrides = {}) {
  if (overrides.sendText) return overrides.sendText;
  if (conversation.provider === "TWILIO") {
    const send = overrides.sendTwilio || sendTwilioWhatsAppText;
    return async (to, body) => ({ messages: [{ id: (await send(to, body)).sid }] });
  }
  return overrides.sendMeta || sendWhatsAppText;
}

// Adds the customer's wording as another name for the product, unless it is
// already a name of this product or would clash with another product.
async function saveAlias(product, wording) {
  const alias = String(wording || "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (!alias) return { saved: false, reason: "No customer wording to save." };
  if (lexicalMatch(alias, product).score >= 1) return { saved: false, reason: "This product already has that name." };
  const others = await Product.find({ _id: { $ne: product._id }, isActive: true });
  const clash = others.find((other) => lexicalMatch(alias, other).score >= 1);
  if (clash) {
    return { saved: false, reason: `"${alias}" is already a name of ${clash.name}, so it was not added.` };
  }
  // A saved name counts as an exact match, so it must not be one that also
  // describes other products: "rice" would capture every rice request.
  const close = others.find((other) => lexicalMatch(alias, other).score >= 0.9);
  if (close) {
    return { saved: false, reason: `"${alias}" is too close to ${close.name}, so it was not added. Choose the product each time instead.` };
  }
  const words = tokenize(alias).filter((word) => !/^\d/.test(word));
  if (words.length === 1) {
    const sharing = others.filter((other) => tokenize(`${other.name} ${(other.aliases || []).join(" ")}`).includes(words[0]));
    if (sharing.length >= 1) {
      return { saved: false, reason: `"${alias}" is too general (it is also part of ${sharing[0].name}), so it was not added.` };
    }
  }
  // Added atomically, so an edit made at the same time in Products is kept.
  const updated = await Product.updateOne(
    { _id: product._id, "aliases.29": { $exists: false } },
    { $addToSet: { aliases: alias } }
  );
  if (!updated.matchedCount) return { saved: false, reason: "This product already has the maximum of 30 other names." };
  try {
    await reindexProduct(product._id, { attempts: 1 });
  } catch (_error) {
    // Retried by the background product search refresh.
  }
  return { saved: true, alias };
}

async function resolveDraftItem({ customerId, itemIndex, productId, expectedName, rememberName = false, actor = "Admin", deps = {} }) {
  const conversation = await Conversation.findOne({ customerId, status: "ACTIVE" });
  if (!conversation) throw new ReviewError("This customer has no open conversation.", 404);
  const index = Number(itemIndex);
  const item = Number.isInteger(index) ? conversation.draftItems[index] : null;
  if (!item) throw new ReviewError("That order line no longer exists.", 404);
  // The lines can shift when the customer writes again; never change the wrong one.
  if (expectedName !== undefined && String(expectedName).trim() !== String(item.requestedName || "").trim()) {
    throw new ReviewError("The customer's order changed while you were choosing. Please check the conversation and try again.", 409);
  }
  if (item.selectedProductId) throw new ReviewError("A product has already been chosen for this line.", 409);
  const customer = await Customer.findById(customerId);
  if (!customer) throw new ReviewError("Customer not found.", 404);
  const product = await Product.findById(productId);
  if (!product) throw new ReviewError("Product not found.", 404);
  if (product.isActive === false) throw new ReviewError(`${product.name} is not available for ordering.`, 409);

  const wording = item.requestedName;
  const pending = conversation.pendingClarification;
  if (pending && pending.kind && pending.itemIndex === index && ["PRODUCT_NAME", "PRODUCT_VARIANT"].includes(pending.kind)) {
    conversation.pendingClarification = null;
  }
  // Already on another line: keep one line, as when the customer repeats a product.
  const duplicate = conversation.draftItems.findIndex(
    (other, otherIndex) => otherIndex !== index && other.selectedProductId && String(other.selectedProductId) === String(product._id)
  );
  if (duplicate >= 0) {
    const other = conversation.draftItems[duplicate];
    if (Number(item.quantity) > 0 && unitsMatch(item.unit || product.unit, product.unit)) other.quantity = Number(item.quantity);
    conversation.draftItems.splice(index, 1);
    if (conversation.pendingClarification && conversation.pendingClarification.itemIndex > index) {
      conversation.pendingClarification.itemIndex -= 1;
    }
    conversation.confirmationRequired = true;
    await conversation.save();
    return finish({ conversation, customer, product, wording, rememberName, deps });
  }
  item.selectedProductId = product._id;
  item.brand = null;
  item.packSize = null;
  if (item.unit && !unitsMatch(item.unit, product.unit)) item.quantity = null;
  item.unit = product.unit;
  item.matchStatus = "MATCHED";
  item.matchReason = "CHOSEN_BY_ADMIN";
  item.resolvedBy = String(actor).slice(0, 80);
  item.candidates = [{
    productId: product._id,
    productName: product.name,
    productCode: product.productCode || product.sku || null,
    brand: product.brand || null,
    score: 1,
    price: getProductPrice(product),
    stock: getProductStock(product),
    unit: product.unit,
    packSize: product.packSize ?? null,
    isActive: true,
    conflicts: [],
  }];
  item.candidateProductIds = [product._id];
  // The customer must see and confirm the corrected order.
  conversation.confirmationRequired = true;
  await conversation.save();
  return finish({ conversation, customer, product, wording, rememberName, deps });
}

async function finish({ conversation, customer, product, wording, rememberName, deps }) {
  let alias = { saved: false };
  if (rememberName) {
    try {
      alias = await saveAlias(product, wording);
    } catch (_error) {
      alias = { saved: false, reason: "The customer's wording could not be saved. You can add it in Products & Stock." };
    }
  }

  const { processMatchedDraftItems } = require("./customerRegistrationService");
  const { matchExtractedItem } = require("./productMatchingService");
  let notified = true;
  try {
    await processMatchedDraftItems({
      customer,
      conversation,
      message: { messageId: `admin-review-${Date.now()}` },
      sendText: senderFor(conversation, deps),
      matchItem: deps.matchItem || matchExtractedItem,
    });
  } catch (error) {
    // The product choice is saved; only the WhatsApp message failed.
    notified = false;
    console.error("Could not send the updated order to the customer after admin review.", {
      error: error instanceof Error ? error.name : "UnknownError",
      stage: error && error.stage ? error.stage : null,
    });
  }
  return { conversation: await Conversation.findById(conversation._id).lean(), alias, product: product.name, notified };
}

module.exports = { resolveDraftItem, saveAlias, ReviewError };
