const crypto = require("node:crypto");
const express = require("express");
const mongoose = require("mongoose");
const Customer = require("../models/Customer");
const Product = require("../models/Product");
const Order = require("../models/Order");
const Message = require("../models/Message");
const Conversation = require("../models/Conversation");
const {
  reindexProduct,
  reindexAllProducts,
  getProductPrice,
  getProductStock,
} = require("../services/productService");
const CreditTransaction = require("../models/CreditTransaction");
const MediaJob = require("../models/MediaJob");
const AuditLog = require("../models/AuditLog");
const { audit } = require("../services/auditService");
const { retryJob, workerStatus } = require("../services/mediaJobService");
const { readMedia } = require("../services/mediaStorage");
const { getAiConfig } = require("../services/aiServiceClient");
const { getBusinessSettings, updateBusinessSettings } = require("../services/settingsService");
const { generateInvoice } = require("../services/invoiceService");
const { listReminderCandidates, sendPaymentReminder, ReminderError } = require("../services/reminderService");
const reports = require("../services/reportService");
const {
  approveOrder,
  rejectOrder,
} = require("../services/orderService");
const {
  CreditError,
  recordPayment,
  recordAdjustment,
  reversePayment,
  ledgerBalance,
  buildAccountSummaries,
} = require("../services/creditService");

const router = express.Router();

function requireAdmin(req, res, next) {
  const configuredToken = process.env.ADMIN_API_TOKEN;
  if (!configuredToken) {
    return res.status(503).json({
      error: "Admin authentication is not configured.",
    });
  }
  const header = req.get("Authorization") || "";
  const expected = Buffer.from(`Bearer ${configuredToken}`);
  const received = Buffer.from(header);
  if (
    received.length !== expected.length ||
    !crypto.timingSafeEqual(received, expected)
  ) {
    return res.status(401).json({ error: "Invalid or missing admin token." });
  }
  return next();
}

router.use(requireAdmin);

function adminName(req) {
  const name = typeof req.body?.recordedBy === "string" ? req.body.recordedBy.trim() : "";
  return name ? name.slice(0, 80) : "Admin";
}

function sendCreditError(error, res, next) {
  if (error instanceof CreditError) {
    return res.status(error.status).json({ error: error.message, code: error.code });
  }
  return next(error);
}

// Lets the dashboard validate a token before storing it.
router.get("/session", (_req, res) => {
  res.json({ ok: true });
});

router.get("/dashboard", async (_req, res, next) => {
  try {
    const [
      totalOrders,
      pendingApprovals,
      approvedOrders,
      heldOrders,
      needsClarificationOrders,
      rejectedOrders,
      totalCustomers,
      recentMessages,
      recentOrders,
      revenue,
      stockProducts,
      activeConversations,
      recentConversations,
      allCustomers,
      recentPayments,
    ] = await Promise.all([
      Order.countDocuments(),
      Order.countDocuments({ status: "PENDING_APPROVAL" }),
      Order.countDocuments({ status: "APPROVED" }),
      Order.countDocuments({ status: "ON_HOLD" }),
      Order.countDocuments({ status: "NEEDS_CLARIFICATION" }),
      Order.countDocuments({ status: "REJECTED" }),
      Customer.countDocuments(),
      Message.find()
        .sort({ createdAt: -1 })
        .limit(10)
        .populate("customerId", "name whatsappPhone")
        .lean(),
      Order.find()
        .sort({ createdAt: -1 })
        .limit(10)
        .populate("customerId", "name whatsappPhone creditLimit outstandingAmount")
        .lean(),
      Order.aggregate([
        { $match: { status: "APPROVED" } },
        { $group: { _id: null, total: { $sum: "$totalAmount" } } },
      ]),
      Product.find({ isActive: true })
        .select("name unit stock stockQuantity reorderLevel")
        .lean(),
      Conversation.countDocuments({ status: "ACTIVE" }),
      Conversation.find()
        .sort({ lastActivityAt: -1 })
        .limit(10)
        .select("customerId state status lastActivityAt orderId")
        .populate("customerId", "name whatsappPhone")
        .lean(),
      Customer.find().lean(),
      CreditTransaction.find({ type: "PAYMENT" })
        .sort({ createdAt: -1 })
        .limit(5)
        .populate("customerId", "name whatsappPhone")
        .select("-idempotencyKey -referenceKey")
        .lean(),
    ]);
    const accountSummaries = await buildAccountSummaries(allCustomers);
    const creditRows = [...accountSummaries.values()];
    const lowStockProducts = stockProducts
      .map((product) => ({
        _id: product._id,
        name: product.name,
        unit: product.unit,
        stock: getProductStock(product),
        reorderLevel: Number(product.reorderLevel || 0),
      }))
      .filter((product) => product.stock <= product.reorderLevel)
      .sort((left, right) => left.stock - right.stock);
    res.json({
      totalOrders,
      pendingApprovals,
      approvedOrders,
      heldOrders,
      needsClarificationOrders,
      rejectedOrders,
      totalCustomers,
      approvedRevenue: revenue[0] ? revenue[0].total : 0,
      lowStockProducts,
      totalReceivables:
        Math.round(creditRows.reduce((sum, row) => sum + row.outstandingAmount, 0) * 100) / 100,
      overdueAmount:
        Math.round(creditRows.reduce((sum, row) => sum + row.overdueAmount, 0) * 100) / 100,
      overdueAccounts: creditRows.filter((row) => row.isOverdue).length,
      recentPayments,
      activeConversations,
      recentConversations,
      recentMessages,
      recentOrders,
      salesSeries: await reports.dailySales(14),
      statusCounts: await reports.orderStatusCounts(),
      mediaNeedsReview: await MediaJob.countDocuments({ status: { $in: ["NEEDS_REVIEW", "FAILED"] } }),
      mediaInProgress: await MediaJob.countDocuments({ status: { $in: ["QUEUED", "PROCESSING"] } }),
    });
  } catch (error) {
    next(error);
  }
});

