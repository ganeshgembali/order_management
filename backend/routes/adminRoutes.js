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
  needsSearchRefresh,
  productSearchSummary,
  getProductPrice,
  getProductStock,
  normalizeText,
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
const { resolveDraftItem, ReviewError } = require("../services/matchReviewService");
const portalAuth = require("../services/portalAuthService");
const CustomerAccount = require("../models/CustomerAccount");
const { cancelPendingOrder, OrderRequestError } = require("../services/orderService");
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

const { requireAdminSession } = require("../services/authService");

const router = express.Router();

router.use(requireAdminSession);

// Who did it, for Activity History and ledger entries: the signed-in admin's
// email. A display name sent by the dashboard is shown next to it, never
// instead of it.
function adminName(req, displayName = req.body?.recordedBy) {
  const name = typeof displayName === "string" ? displayName.trim().slice(0, 40) : "";
  const email = req.admin && !req.admin.legacy && req.admin.email ? String(req.admin.email) : "";
  if (email) return (name && name.toLowerCase() !== email ? `${name} (${email})` : email).slice(0, 80);
  return name || "Admin";
}

function sendCreditError(error, res, next) {
  if (error instanceof CreditError) {
    return res.status(error.status).json({ error: error.message, code: error.code });
  }
  return next(error);
}

// Lets the dashboard validate a token before storing it.
router.get("/session", (req, res) => {
  res.json({ ok: true, email: req.admin?.email || null, expiresAt: req.admin?.expiresAt || null });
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
      ordersBySource: Object.entries(
        (await Order.aggregate([{ $group: { _id: "$source", count: { $sum: 1 } } }])).reduce((totals, row) => {
          const source = row._id || "WHATSAPP";
          totals[source] = (totals[source] || 0) + row.count;
          return totals;
        }, {})
      ).map(([source, count]) => ({ source, count })),
      openCustomerRequests: await Order.countDocuments({ "customerRequest.status": "OPEN" }),
      mediaNeedsReview: await MediaJob.countDocuments({ status: { $in: ["NEEDS_REVIEW", "FAILED"] } }),
      mediaInProgress: await MediaJob.countDocuments({ status: { $in: ["QUEUED", "PROCESSING"] } }),
      productSearch: await productSearchSummary(),
      // Open conversations with a requested product that still needs a decision.
      productsNeedingReview: (
        await Conversation.find({ status: "ACTIVE" })
          .select("draftItems.matchStatus draftItems.selectedProductId")
          .lean()
      ).filter((conversation) =>
        (conversation.draftItems || []).some(
          (item) => !item.selectedProductId && ["NO_MATCH", "AMBIGUOUS", "MISMATCH"].includes(item.matchStatus)
        )
      ).length,
    });
  } catch (error) {
    next(error);
  }
});

function brandLooksInconsistent(product) {
  const brand = normalizeText(product.brand);
  if (!brand) return false;
  const names = [product.name, ...(product.aliases || [])].map((value) => ` ${normalizeText(value)} `);
  return !names.some((value) => value.includes(` ${brand} `) || value.includes(` ${brand.split(" ")[0]} `));
}

// Other names customers use: trimmed, de-duplicated, at most 30 of 80 chars.
function cleanAliases(value) {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  const seen = new Set();
  const result = [];
  for (const entry of list) {
    const alias = String(entry || "").replace(/\s+/g, " ").trim().slice(0, 80);
    const key = alias.toLowerCase();
    if (alias && !seen.has(key)) {
      seen.add(key);
      result.push(alias);
    }
  }
  return result.slice(0, 30);
}

