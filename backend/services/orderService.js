const mongoose = require("mongoose");
const Customer = require("../models/Customer");
const Product = require("../models/Product");
const Order = require("../models/Order");
const Counter = require("../models/Counter");
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const { getProductPrice, getProductStock } = require("./productService");
const { matchesProductConstraints } = require("./productMatchingService");
const { unitsMatch } = require("./unitService");
const { sendWhatsAppText } = require("./whatsappService");
const { sendTwilioWhatsAppText } = require("./twilioWhatsAppService");

// Order numbers come from an atomic per-year counter, so two orders created at
// the same instant can never receive the same number. A new counter is seeded
// from the highest existing number so earlier orders are never reused.
async function generateOrderNumber() {
  const year = new Date().getFullYear();
  const prefix = `ORD-${year}`;
  const counterId = `order-number-${year}`;

  const existingCounter = await Counter.exists({ _id: counterId });
  if (!existingCounter) {
    const latest = await Order.findOne({ orderNumber: new RegExp(`^${prefix}-`) })
      .sort({ orderNumber: -1 })
      .lean();
    const seed = latest ? Number(String(latest.orderNumber).split("-").pop()) || 0 : 0;
    try {
      await Counter.create({ _id: counterId, seq: seed });
    } catch (error) {
      if (!error || error.code !== 11000) throw error;
    }
  }

  const counter = await Counter.findOneAndUpdate(
    { _id: counterId },
    { $inc: { seq: 1 } },
    { new: true }
  );
  return `${prefix}-${String(counter.seq).padStart(4, "0")}`;
}

async function createValidatedOrder({ customer, conversation, originalMessage, matchedItems }) {
  if (!Array.isArray(matchedItems) || matchedItems.length === 0) {
    throw new Error("At least one matched product is required.");
  }

  const existing = await Order.findOne({
    conversationId: conversation._id,
    originalMessageId: originalMessage._id,
  });
  if (existing) {
    return { order: existing, created: false };
  }

  const items = [];
  const stockDetails = [];
  let insufficientStock = false;

  for (const draftItem of matchedItems) {
    if (!draftItem.selectedProductId) {
      throw new Error("An unresolved product cannot create an order.");
    }
    if (!Number.isFinite(Number(draftItem.quantity)) || Number(draftItem.quantity) <= 0) {
      throw new Error("Every order quantity must be positive.");
    }

    const product = await Product.findById(draftItem.selectedProductId);
    if (!product || product.isActive !== true) {
      throw new Error("A selected product does not exist or is inactive.");
    }
    if (!unitsMatch(draftItem.unit, product.unit)) {
      throw new Error("The requested unit is incompatible with the product.");
    }
    if (!matchesProductConstraints(draftItem, product)) {
      throw new Error("The selected product does not match the requested brand or pack size.");
    }

    const quantity = Number(draftItem.quantity);
    const stock = getProductStock(product);
    const price = getProductPrice(product);
    if (price === null) {
      throw new Error("The selected product has no valid price.");
    }
    if (stock < quantity) {
      insufficientStock = true;
    }
    const subtotal = quantity * price;
    items.push({
      productId: product._id,
      productName: product.name,
      quantity,
      unit: product.unit,
      unitPrice: price,
      subtotal,
    });
    stockDetails.push({
      productId: product._id,
      productName: product.name,
      requestedQuantity: quantity,
      availableQuantity: stock,
      sufficient: stock >= quantity,
    });
  }

  const totalAmount = items.reduce((total, item) => total + item.subtotal, 0);
  const availableCredit =
    Number(customer.creditLimit || 0) - Number(customer.outstandingAmount || 0);
  const creditExceeded = availableCredit < totalAmount;

  let status = "PENDING_APPROVAL";
  let heldReason = null;
  if (insufficientStock) status = "NEEDS_CLARIFICATION";
  if (creditExceeded) {
    status = "ON_HOLD";
    heldReason = "Insufficient customer credit.";
  }

  let order;
  try {
    order = await Order.create({
      orderNumber: await generateOrderNumber(),
      customerId: customer._id,
      conversationId: conversation._id,
      originalMessageId: originalMessage._id,
      source: "WHATSAPP",
      items,
      totalAmount,
      status,
      stockValidation: {
        status: insufficientStock ? "INSUFFICIENT" : "AVAILABLE",
        details: stockDetails,
      },
      creditValidation: {
        status: creditExceeded ? "INSUFFICIENT" : "AVAILABLE",
        availableCredit,
        details: {
          creditLimit: Number(customer.creditLimit || 0),
          outstandingAmount: Number(customer.outstandingAmount || 0),
        },
      },
      approval: heldReason ? { heldReason, heldAt: new Date() } : {},
    });
  } catch (error) {
    if (error && error.code === 11000) {
      order = await Order.findOne({
        conversationId: conversation._id,
        originalMessageId: originalMessage._id,
      });
      if (order) return { order, created: false };
    }
    throw error;
  }

  conversation.orderId = order._id;
  conversation.state =
    status === "NEEDS_CLARIFICATION"
      ? "PRODUCT_CLARIFICATION"
      : status === "ON_HOLD"
        ? "CREDIT_CHECK"
        : "WAITING_APPROVAL";
  if (status === "WAITING_APPROVAL") {
    conversation.state = "WAITING_APPROVAL";
  }
  await conversation.save();
  return { order, created: true };
}