router.get("/products", async (_req, res, next) => {
  try {
    const products = await Product.find().sort({ name: 1 }).lean();
    res.json(
      products.map((product) => ({
        ...product,
        productCode: product.productCode || product.sku || null,
        price: getProductPrice(product),
        stock: getProductStock(product),
      }))
    );
  } catch (error) {
    next(error);
  }
});

router.post("/products", async (req, res, next) => {
  try {
    const body = req.body || {};
    if (!body.name || !body.unit) {
      return res.status(400).json({ error: "Name and unit are required." });
    }
    const price = Number(body.price ?? body.unitPrice);
    const stock = Number(body.stock ?? body.stockQuantity ?? 0);
    const reorderLevel = Number(body.reorderLevel ?? 0);
    if (
      !Number.isFinite(price) ||
      price < 0 ||
      !Number.isFinite(stock) ||
      stock < 0 ||
      !Number.isFinite(reorderLevel) ||
      reorderLevel < 0
    ) {
      return res.status(400).json({
        error: "Price, stock, and reorder level must be valid numbers.",
      });
    }
    let product = await Product.create({
      name: body.name,
      productCode: body.productCode || body.sku || undefined,
      sku: body.sku || body.productCode || undefined,
      aliases: Array.isArray(body.aliases) ? body.aliases : [],
      multilingualAliases: Array.isArray(body.multilingualAliases)
        ? body.multilingualAliases
        : [],
      description: body.description || "",
      brand: body.brand || "",
      category: body.category || "",
      variant: body.variant || "",
      packSize: body.packSize ?? null,
      unit: body.unit,
      price,
      unitPrice: price,
      stock,
      stockQuantity: stock,
      reorderLevel,
      isActive: body.isActive !== false,
    });
    if (product.isActive) {
      try {
        await reindexProduct(product._id);
      } catch (error) {
        console.warn("New product embedding is pending retry.", {
          productId: String(product._id),
          error: error instanceof Error ? error.name : "UnknownError",
        });
      }
    }
    product = (await Product.findById(product._id)) || product;
    await audit("PRODUCT_CREATED", {
      actor: adminName(req),
      entityType: "Product",
      entityId: product._id,
      summary: `Product ${product.name} created at ${price} with stock ${stock}`,
      details: { price, stock },
    });
    res.status(201).json(product);
  } catch (error) {
    if (error && error.code === 11000) {
      return res.status(409).json({ error: "Product code or SKU already exists." });
    }
    next(error);
  }
});

