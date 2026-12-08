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
const {
  CreditError,
  evaluateOrderCredit,
  applyCreditSale,
  rollbackCreditSale,
  getCreditProfile,
  addDays,
} = require("./creditService");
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

// Checks every requested line against the current catalogue and prices it
// from the database. Used by every way of creating or changing an order
// (WhatsApp and the customer portal), so the rules cannot drift apart.
// Stock is compared with the total requested per product, so the same
// product on two lines cannot pass a check that one line would fail.
async function buildOrderLines(matchedItems, { errorPrefix = "" } = {}) {
  const items = [];
  const stockDetails = [];
  const requestedTotals = new Map();
  const stockByProduct = new Map();

  for (const draftItem of matchedItems) {
    if (!draftItem.selectedProductId) {
      throw new Error(`${errorPrefix}An unresolved product cannot create an order.`);
    }
    if (!Number.isFinite(Number(draftItem.quantity)) || Number(draftItem.quantity) <= 0) {
      throw new Error(`${errorPrefix}Every order quantity must be positive.`);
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
    const key = String(product._id);
    requestedTotals.set(key, (requestedTotals.get(key) || 0) + quantity);
    stockByProduct.set(key, stock);
    items.push({
      productId: product._id,
      productName: product.name,
      requestedName: draftItem.requestedName ? String(draftItem.requestedName).slice(0, 200) : null,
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
  for (const detail of stockDetails) {
    const key = String(detail.productId);
    if (requestedTotals.get(key) > stockByProduct.get(key)) detail.sufficient = false;
  }
  const insufficientStock = stockDetails.some((detail) => !detail.sufficient);
  const totalAmount = items.reduce((total, item) => total + item.subtotal, 0);
  return { items, stockDetails, insufficientStock, totalAmount };
}

// The status a new or changed order starts in, from stock and credit checks.
// Credit problems put the order on hold; short stock needs clarification.
function initialOrderState(customer, { totalAmount, insufficientStock, stockDetails }) {
  const credit = evaluateOrderCredit(customer, totalAmount);
  const creditExceeded = credit.status !== "AVAILABLE";
  const status = creditExceeded ? "ON_HOLD" : insufficientStock ? "NEEDS_CLARIFICATION" : "PENDING_APPROVAL";
  const heldReason = creditExceeded ? credit.reason : null;
  return {
    status,
    heldReason,
    stockValidation: {
      status: insufficientStock ? "INSUFFICIENT" : "AVAILABLE",
      details: stockDetails,
    },
    creditValidation: {
      status: credit.status,
      availableCredit: credit.availableCredit,
      details: {
        creditLimit: credit.creditLimit,
        outstandingAmount: credit.outstandingAmount,
        reason: credit.reason,
      },
    },
  };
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

  const lines = await buildOrderLines(matchedItems);
  const { items, totalAmount } = lines;
  const state = initialOrderState(customer, lines);
  const { status, heldReason } = state;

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
      stockValidation: state.stockValidation,
      creditValidation: state.creditValidation,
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

class OrderRequestError extends Error {
  constructor(message, status = 400, code = "INVALID_ORDER") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const MAX_PORTAL_LINES = 50;
const MAX_LINE_QUANTITY = 100000;

// Cleans the cart sent by the browser: only product ids and quantities are
// read; prices, names and totals from the browser are ignored. The same
// product twice becomes one line.
function normalizePortalItems(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new OrderRequestError("Add at least one product to your order.");
  }
  if (rawItems.length > MAX_PORTAL_LINES) {
    throw new OrderRequestError(`An order can have at most ${MAX_PORTAL_LINES} products.`);
  }
  const merged = new Map();
  for (const raw of rawItems) {
    const productId = raw && typeof raw.productId === "string" ? raw.productId : "";
    const quantity = Number(raw && raw.quantity);
    if (!mongoose.isValidObjectId(productId)) throw new OrderRequestError("One of the products could not be found.");
    if (!Number.isFinite(quantity) || quantity <= 0 || quantity > MAX_LINE_QUANTITY || Math.round(quantity * 1000) !== quantity * 1000) {
      throw new OrderRequestError("Each quantity must be a positive number.");
    }
    merged.set(productId, Math.round(((merged.get(productId) || 0) + quantity) * 1000) / 1000);
  }
  return [...merged].map(([productId, quantity]) => ({ productId, quantity }));
}

// A customer portal order. Uses the same line checks, pricing, stock and
// credit rules, order numbers and approval workflow as WhatsApp orders; only
// the origin differs (CLIENT_PORTAL, no conversation or message).
async function createPortalOrder({ customer, items: rawItems, note = null }) {
  const requested = normalizePortalItems(rawItems);
  const products = await Product.find({ _id: { $in: requested.map((line) => line.productId) } });
  const byId = new Map(products.map((product) => [String(product._id), product]));
  const matchedItems = [];
  for (const line of requested) {
    const product = byId.get(line.productId);
    if (!product || product.isActive !== true) {
      throw new OrderRequestError(
        product ? `${product.name} is currently unavailable. Please remove it from your cart.` : "One of the products is no longer available.",
        409,
        "PRODUCT_UNAVAILABLE"
      );
    }
    matchedItems.push({ selectedProductId: product._id, quantity: line.quantity, unit: product.unit, requestedName: null });
  }
  let lines;
  try {
    lines = await buildOrderLines(matchedItems);
  } catch (error) {
    if (/no valid price/.test(error.message)) {
      throw new OrderRequestError("One of the products can't be ordered online right now.", 409, "PRODUCT_UNAVAILABLE");
    }
    if (/does not exist or is inactive/.test(error.message)) {
      throw new OrderRequestError("One of the products is no longer available.", 409, "PRODUCT_UNAVAILABLE");
    }
    throw error;
  }
  const state = initialOrderState(customer, lines);
  const cleanNote = typeof note === "string" && note.trim() ? note.trim().slice(0, 1000) : null;
  const order = await Order.create({
    orderNumber: await generateOrderNumber(),
    customerId: customer._id,
    conversationId: null,
    originalMessageId: null,
    source: "CLIENT_PORTAL",
    customerNote: cleanNote,
    items: lines.items,
    totalAmount: lines.totalAmount,
    status: state.status,
    stockValidation: state.stockValidation,
    creditValidation: state.creditValidation,
    approval: state.heldReason ? { heldReason: state.heldReason, heldAt: new Date() } : {},
  });
  return order;
}

const OPEN_ORDER_STATUSES = ["PENDING_APPROVAL", "ON_HOLD", "NEEDS_CLARIFICATION"];

// Cancels an order that has not been approved. Stock and credit are only
// changed on approval, so nothing has to be given back.
async function cancelPendingOrder(orderId, { by = "Admin", note = null } = {}) {
  const now = new Date();
  const order = await Order.findOneAndUpdate(
    { _id: orderId, status: { $in: OPEN_ORDER_STATUSES } },
    {
      $set: {
        status: "CANCELLED",
        cancelledAt: now,
        "customerRequest.status": "DONE",
        "customerRequest.resolvedAt": now,
        "customerRequest.resolvedBy": by,
        "customerRequest.resolutionNote": note,
      },
    },
    { new: true }
  );
  if (!order) {
    const existing = await Order.findById(orderId);
    if (!existing) throw new OrderRequestError("Order not found.", 404, "NOT_FOUND");
    throw new OrderRequestError(`Order cannot be cancelled from status ${existing.status}.`, 409, "NOT_CANCELLABLE");
  }
  if (!order.customerRequest || !order.customerRequest.kind) {
    await Order.updateOne({ _id: order._id }, { $unset: { customerRequest: "" } });
  }
  if (order.conversationId) {
    await Conversation.findByIdAndUpdate(order.conversationId, { $set: { state: "COMPLETED", status: "COMPLETED" } });
  }
  return (await Order.findById(order._id)) || order;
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

  const lines = await buildOrderLines(matchedItems);
  const { items, totalAmount } = lines;
  const state = initialOrderState(customer, lines);
  const { status, heldReason } = state;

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
        stockValidation: state.stockValidation,
        creditValidation: state.creditValidation,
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
  // Orders without a WhatsApp conversation (customer portal orders) use
  // Twilio when it is configured. A failed notification never undoes the
  // approval or rejection; the customer also sees the status in the portal.
  const twilioProvider = conversation
    ? conversation.provider === "TWILIO"
    : Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN);
  const rejectionReason =
    claimed.approval && claimed.approval.rejectionReason;
  const messageText =
    kind === "approval"
      ? `Your order ${claimed.orderNumber} has been approved.${
          claimed.paymentMode === "CREDIT" && claimed.dueDate
            ? ` Payment of INR ${Number(claimed.totalAmount).toFixed(2)} is due by ${new Date(claimed.dueDate).toISOString().slice(0, 10)}.`
            : ""
        }`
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

const NON_CREDIT_MODES = ["CASH", "UPI", "BANK_TRANSFER", "CHEQUE"];

// options.paymentMode: CREDIT (default) or a mode the customer paid by.
// options.creditException: { reason } authorizes an over-limit credit sale.
async function approveOrder(orderId, approvedBy, dependencies = {}, options = {}) {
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

  const paymentMode = String(options.paymentMode || "CREDIT").toUpperCase();
  if (paymentMode !== "CREDIT" && !NON_CREDIT_MODES.includes(paymentMode)) {
    throw new CreditError("Unsupported payment mode.", 400, "BAD_PAYMENT_MODE");
  }
  const isCredit = paymentMode === "CREDIT";
  let exception = null;
  if (options.creditException) {
    const reason =
      typeof options.creditException.reason === "string"
        ? options.creditException.reason.trim()
        : "";
    if (!reason) {
      throw new CreditError("A reason is required to authorize an over-limit credit sale.", 400, "EXCEPTION_REASON");
    }
    if (!isCredit) {
      throw new CreditError("A credit exception only applies to credit sales.", 400, "EXCEPTION_MODE");
    }
    exception = { reason };
  }

  // Backend-owned credit recheck against the current customer record.
  if (isCredit) {
    const check = evaluateOrderCredit(customer, order.totalAmount);
    const blocked =
      check.status === "ACCOUNT_RESTRICTED" ||
      check.status === "NOT_ENABLED" ||
      (check.status === "INSUFFICIENT" && !exception);
    if (blocked) {
      await Order.updateOne(
        { _id: order._id, status: order.status },
        {
          $set: {
            status: "ON_HOLD",
            "approval.heldReason": check.reason,
            "approval.heldAt": new Date(),
            "creditValidation.status": check.status,
            "creditValidation.availableCredit": check.availableCredit,
          },
        }
      );
      throw new CreditError(check.reason, 409, check.status);
    }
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
  let saleResult = null;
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

    const approvedAt = new Date();
    const fields = {
      status: "APPROVED",
      approval: {
        approvedBy,
        approvedAt,
        rejectionReason: null,
        heldReason: null,
        heldAt: null,
      },
      paymentMode,
    };
    if (isCredit) {
      customer = await Customer.findById(claimed.customerId);
      const before = getCreditProfile(customer);
      saleResult = await applyCreditSale({
        customer,
        order: claimed,
        recordedBy: approvedBy,
        exception,
      });
      const after = saleResult.applied
        ? saleResult.customer
        : await Customer.findById(claimed.customerId);
      customer = after;
      fields.paymentStatus = "UNPAID";
      fields.amountPaid = 0;
      fields.dueDate = addDays(approvedAt, before.paymentTermsDays);
      fields.creditApproval = {
        exception: Boolean(exception),
        reason: exception ? exception.reason : null,
        authorizedBy: exception ? approvedBy : null,
        authorizedAt: exception ? approvedAt : null,
        outstandingBefore: saleResult.applied
          ? Math.round((after.outstandingAmount - claimed.totalAmount) * 100) / 100
          : null,
        outstandingAfter: after.outstandingAmount,
        creditLimit: before.limit,
      };
      claimed.paymentStatus = fields.paymentStatus;
    } else {
      fields.paymentStatus = "PAID";
      fields.amountPaid = claimed.totalAmount;
      fields.dueDate = null;
    }
    Object.assign(claimed, fields);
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
    if (isCredit) {
      await rollbackCreditSale({ customerId: claimed.customerId, orderId: claimed._id });
    }
    const failure = await Order.findById(claimed._id);
    failure.status = "ON_HOLD";
    failure.approval = {
      approvedBy: null,
      approvedAt: null,
      rejectionReason: null,
      heldReason: error.message,
      heldAt: new Date(),
    };
    await failure.save();
    throw error;
  }

  // The approval is committed; a failed customer notification must not look
  // like a failed approval. It is marked FAILED and re-sent on a retry.
  let notificationFailed = false;
  try {
    await sendOrderStatusNotification(claimed, customer, "approval", dependencies);
  } catch (error) {
    notificationFailed = true;
    console.warn("Approval notification failed:", error.message);
  }
  return {
    order: (await Order.findById(claimed._id)) || claimed,
    approved: true,
    notificationFailed,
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
  // The rejection is committed; a failed notification is marked FAILED and
  // re-sent when the rejection is repeated.
  try {
    await sendOrderStatusNotification(order, customer, "rejection", dependencies);
  } catch (error) {
    console.warn("Rejection notification failed:", error.message);
  }
  return (await Order.findById(order._id)) || order;
}

module.exports = {
  OrderRequestError,
  OPEN_ORDER_STATUSES,
  buildOrderLines,
  initialOrderState,
  normalizePortalItems,
  createPortalOrder,
  cancelPendingOrder,
  generateOrderNumber,
  createValidatedOrder,
  updatePendingOrder,
  approveOrder,
  rejectOrder,
};