async function updatePendingOrder({ orderId, customer, conversation, matchedItems }) {
  if (!Array.isArray(matchedItems) || matchedItems.length === 0) {
    throw new Error("At least one matched product is required.");
  }

  const existingOrder = await Order.findOne({
    _id: orderId,
    customerId: customer._id,
    status: { $in: ["PENDING_APPROVAL", "ON_HOLD", "NEEDS_CLARIFICATION"] },
  });
  if (!existingOrder) {
    throw new Error("Only a pending order can be changed.");
  }

  const items = [];
  const stockDetails = [];
  let insufficientStock = false;
  for (const draftItem of matchedItems) {
    if (
      !draftItem.selectedProductId ||
      !Number.isFinite(Number(draftItem.quantity)) ||
      Number(draftItem.quantity) <= 0
    ) {
      throw new Error("Every pending order item must be resolved.");
    }

    const product = await Product.findById(draftItem.selectedProductId);
    if (!product || product.isActive !== true) {
      throw new Error("A selected product does not exist or is inactive.");
    }
    if (
      !unitsMatch(draftItem.unit, product.unit) ||
      !matchesProductConstraints(draftItem, product)
    ) {
      throw new Error("A selected product no longer matches the request.");
    }

    const quantity = Number(draftItem.quantity);
    const stock = getProductStock(product);
    const price = getProductPrice(product);
    if (price === null) {
      throw new Error("The selected product has no valid price.");
    }
    if (stock < quantity) insufficientStock = true;
    items.push({
      productId: product._id,
      productName: product.name,
      quantity,
      unit: product.unit,
      unitPrice: price,
      subtotal: quantity * price,
    });
    stockDetails.push({
      productId: product._id,
      productName: product.name,
      requestedQuantity: quantity,
      availableQuantity: stock,
      sufficient: stock >= quantity,
    });
  }

  const totalAmount = items.reduce((total, item) => total + item.subtotal, 0);
  const creditLimit = Number(customer.creditLimit || 0);
  const outstandingAmount = Number(customer.outstandingAmount || 0);
  const availableCredit = creditLimit - outstandingAmount;
  const creditExceeded = availableCredit < totalAmount;
  const status = creditExceeded
    ? "ON_HOLD"
    : insufficientStock
      ? "NEEDS_CLARIFICATION"
      : "PENDING_APPROVAL";
  const heldReason = creditExceeded ? "Insufficient customer credit." : null;

  const updatedOrder = await Order.findOneAndUpdate(
    {
      _id: existingOrder._id,
      customerId: customer._id,
      status: { $in: ["PENDING_APPROVAL", "ON_HOLD", "NEEDS_CLARIFICATION"] },
    },
    {
      $set: {
        items,
        totalAmount,
        status,
        stockValidation: {
          status: insufficientStock ? "INSUFFICIENT" : "AVAILABLE",
          details: stockDetails,
        },
        creditValidation: {
          status: creditExceeded ? "INSUFFICIENT" : "AVAILABLE",
          availableCredit,
          details: { creditLimit, outstandingAmount },
        },
        approval: {
          approvedBy: null,
          approvedAt: null,
          rejectionReason: null,
          heldReason,
          heldAt: heldReason ? new Date() : null,
        },
        customerReceiptStatus: "PENDING",
        customerReceiptMessageId: null,
      },
    },
    { new: true, runValidators: true }
  );
  if (!updatedOrder) {
    throw new Error("The pending order changed before the update could be saved.");
  }

  conversation.state =
    status === "ON_HOLD"
      ? "CREDIT_CHECK"
      : status === "NEEDS_CLARIFICATION"
        ? "STOCK_CHECK"
        : "WAITING_APPROVAL";
  await conversation.save();
  return updatedOrder;
}