router.put("/products/:id", async (req, res, next) => {
  try {
    const body = req.body || {};
    const updates = {};
    for (const field of [
      "name",
      "description",
      "brand",
      "category",
      "variant",
      "packSize",
      "unit",
      "isActive",
    ]) {
      if (body[field] !== undefined) updates[field] = body[field];
    }
    if (body.aliases !== undefined) updates.aliases = body.aliases;
    if (body.multilingualAliases !== undefined) {
      updates.multilingualAliases = body.multilingualAliases;
    }
    if (body.productCode !== undefined || body.sku !== undefined) {
      updates.productCode = body.productCode || body.sku;
      updates.sku = body.sku || body.productCode;
    }
    if (body.price !== undefined || body.unitPrice !== undefined) {
      const price = Number(body.price ?? body.unitPrice);
      if (!Number.isFinite(price) || price < 0) {
        return res.status(400).json({ error: "Price must be a valid number." });
      }
      updates.price = price;
      updates.unitPrice = price;
    }
    if (body.stock !== undefined || body.stockQuantity !== undefined) {
      const stock = Number(body.stock ?? body.stockQuantity);
      if (!Number.isFinite(stock) || stock < 0) {
        return res.status(400).json({ error: "Stock must be a valid number." });
      }
      updates.stock = stock;
      updates.stockQuantity = stock;
    }
    if (body.reorderLevel !== undefined) {
      const reorderLevel = Number(body.reorderLevel);
      if (!Number.isFinite(reorderLevel) || reorderLevel < 0) {
        return res.status(400).json({ error: "Reorder level must be a valid number." });
      }
      updates.reorderLevel = reorderLevel;
    }

    const before = await Product.findById(req.params.id).lean();
    let product = await Product.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );
    if (!product) return res.status(404).json({ error: "Product not found." });
    const changes = {};
    for (const field of ["price", "stock", "isActive", "name", "unit", "reorderLevel"]) {
      if (updates[field] !== undefined && before && before[field] !== updates[field]) {
        changes[field] = { from: before[field] ?? null, to: updates[field] };
      }
    }
    if (Object.keys(changes).length) {
      await audit(
        changes.price ? "PRODUCT_PRICE_CHANGED" : changes.stock ? "STOCK_ADJUSTED" : "PRODUCT_UPDATED",
        {
          actor: adminName(req),
          entityType: "Product",
          entityId: product._id,
          summary: `${product.name}: ${Object.entries(changes)
            .map(([field, change]) => `${field} ${change.from} -> ${change.to}`)
            .join(", ")}`,
          details: changes,
        }
      );
    }
    if (product.isActive) {
      try {
        await reindexProduct(product._id);
      } catch (error) {
        console.warn("Updated product embedding is pending retry.", {
          productId: String(product._id),
          error: error instanceof Error ? error.name : "UnknownError",
        });
      }
    }
    product = (await Product.findById(product._id)) || product;
    res.json(product);
  } catch (error) {
    if (error && error.code === 11000) {
      return res.status(409).json({ error: "Product code or SKU already exists." });
    }
    next(error);
  }
});

router.post("/products/:id/reindex", async (req, res, next) => {
  try {
    res.json(await reindexProduct(req.params.id));
  } catch (error) {
    if (error.message === "Product not found.") {
      return res.status(404).json({ error: error.message });
    }
    next(error);
  }
});

router.post("/products/reindex", async (_req, res, next) => {
  try {
    res.json({ results: await reindexAllProducts() });
  } catch (error) {
    next(error);
  }
});

router.get("/orders", async (req, res, next) => {
  try {
    const filter = {};
    if (req.query.status) filter.status = req.query.status;
    const orders = await Order.find(filter)
      .populate("customerId", "name whatsappPhone creditLimit outstandingAmount")
      .populate("conversationId")
      .sort({ createdAt: -1 })
      .lean();
    res.json(orders);
  } catch (error) {
    next(error);
  }
});

router.get("/orders/:id", async (req, res, next) => {
  try {
    const order = await Order.findById(req.params.id)
      .populate("customerId", "name whatsappPhone creditLimit outstandingAmount")
      .populate("conversationId")
      .populate("items.productId", "name productCode sku unit packSize isActive");
    if (!order) return res.status(404).json({ error: "Order not found." });
    res.json(order);
  } catch (error) {
    next(error);
  }
});

