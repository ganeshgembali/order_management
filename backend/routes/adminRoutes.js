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
const {
  approveOrder,
  rejectOrder,
} = require("../services/orderService");

const router = express.Router();

function requireAdmin(req, res, next) {
  const configuredToken = process.env.ADMIN_API_TOKEN;
  if (!configuredToken) {
    return res.status(503).json({
      error: "Admin authentication is not configured.",
    });
  }
  const header = req.get("Authorization");
  if (header !== `Bearer ${configuredToken}`) {
    return res.status(401).json({ error: "Unauthorized." });
  }
  return next();
}

router.use(requireAdmin);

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
    ]);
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
      activeConversations,
      recentConversations,
      recentMessages,
      recentOrders,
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

    let product = await Product.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );
    if (!product) return res.status(404).json({ error: "Product not found." });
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
    const approver =
      typeof req.body?.approvedBy === "string" && req.body.approvedBy.trim()
        ? req.body.approvedBy.trim()
        : "Admin";
    const result = await approveOrder(req.params.id, approver);
    res.json(result);
  } catch (error) {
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

router.get("/customers", async (_req, res, next) => {
  try {
    res.json(await Customer.find().sort({ createdAt: -1 }).lean());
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
      .select("direction type text caption conversationId createdAt deliveryStatus")
      .lean();
    res.json(messages.reverse());
  } catch (error) {
    next(error);
  }
});

router.put("/customers/:id/credit", async (req, res, next) => {
  try {
    const creditLimit = Number(req.body?.creditLimit);
    const outstandingAmount =
      req.body?.outstandingAmount === undefined
        ? undefined
        : Number(req.body.outstandingAmount);
    if (!Number.isFinite(creditLimit) || creditLimit < 0) {
      return res.status(400).json({ error: "Credit limit must be non-negative." });
    }
    if (
      outstandingAmount !== undefined &&
      (!Number.isFinite(outstandingAmount) || outstandingAmount < 0)
    ) {
      return res.status(400).json({ error: "Outstanding amount must be non-negative." });
    }
    const updates = { creditLimit };
    if (outstandingAmount !== undefined) {
      updates.outstandingAmount = outstandingAmount;
    }
    const customer = await Customer.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );
    if (!customer) return res.status(404).json({ error: "Customer not found." });
    res.json(customer);
  } catch (error) {
    next(error);
  }
});

module.exports = router;