function getProviderMessageId(response, twilioProvider) {
  const messageId = twilioProvider
    ? response && response.sid
    : response && Array.isArray(response.messages) && response.messages[0]
      ? response.messages[0].id
      : null;
  return typeof messageId === "string" && messageId ? messageId : null;
}

async function sendOrderStatusNotification(order, customer, kind, dependencies = {}) {
  const statusField = `${kind}NotificationStatus`;
  const messageIdField = `${kind}NotificationMessageId`;
  const claimed = await Order.findOneAndUpdate(
    {
      _id: order._id,
      [statusField]: { $in: ["PENDING", "FAILED", null] },
    },
    { $set: { [statusField]: "SENDING" } },
    { new: true }
  );
  if (!claimed) return false;

  const conversation = claimed.conversationId
    ? await Conversation.findById(claimed.conversationId)
    : null;
  const twilioProvider = Boolean(
    conversation && conversation.provider === "TWILIO"
  );
  const rejectionReason =
    claimed.approval && claimed.approval.rejectionReason;
  const messageText =
    kind === "approval"
      ? `Your order ${claimed.orderNumber} has been approved.`
      : [
          `Your order ${claimed.orderNumber} has been rejected.`,
          rejectionReason ? `Reason: ${rejectionReason}` : null,
        ]
          .filter(Boolean)
          .join(" ");
  const sendTwilio =
    dependencies.sendTwilioWhatsAppText || sendTwilioWhatsAppText;
  const sendMeta = dependencies.sendWhatsAppText || sendWhatsAppText;
  let providerAccepted = false;

  try {
    const response = twilioProvider
      ? await sendTwilio(customer.whatsappPhone, messageText)
      : await sendMeta(customer.whatsappPhone, messageText);
    const providerMessageId = getProviderMessageId(response, twilioProvider);
    if (!providerMessageId) {
      throw new Error("WhatsApp provider did not return a message ID.");
    }

    providerAccepted = true;
    const markedSent = await Order.findOneAndUpdate(
      { _id: claimed._id, [statusField]: "SENDING" },
      {
        $set: {
          [statusField]: "SENT",
          [messageIdField]: providerMessageId,
        },
      },
      { new: true }
    );
    if (!markedSent) {
      throw new Error("Unable to record the order status notification.");
    }

    await Message.create({
      messageId: providerMessageId,
      provider: twilioProvider ? "TWILIO" : "META",
      direction: "OUTBOUND",
      recipientPhone: customer.whatsappPhone,
      type: "text",
      text: messageText,
      phoneNumberId: twilioProvider
        ? null
        : process.env.WHATSAPP_PHONE_NUMBER_ID || null,
      deliveryStatus: "accepted",
      processingStatus: "PROCESSED",
      customerId: customer._id,
      conversationId: claimed.conversationId,
    });
    return true;
  } catch (error) {
    if (!providerAccepted) {
      await Order.updateOne(
        { _id: claimed._id, [statusField]: "SENDING" },
        { $set: { [statusField]: "FAILED" } }
      );
    }
    throw error;
  }
}