router.post("/orders/:id/approve", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid order ID." });
    }
    const approver =
      typeof req.body?.approvedBy === "string" && req.body.approvedBy.trim()
        ? req.body.approvedBy.trim()
        : "Admin";
    const options = {};
    if (req.body?.paymentMode !== undefined) options.paymentMode = req.body.paymentMode;
    if (req.body?.creditException) options.creditException = req.body.creditException;
    const result = await approveOrder(req.params.id, approver, {}, options);
    if (result.approved) {
      await audit("ORDER_APPROVED", {
        actor: approver,
        entityType: "Order",
        entityId: result.order._id,
        summary: `Order ${result.order.orderNumber} approved as ${result.order.paymentMode}${
          result.order.creditApproval?.exception ? " with an over-limit exception" : ""
        }`,
        details: {
          totalAmount: result.order.totalAmount,
          paymentMode: result.order.paymentMode,
          exceptionReason: result.order.creditApproval?.reason || null,
        },
      });
    }
    res.json(result);
  } catch (error) {
    if (error instanceof CreditError) return sendCreditError(error, res, next);
    if (error.message === "Order not found." || /Customer not found/.test(error.message)) {
      return res.status(404).json({ error: error.message });
    }
    if (/cannot be approved|Insufficient stock|Insufficient customer credit/.test(error.message)) {
      return res.status(409).json({ error: error.message });
    }
    next(error);
  }
});

router.post("/orders/:id/reject", async (req, res, next) => {
  try {
    const order = await rejectOrder(
      req.params.id,
      req.body?.rejectionReason
    );
    await audit("ORDER_REJECTED", {
      actor: adminName(req),
      entityType: "Order",
      entityId: order._id,
      summary: `Order ${order.orderNumber} rejected: ${order.approval?.rejectionReason || ""}`,
    });
    res.json(order);
  } catch (error) {
    if (error.message === "Order not found.") {
      return res.status(404).json({ error: error.message });
    }
    if (/rejection reason is required/.test(error.message)) {
      return res.status(400).json({ error: error.message });
    }
    if (/cannot be rejected/.test(error.message)) {
      return res.status(409).json({ error: error.message });
    }
    next(error);
  }
});

router.post("/orders/:id/hold", async (req, res, next) => {
  try {
    const reason =
      typeof req.body?.reason === "string" && req.body.reason.trim()
        ? req.body.reason.trim()
        : "Put on hold by admin";
    const order = await Order.findOneAndUpdate(
      { _id: req.params.id, status: { $in: ["PENDING_APPROVAL", "ON_HOLD"] } },
      {
        $set: {
          status: "ON_HOLD",
          "approval.heldReason": reason,
          "approval.heldAt": new Date(),
        },
      },
      { new: true }
    );
    if (!order) return res.status(409).json({ error: "Order cannot be put on hold." });
    res.json(order);
  } catch (error) {
    next(error);
  }
});

async function withSummaries(customers) {
  const summaries = await buildAccountSummaries(customers);
  return customers.map((customer) => ({
    ...customer,
    credit: summaries.get(String(customer._id)),
  }));
}

router.get("/customers", async (_req, res, next) => {
  try {
    const customers = await Customer.find().sort({ createdAt: -1 }).lean();
    res.json(await withSummaries(customers));
  } catch (error) {
    next(error);
  }
});

router.get("/customers/:id/orders", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid customer ID." });
    }
    res.json(await Order.find({ customerId: req.params.id }).sort({ createdAt: -1 }).limit(100).lean());
  } catch (error) {
    next(error);
  }
});

router.get("/customers/:id/ledger", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid customer ID." });
    }
    const customer = await Customer.findById(req.params.id).lean();
    if (!customer) return res.status(404).json({ error: "Customer not found." });
    const entries = await CreditTransaction.find({ customerId: customer._id })
      .sort({ createdAt: -1 })
      .limit(500)
      .select("-idempotencyKey -referenceKey")
      .lean();
    const summary = (await buildAccountSummaries([customer])).get(String(customer._id));
    const ledgerTotal = await ledgerBalance(customer._id);
    res.json({
      customer,
      summary,
      ledgerBalance: ledgerTotal,
      balanceMatchesLedger: Math.abs(ledgerTotal - Number(customer.outstandingAmount || 0)) < 0.01,
      entries,
    });
  } catch (error) {
    next(error);
  }
});