router.get("/products", async (_req, res, next) => {
  try {
    const products = await Product.find()
      .select("+embedding +embeddingSourceHash")
      .sort({ name: 1 })
      .lean();
    res.json(
      products.map(({ embedding, embeddingSourceHash, ...product }) => ({
        ...product,
        productCode: product.productCode || product.sku || null,
        price: getProductPrice(product),
        stock: getProductStock(product),
        // The brand field decides brand matching. When the name or other
        // names show a different word, customers who write that word are
        // asked to choose, so the admin is told to check the brand.
        brandWarning: brandLooksInconsistent(product),
        // Plain status for the admin: customers can always find a product by
        // name; READY means meaning-based search is up to date too.
        searchStatus:
          product.isActive === false
            ? "NOT_LISTED"
            : !needsSearchRefresh({ ...product, embedding, embeddingSourceHash })
              ? "READY"
              : product.embeddingStatus === "FAILED"
                ? "FAILED"
                : "UPDATING",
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
        error: "Price, stock and low-stock alert level must be zero or more.",
      });
    }
    let product = await Product.create({
      name: body.name,
      productCode: body.productCode || body.sku || undefined,
      sku: body.sku || body.productCode || undefined,
      aliases: cleanAliases(body.aliases),
      multilingualAliases: cleanAliases(body.multilingualAliases),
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
        await reindexProduct(product._id, { attempts: 1 });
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
      return res.status(409).json({ error: "Another product already uses this product code." });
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
    if (body.aliases !== undefined) updates.aliases = cleanAliases(body.aliases);
    if (body.multilingualAliases !== undefined) {
      updates.multilingualAliases = cleanAliases(body.multilingualAliases);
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
        return res.status(400).json({ error: "Low-stock alert level must be zero or more." });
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
        await reindexProduct(product._id, { attempts: 1 });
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
      return res.status(409).json({ error: "Another product already uses this product code." });
    }
    next(error);
  }
});

router.post("/products/:id/reindex", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid product ID." });
    }
    res.json(await reindexProduct(req.params.id));
  } catch (error) {
    if (error.message === "Product not found.") {
      return res.status(404).json({ error: error.message });
    }
    if (error.message === "Embedding generation failed after retries.") {
      // The AI service could not be reached; the background refresh retries.
      return res.status(502).json({
        error: "Product search could not be refreshed right now. Customers can still find this product by name, and it will be retried automatically.",
      });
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
    if (typeof req.query.status === "string" && req.query.status) filter.status = req.query.status;
    if (typeof req.query.source === "string" && ["WHATSAPP", "CLIENT_PORTAL", "ADMIN"].includes(req.query.source)) {
      filter.source = req.query.source === "WHATSAPP" ? { $in: ["WHATSAPP", null] } : req.query.source;
    }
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
    const approver = adminName(req, req.body?.approvedBy);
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

// The admin's answer to a customer's portal request to cancel or change an
// unapproved order: cancel it, or mark the request handled (the order stays).
router.post("/orders/:id/customer-request/resolve", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "Invalid order ID." });
    const action = req.body?.action;
    const note = typeof req.body?.note === "string" && req.body.note.trim() ? req.body.note.trim().slice(0, 500) : null;
    const actor = adminName(req);
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found." });
    if (!order.customerRequest || order.customerRequest.status !== "OPEN") {
      return res.status(409).json({ error: "There is no open customer request on this order." });
    }
    if (action === "CANCEL_ORDER") {
      const cancelled = await cancelPendingOrder(order._id, { by: actor, note });
      await audit("ORDER_CANCELLED", {
        actor,
        entityType: "Order",
        entityId: order._id,
        summary: `Order ${order.orderNumber} cancelled at the customer's request${note ? `: ${note}` : ""}`,
      });
      return res.json(cancelled);
    }
    if (action !== "MARK_HANDLED" && action !== "DECLINE") {
      return res.status(400).json({ error: "Choose an action." });
    }
    const updated = await Order.findOneAndUpdate(
      { _id: order._id, "customerRequest.status": "OPEN" },
      {
        $set: {
          "customerRequest.status": action === "DECLINE" ? "DECLINED" : "DONE",
          "customerRequest.resolvedAt": new Date(),
          "customerRequest.resolvedBy": actor,
          "customerRequest.resolutionNote": note,
        },
      },
      { new: true }
    );
    if (!updated) return res.status(409).json({ error: "There is no open customer request on this order." });
    await audit("CUSTOMER_REQUEST_HANDLED", {
      actor,
      entityType: "Order",
      entityId: order._id,
      summary: `Customer request on ${order.orderNumber} ${action === "DECLINE" ? "declined" : "marked as handled"}${note ? `: ${note}` : ""}`,
    });
    return res.json(updated);
  } catch (error) {
    if (error instanceof OrderRequestError) return res.status(error.status).json({ error: error.message });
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
    const accounts = await CustomerAccount.find({ customerId: { $in: customers.map((customer) => customer._id) } })
      .select("customerId status lastLoginAt")
      .lean();
    const access = new Map(accounts.map((account) => [String(account.customerId), account]));
    const rows = await withSummaries(customers);
    res.json(
      rows.map((row) => {
        const account = access.get(String(row._id));
        return { ...row, portal: account ? { status: account.status, lastLoginAt: account.lastLoginAt } : { status: "NOT_INVITED" } };
      })
    );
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

// What the admin needs to review one requested line: what the customer said,
// what matching decided and why, and the closest catalogue products.
function draftItemReview(item, index) {
  const selected = item.selectedProductId
    ? (item.candidates || []).find((c) => String(c.productId) === String(item.selectedProductId))
    : null;
  return {
    index,
    requestedName: item.requestedName,
    sourceText: item.sourceText || null,
    quantity: item.quantity,
    unit: item.unit,
    brand: item.brand || null,
    packSize: item.packSize ?? null,
    selectedProductId: item.selectedProductId || null,
    matchedProduct: item.selectedProductId ? selected?.productName || "Matched" : null,
    matchStatus: item.matchStatus || (item.selectedProductId ? "MATCHED" : null),
    matchReason: item.matchReason || null,
    matchMethod: item.matchMethod || null,
    searchIndexIssue: Boolean(item.searchIndexIssue),
    matchCheckedAt: item.matchCheckedAt || null,
    resolvedBy: item.resolvedBy || null,
    candidates: (item.candidates || []).slice(0, 5).map((candidate) => ({
      productId: candidate.productId,
      productName: candidate.productName,
      productCode: candidate.productCode || null,
      brand: candidate.brand || null,
      unit: candidate.unit || null,
      packSize: candidate.packSize ?? null,
      price: candidate.price ?? null,
      stock: candidate.stock ?? null,
      score: candidate.score ?? null,
      isActive: candidate.isActive !== false,
      conflicts: candidate.conflicts || [],
    })),
  };
}

// The admin picks the right catalogue product for a line the customer asked
// for. The customer then gets the updated summary and must reply CONFIRM;
// stock and credit checks still apply. Nothing is approved here.
router.post("/conversations/:customerId/items/:index/resolve", async (req, res, next) => {
  try {
    const { customerId, index } = req.params;
    const productId = req.body?.productId;
    if (!mongoose.isValidObjectId(customerId)) {
      return res.status(400).json({ error: "Invalid customer ID." });
    }
    if (!mongoose.isValidObjectId(productId)) {
      return res.status(400).json({ error: "Choose a product from the catalogue." });
    }
    if (!/^\d+$/.test(String(index))) {
      return res.status(400).json({ error: "Invalid order line." });
    }
    // The line's wording confirms it is still the line the admin looked at.
    if (typeof req.body?.requestedName !== "string") {
      return res.status(400).json({ error: "Please refresh the conversation and try again." });
    }
    const actor = adminName(req);
    const result = await resolveDraftItem({
      customerId,
      itemIndex: Number(index),
      productId,
      expectedName: req.body.requestedName,
      rememberName: req.body?.rememberName === true,
      actor,
    });
    await audit("PRODUCT_MATCH_RESOLVED", {
      actor,
      entityType: "Customer",
      entityId: customerId,
      summary: `Customer's request matched to ${result.product} by ${actor}`,
      details: { productId, itemIndex: Number(index) },
    });
    if (result.alias.saved) {
      await audit("PRODUCT_ALIAS_ADDED", {
        actor,
        entityType: "Product",
        entityId: productId,
        summary: `"${result.alias.alias}" saved as another name for ${result.product}`,
      });
    }
    res.json({
      product: result.product,
      notified: result.notified,
      alias: result.alias,
      conversationState: result.conversation?.state || null,
      draftItems: (result.conversation?.draftItems || []).map(draftItemReview),
    });
  } catch (error) {
    if (error instanceof ReviewError) return res.status(error.status).json({ error: error.message });
    if (error instanceof mongoose.Error.VersionError) {
      return res.status(409).json({ error: "The customer sent a new message while you were choosing. Please check the conversation and try again." });
    }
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
        draftItems: active ? (active.draftItems || []).map(draftItemReview) : [],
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
      aiServiceKeyConfigured: String(process.env.AI_SERVICE_API_KEY || "").trim().length >= 32,
      auth: { mode: "Admin email and password", rolesEnabled: false },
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

// ------------------------------------------------------------ customer portal access

function sendPortalError(error, res, next) {
  if (error instanceof portalAuth.PortalError) return res.status(error.status).json({ error: error.message, code: error.code });
  return next(error);
}

function validCustomerId(req, res) {
  if (mongoose.isValidObjectId(req.params.id)) return true;
  res.status(400).json({ error: "Invalid customer ID." });
  return false;
}

router.get("/customers/:id/portal", async (req, res, next) => {
  try {
    if (!validCustomerId(req, res)) return;
    if (!(await Customer.exists({ _id: req.params.id }))) return res.status(404).json({ error: "Customer not found." });
    res.json({ ...(await portalAuth.accessSummary(req.params.id)), portalConfigured: portalAuth.portalConfig().configured });
  } catch (error) {
    next(error);
  }
});

// Creates (or renews) a single-use password set-up link. The token is
// returned once so the admin can copy the link; only its hash is stored.
async function issueLink(req, res, next, purpose) {
  try {
    if (!validCustomerId(req, res)) return;
    const actor = adminName(req);
    const result = await portalAuth.createInvitation({
      customerId: req.params.id,
      email: req.body?.email,
      phoneLoginEnabled: typeof req.body?.phoneLoginEnabled === "boolean" ? req.body.phoneLoginEnabled : undefined,
      createdBy: actor,
      purpose,
    });
    await audit(result.purpose === "RESET" ? "PORTAL_PASSWORD_LINK_CREATED" : "PORTAL_INVITATION_CREATED", {
      actor,
      entityType: "Customer",
      entityId: req.params.id,
      summary: `Customer portal ${result.purpose === "RESET" ? "password reset" : "invitation"} link created (expires ${result.expiresAt.slice(0, 16).replace("T", " ")} UTC)`,
    });
    res.setHeader("Cache-Control", "no-store");
    res.status(201).json({ token: result.token, expiresAt: result.expiresAt, purpose: result.purpose, access: await portalAuth.accessSummary(req.params.id) });
  } catch (error) {
    sendPortalError(error, res, next);
  }
}

router.post("/customers/:id/portal/invite", (req, res, next) => issueLink(req, res, next));
router.post("/customers/:id/portal/reset-link", (req, res, next) => issueLink(req, res, next, "RESET"));

router.post("/customers/:id/portal/suspend", async (req, res, next) => {
  try {
    if (!validCustomerId(req, res)) return;
    const actor = adminName(req);
    await portalAuth.setAccess(req.params.id, { suspend: true, reason: req.body?.reason, by: actor });
    await audit("PORTAL_ACCESS_SUSPENDED", { actor, entityType: "Customer", entityId: req.params.id, summary: "Customer portal access suspended and sessions ended" });
    res.json(await portalAuth.accessSummary(req.params.id));
  } catch (error) {
    sendPortalError(error, res, next);
  }
});

router.post("/customers/:id/portal/enable", async (req, res, next) => {
  try {
    if (!validCustomerId(req, res)) return;
    const actor = adminName(req);
    await portalAuth.setAccess(req.params.id, { suspend: false, by: actor });
    await audit("PORTAL_ACCESS_ENABLED", { actor, entityType: "Customer", entityId: req.params.id, summary: "Customer portal access turned back on" });
    res.json(await portalAuth.accessSummary(req.params.id));
  } catch (error) {
    sendPortalError(error, res, next);
  }
});

router.post("/customers/:id/portal/revoke-sessions", async (req, res, next) => {
  try {
    if (!validCustomerId(req, res)) return;
    const account = await CustomerAccount.findOne({ customerId: req.params.id }).lean();
    if (!account) return res.status(404).json({ error: "This customer has not been invited to the portal yet." });
    const ended = await portalAuth.revokeCustomerSessions(account._id, "ENDED_BY_ADMIN");
    const actor = adminName(req);
    await audit("PORTAL_SESSIONS_ENDED", { actor, entityType: "Customer", entityId: req.params.id, summary: `Customer portal sessions ended (${ended})` });
    res.json({ ended, access: await portalAuth.accessSummary(req.params.id) });
  } catch (error) {
    sendPortalError(error, res, next);
  }
});

module.exports = router;