async function approveOrder(orderId, approvedBy, dependencies = {}) {
  if (!approvedBy) throw new Error("Admin identity is required.");

  let order = await Order.findById(orderId);
  if (!order) throw new Error("Order not found.");
  let customer = await Customer.findById(order.customerId);
  if (!customer) throw new Error("Customer not found.");

  if (order.status === "APPROVED") {
    await sendOrderStatusNotification(order, customer, "approval", dependencies);
    return {
      order: (await Order.findById(order._id)) || order,
      approved: false,
    };
  }
  if (!["PENDING_APPROVAL", "ON_HOLD"].includes(order.status)) {
    throw new Error(`Order cannot be approved from status ${order.status}.`);
  }

  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, status: order.status },
    { $set: { status: "PROCESSING" } },
    { new: true }
  );
  if (!claimed) {
    const latest = await Order.findById(orderId);
    if (latest && latest.status === "APPROVED") {
      await sendOrderStatusNotification(latest, customer, "approval", dependencies);
      return {
        order: (await Order.findById(latest._id)) || latest,
        approved: false,
      };
    }
    throw new Error(
      `Order cannot be approved from status ${latest ? latest.status : "UNKNOWN"}.`
    );
  }

  const deducted = [];
  let creditIncremented = false;
  try {
    for (const item of claimed.items) {
      const updated = await Product.findOneAndUpdate(
        {
          _id: item.productId,
          isActive: true,
          $expr: {
            $gte: [
              { $ifNull: ["$stock", "$stockQuantity"] },
              item.quantity,
            ],
          },
        },
        [
          {
            $set: {
              stock: { $max: [0, { $subtract: [{ $ifNull: ["$stock", "$stockQuantity"] }, item.quantity] }] },
              stockQuantity: { $max: [0, { $subtract: [{ $ifNull: ["$stock", "$stockQuantity"] }, item.quantity] }] },
            },
          },
        ],
        { new: true }
      );
      if (!updated) {
        throw new Error(`Insufficient stock for ${item.productName}.`);
      }
      deducted.push(item);
    }

    const updatedCustomer = await Customer.findOneAndUpdate(
      {
        _id: customer._id,
        $expr: {
          $lte: [
            {
              $add: [
                { $ifNull: ["$outstandingAmount", 0] },
                claimed.totalAmount,
              ],
            },
            { $ifNull: ["$creditLimit", 0] },
          ],
        },
      },
      { $inc: { outstandingAmount: claimed.totalAmount } },
      { new: true }
    );
    if (!updatedCustomer) {
      throw new Error("Insufficient customer credit.");
    }
    customer = updatedCustomer;
    creditIncremented = true;

    claimed.status = "APPROVED";
    claimed.approval = {
      approvedBy,
      approvedAt: new Date(),
      rejectionReason: null,
      heldReason: null,
      heldAt: null,
    };
    await claimed.save();

    if (claimed.conversationId) {
      await Conversation.findByIdAndUpdate(claimed.conversationId, {
        $set: { state: "COMPLETED", status: "COMPLETED" },
      });
    }
  } catch (error) {
    for (const item of deducted) {
      await Product.findByIdAndUpdate(item.productId, {
        $inc: { stock: item.quantity, stockQuantity: item.quantity },
      });
    }
    if (creditIncremented) {
      await Customer.findByIdAndUpdate(customer._id, {
        $inc: { outstandingAmount: -claimed.totalAmount },
      });
    }
    claimed.status = "ON_HOLD";
    claimed.approval = {
      approvedBy: null,
      approvedAt: null,
      rejectionReason: null,
      heldReason: error.message,
      heldAt: new Date(),
    };
    await claimed.save();
    throw error;
  }

  await sendOrderStatusNotification(claimed, customer, "approval", dependencies);
  return {
    order: (await Order.findById(claimed._id)) || claimed,
    approved: true,
  };
}

async function rejectOrder(orderId, rejectionReason, dependencies = {}) {
  if (typeof rejectionReason !== "string" || !rejectionReason.trim()) {
    throw new Error("A rejection reason is required.");
  }
  rejectionReason = rejectionReason.trim();
  let order = await Order.findOneAndUpdate(
    {
      _id: orderId,
      status: { $in: ["PENDING_APPROVAL", "NEEDS_CLARIFICATION", "ON_HOLD"] },
    },
    {
      $set: {
        status: "REJECTED",
        "approval.rejectionReason": rejectionReason,
      },
    },
    { new: true }
  );
  if (!order) {
    order = await Order.findById(orderId);
    if (!order) throw new Error("Order not found.");
    if (order.status !== "REJECTED") {
      throw new Error(`Order cannot be rejected from status ${order.status}.`);
    }
  }
  if (order.conversationId) {
    await Conversation.findByIdAndUpdate(order.conversationId, {
      $set: { state: "COMPLETED", status: "COMPLETED" },
    });
  }
  const customer = await Customer.findById(order.customerId);
  if (!customer) throw new Error("Customer not found.");
  await sendOrderStatusNotification(order, customer, "rejection", dependencies);
  return (await Order.findById(order._id)) || order;
}

module.exports = {
  generateOrderNumber,
  createValidatedOrder,
  updatePendingOrder,
  approveOrder,
  rejectOrder,
};