router.post("/customers/:id/payments", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid customer ID." });
    }
    const result = await recordPayment({
      customerId: req.params.id,
      amount: req.body?.amount,
      method: req.body?.method,
      reference: req.body?.reference,
      paymentDate: req.body?.paymentDate,
      notes: req.body?.notes,
      recordedBy: adminName(req),
      idempotencyKey: req.body?.idempotencyKey,
    });
    if (!result.duplicate) {
      await audit("PAYMENT_RECORDED", {
        actor: adminName(req),
        entityType: "Customer",
        entityId: req.params.id,
        summary: `Payment of INR ${result.entry.amount} by ${result.entry.paymentMethod}${result.entry.reference ? ` (${result.entry.reference})` : ""}`,
        details: { transactionId: result.entry._id, balanceAfter: result.entry.balanceAfter },
      });
    }
    res.status(result.duplicate ? 200 : 201).json(result);
  } catch (error) {
    sendCreditError(error, res, next);
  }
});

router.post("/customers/:id/adjustments", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid customer ID." });
    }
    const result = await recordAdjustment({
      customerId: req.params.id,
      amount: req.body?.amount,
      direction: req.body?.direction,
      reason: req.body?.reason,
      recordedBy: adminName(req),
      idempotencyKey: req.body?.idempotencyKey,
    });
    if (!result.duplicate) {
      await audit("CREDIT_ADJUSTMENT", {
        actor: adminName(req),
        entityType: "Customer",
        entityId: req.params.id,
        summary: `Balance ${String(req.body?.direction).toLowerCase()} of INR ${result.entry.amount}: ${result.entry.notes}`,
        details: { transactionId: result.entry._id, balanceAfter: result.entry.balanceAfter },
      });
    }
    res.status(result.duplicate ? 200 : 201).json(result);
  } catch (error) {
    sendCreditError(error, res, next);
  }
});

router.post("/ledger/:id/reverse", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid transaction ID." });
    }
    const result = await reversePayment({
      transactionId: req.params.id,
      reason: req.body?.reason,
      recordedBy: adminName(req),
    });
    await audit("PAYMENT_REVERSED", {
      actor: adminName(req),
      entityType: "Customer",
      entityId: result.reversed.customerId,
      summary: `Payment of INR ${result.reversed.amount} reversed: ${result.reversed.reversalReason}`,
      details: { transactionId: result.reversed._id },
    });
    res.status(201).json(result);
  } catch (error) {
    sendCreditError(error, res, next);
  }
});

router.get("/credit/summary", async (_req, res, next) => {
  try {
    const customers = await Customer.find().lean();
    const summaries = await buildAccountSummaries(customers);
    const rows = customers.map((customer) => ({ customer, credit: summaries.get(String(customer._id)) }));
    const enabled = rows.filter((row) => row.credit.creditEnabled);
    const totalReceivables = rows.reduce((sum, row) => sum + row.credit.outstandingAmount, 0);
    const totalLimit = enabled.reduce((sum, row) => sum + row.credit.creditLimit, 0);
    const enabledOutstanding = enabled.reduce((sum, row) => sum + row.credit.outstandingAmount, 0);
    const recentPayments = await CreditTransaction.find({ type: "PAYMENT" })
      .sort({ createdAt: -1 })
      .limit(20)
      .populate("customerId", "name whatsappPhone")
      .select("-idempotencyKey -referenceKey")
      .lean();
    res.json({
      totalReceivables: Math.round(totalReceivables * 100) / 100,
      totalAvailableCredit: Math.round(enabled.reduce((sum, row) => sum + row.credit.availableCredit, 0) * 100) / 100,
      totalCreditLimit: totalLimit,
      creditUtilizationPercent: totalLimit > 0 ? Math.round((enabledOutstanding / totalLimit) * 10000) / 100 : 0,
      customersWithBalance: rows
        .filter((row) => row.credit.outstandingAmount > 0.005)
        .map((row) => ({
          _id: row.customer._id,
          name: row.customer.name,
          whatsappPhone: row.customer.whatsappPhone,
          ...row.credit,
        }))
        .sort((left, right) => right.outstandingAmount - left.outstandingAmount),
      overdueAccounts: rows
        .filter((row) => row.credit.isOverdue)
        .map((row) => ({
          _id: row.customer._id,
          name: row.customer.name,
          whatsappPhone: row.customer.whatsappPhone,
          ...row.credit,
        })),
      overdueAmount: Math.round(rows.reduce((sum, row) => sum + row.credit.overdueAmount, 0) * 100) / 100,
      recentPayments,
    });
  } catch (error) {
    next(error);
  }
});

router.get("/conversations", async (_req, res, next) => {
  try {
    const customerIds = await Message.distinct("customerId", { customerId: { $ne: null } });
    const groups = [];
    for (const customerId of customerIds.slice(0, 500)) {
      const [lastAt, count] = await Promise.all([
        Message.findOne({ customerId }).sort({ createdAt: -1 }).select("createdAt").lean(),
        Message.countDocuments({ customerId }),
      ]);
      if (lastAt) groups.push({ _id: customerId, lastAt: lastAt.createdAt, count });
    }
    groups.sort((left, right) => right.lastAt - left.lastAt);
    groups.splice(200);
    const customers = await Customer.find({ _id: { $in: groups.map((group) => group._id) } })
      .select("name whatsappPhone")
      .lean();
    const byId = new Map(customers.map((customer) => [String(customer._id), customer]));
    const result = [];
    for (const group of groups) {
      const customer = byId.get(String(group._id));
      if (!customer) continue;
      const [last, latestOrder, active] = await Promise.all([
        Message.findOne({ customerId: group._id }).sort({ createdAt: -1 }).select("text type direction createdAt").lean(),
        Order.findOne({ customerId: group._id }).sort({ createdAt: -1 }).select("orderNumber status totalAmount").lean(),
        Conversation.findOne({ customerId: group._id, status: "ACTIVE" })
          .select("state draftItems confirmationRequired confirmationSource pendingClarification orderId")
          .lean(),
      ]);
      result.push({
        customer,
        messageCount: group.count,
        lastActivityAt: group.lastAt,
        lastMessage: last,
        latestOrder,
        conversationState: active ? active.state : null,
        awaitingConfirmation: Boolean(active && active.pendingClarification?.kind === "CONFIRM_ORDER"),
        pendingClarification: active?.pendingClarification?.kind || null,
        draftItems: active
          ? (active.draftItems || []).map((item) => ({
              requestedName: item.requestedName,
              quantity: item.quantity,
              unit: item.unit,
              matchedProduct: item.selectedProductId
                ? (item.candidates || []).find((c) => String(c.productId) === String(item.selectedProductId))?.productName || "Matched"
                : null,
            }))
          : [],
      });
    }
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.get("/customers/:id/messages", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid customer ID." });
    }
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 100, 1), 500);
    const messages = await Message.find({ customerId: req.params.id })
      .sort({ createdAt: -1 })
      .limit(limit)
      .select(
        "direction type text caption conversationId createdAt deliveryStatus extractedText extractionSource extractionLanguage mediaJobId mimeType processingStatus"
      )
      .lean();
    const jobIds = messages.map((message) => message.mediaJobId).filter(Boolean);
    const messageIds = messages.filter((message) => message.type !== "text").map((message) => message._id);
    const jobs = await MediaJob.find({
      $or: [{ _id: { $in: jobIds } }, { messageId: { $in: messageIds } }],
    }).lean();
    const jobsByMessage = new Map(jobs.map((job) => [String(job.messageId), publicJob(job)]));
    res.json(
      messages.reverse().map((message) => ({
        ...message,
        mediaJob: jobsByMessage.get(String(message._id)) || null,
      }))
    );
  } catch (error) {
    next(error);
  }
});

// Updates the credit profile. The outstanding balance is not editable here:
// it only changes through ledger entries (sales, payments, adjustments).
router.put("/customers/:id/credit", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid customer ID." });
    }
    const body = req.body || {};
    const updates = {};
    if (body.creditLimit !== undefined) {
      const creditLimit = Number(body.creditLimit);
      if (!Number.isFinite(creditLimit) || creditLimit < 0) {
        return res.status(400).json({ error: "Credit limit must be non-negative." });
      }
      updates.creditLimit = creditLimit;
    }
    if (body.creditEnabled !== undefined) {
      if (typeof body.creditEnabled !== "boolean") {
        return res.status(400).json({ error: "creditEnabled must be true or false." });
      }
      updates.creditEnabled = body.creditEnabled;
    }
    if (body.paymentTermsDays !== undefined) {
      const days = Number(body.paymentTermsDays);
      if (!Number.isInteger(days) || days < 0 || days > 365) {
        return res.status(400).json({ error: "Payment terms must be 0 to 365 days." });
      }
      updates.paymentTermsDays = days;
    }
    if (body.accountStatus !== undefined) {
      if (!["ACTIVE", "SUSPENDED", "BLOCKED"].includes(body.accountStatus)) {
        return res.status(400).json({ error: "Invalid account status." });
      }
      updates.accountStatus = body.accountStatus;
    }
    if (!Object.keys(updates).length) {
      return res.status(400).json({ error: "No credit profile fields supplied." });
    }
    const before = await Customer.findById(req.params.id).lean();
    const updated = await Customer.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );
    if (!updated) return res.status(404).json({ error: "Customer not found." });
    const changes = Object.fromEntries(
      Object.entries(updates)
        .filter(([field, value]) => before && before[field] !== value)
        .map(([field, value]) => [field, { from: before[field] ?? null, to: value }])
    );
    if (Object.keys(changes).length) {
      await audit("CREDIT_PROFILE_CHANGED", {
        actor: adminName(req),
        entityType: "Customer",
        entityId: updated._id,
        summary: `Credit profile changed: ${Object.entries(changes).map(([f, c]) => `${f} ${c.from} -> ${c.to}`).join(", ")}`,
        details: changes,
      });
    }
    res.json((await withSummaries([updated.toObject()]))[0]);
  } catch (error) {
    next(error);
  }
});

// ------------------------------------------------------------ media jobs

function publicJob(job) {
  return {
    _id: job._id,
    messageId: job.messageId,
    status: job.status,
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
    source: job.source,
    lastErrorCode: job.lastErrorCode,
    lastError: job.lastError,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    completedAt: job.completedAt,
    customerPhone: job.customerPhone,
    history: (job.history || []).slice(-10),
    attachments: (job.attachments || []).map((attachment) => ({
      index: attachment.index,
      kind: attachment.kind,
      contentType: attachment.contentType || attachment.declaredContentType,
      fileSize: attachment.fileSize,
      status: attachment.status,
      available: Boolean(attachment.storageName),
      purgedAt: attachment.purgedAt,
      errorCode: attachment.errorCode,
      errorMessage: attachment.errorMessage,
      extraction: attachment.extraction
        ? {
            text: attachment.extraction.text,
            method: attachment.extraction.method,
            language: attachment.extraction.language,
            pages: attachment.extraction.pages,
            quality: attachment.extraction.quality,
            warnings: attachment.extraction.warnings,
            reused: Boolean(attachment.extraction.reusedFromJobId),
            usage: attachment.extraction.usage,
          }
        : null,
    })),
  };
}

router.get("/media-jobs", async (req, res, next) => {
  try {
    const filter = {};
    if (typeof req.query.status === "string" && req.query.status) {
      filter.status = { $in: req.query.status.split(",").slice(0, 6) };
    }
    const jobs = await MediaJob.find(filter).sort({ createdAt: -1 }).limit(100).lean();
    const phones = [...new Set(jobs.map((job) => job.customerPhone).filter(Boolean))];
    const customers = await Customer.find({ whatsappPhone: { $in: phones } }).select("name whatsappPhone").lean();
    const byPhone = new Map(customers.map((customer) => [customer.whatsappPhone, customer]));
    res.json(jobs.map((job) => ({ ...publicJob(job), customer: byPhone.get(job.customerPhone) || null })));
  } catch (error) {
    next(error);
  }
});

router.post("/media-jobs/:id/retry", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "Invalid job ID." });
    const job = await retryJob(req.params.id);
    if (!job) return res.status(404).json({ error: "Media job not found." });
    await audit("MEDIA_JOB_RETRIED", { actor: adminName(req), entityType: "MediaJob", entityId: job._id, summary: "Media job requeued" });
    res.json(publicJob(job.toObject()));
  } catch (error) {
    if (/can be retried/.test(error.message)) return res.status(409).json({ error: error.message });
    next(error);
  }
});

// Streams stored media to the authenticated dashboard (never the Twilio URL).
router.get("/media-jobs/:id/attachments/:index", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "Invalid job ID." });
    const job = await MediaJob.findById(req.params.id).lean();
    const attachment = job && job.attachments.find((item) => String(item.index) === String(req.params.index));
    if (!attachment) return res.status(404).json({ error: "Attachment not found." });
    if (!attachment.storageName) return res.status(410).json({ error: "This file was removed by the retention policy." });
    const data = await readMedia(attachment.storageName);
    res.set({
      "Content-Type": attachment.contentType || "application/octet-stream",
      "Content-Disposition": "inline",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
      "Content-Security-Policy": "sandbox",
    });
    res.send(data);
  } catch (error) {
    if (error && error.code === "ENOENT") return res.status(410).json({ error: "The stored file is missing." });
    next(error);
  }
});

// ------------------------------------------------------------ system, settings, audit

router.get("/system/status", async (_req, res, next) => {
  try {
    let ai = null;
    let aiError = null;
    try {
      ai = await getAiConfig();
    } catch (error) {
      aiError = error.message;
    }
    res.json({
      ai,
      aiError,
      worker: workerStatus(),
      whatsapp: {
        provider: "Twilio",
        configured: Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN),
        sandboxMode: process.env.TWILIO_SANDBOX_TEST_MODE === "1",
        reminderTemplateConfigured: Boolean(process.env.TWILIO_REMINDER_CONTENT_SID),
      },
      textOrderConfirmation: process.env.REQUIRE_TEXT_ORDER_CONFIRMATION === "1",
      auth: { mode: "Single admin API token", rolesEnabled: false },
    });
  } catch (error) {
    next(error);
  }
});

router.get("/settings", async (_req, res, next) => {
  try {
    res.json(await getBusinessSettings());
  } catch (error) {
    next(error);
  }
});

router.put("/settings", async (req, res, next) => {
  try {
    const updated = await updateBusinessSettings(req.body || {});
    await audit("SETTINGS_CHANGED", { actor: adminName(req), entityType: "Setting", entityId: "business", summary: "Business settings updated" });
    res.json(updated);
  } catch (error) {
    if (error && error.name === "ValidationError") return res.status(400).json({ error: "One or more settings are invalid." });
    next(error);
  }
});

router.get("/audit", async (req, res, next) => {
  try {
    const filter = {};
    if (typeof req.query.entityId === "string" && req.query.entityId) filter.entityId = req.query.entityId;
    if (typeof req.query.action === "string" && req.query.action) filter.action = req.query.action;
    res.json(await AuditLog.find(filter).sort({ createdAt: -1 }).limit(200).lean());
  } catch (error) {
    next(error);
  }
});

// ------------------------------------------------------------ invoices, reminders, reports

router.get("/orders/:id/invoice.pdf", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "Invalid order ID." });
    const { pdf, invoiceNumber } = await generateInvoice(req.params.id);
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${invoiceNumber}.pdf"`,
      "Cache-Control": "private, no-store",
    });
    res.send(pdf);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    next(error);
  }
});

router.get("/reminders", async (_req, res, next) => {
  try {
    res.json(await listReminderCandidates());
  } catch (error) {
    next(error);
  }
});

router.post("/customers/:id/reminder", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "Invalid customer ID." });
    res.status(201).json(await sendPaymentReminder(req.params.id, { actor: adminName(req) }));
  } catch (error) {
    if (error instanceof ReminderError) return res.status(error.status).json({ error: error.message });
    next(error);
  }
});

router.get("/reports/:name", async (req, res, next) => {
  try {
    const result = await reports.runReport(req.params.name, req.query);
    if (!result) return res.status(404).json({ error: "Unknown report." });
    res.json(result);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    next(error);
  }
});

module.exports = router;
