// Customer portal API (/api/portal). Separate from the admin API: admin
// sessions are not accepted here and customer sessions are not accepted
// there. Every route below the sign-in routes uses the signed-in customer
// from the session; customer ids in the request are never read.
const crypto = require("node:crypto");
const express = require("express");
const mongoose = require("mongoose");
const PortalOrderRequest = require("../models/PortalOrderRequest");
const portalAuth = require("../services/portalAuthService");
const portal = require("../services/portalService");
const { createPortalOrder, OrderRequestError, OPEN_ORDER_STATUSES } = require("../services/orderService");
const { generateInvoice } = require("../services/invoiceService");
const { audit } = require("../services/auditService");
const Order = require("../models/Order");

const router = express.Router();
router.use(express.json({ limit: "32kb" }));
router.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

const { PortalError, requireCustomerSession } = portalAuth;

function sendError(error, res, next) {
  if (error instanceof PortalError || error instanceof OrderRequestError) {
    return res.status(error.status).json({ error: error.message, code: error.code });
  }
  return next(error);
}

// ------------------------------------------------------------------ sign-in

router.post("/auth/login", async (req, res, next) => {
  try {
    const identifier = typeof req.body?.identifier === "string" ? req.body.identifier.slice(0, 320) : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!identifier.trim() || !password) {
      return res.status(400).json({ error: "Enter your email or phone number and your password." });
    }
    const result = await portalAuth.login({ identifier, password, ip: req.ip });
    if (!result.ok) {
      if (result.retryAfter) res.setHeader("Retry-After", String(result.retryAfter));
      return res.status(result.status).json({ error: result.error });
    }
    return res.json({ token: result.token, expiresAt: result.expiresAt });
  } catch (error) {
    return next(error);
  }
});

router.post("/auth/invitation", async (req, res, next) => {
  try {
    res.json(await portalAuth.checkInvitation({ token: req.body?.token, ip: req.ip }));
  } catch (error) {
    sendError(error, res, next);
  }
});

router.post("/auth/accept-invitation", async (req, res, next) => {
  try {
    res.json({ ok: true, ...(await portalAuth.acceptInvitation({ token: req.body?.token, password: req.body?.password, ip: req.ip })) });
  } catch (error) {
    sendError(error, res, next);
  }
});

router.post("/auth/logout", requireCustomerSession, async (req, res, next) => {
  try {
    await portalAuth.logout(req.portal.session);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

router.get("/auth/session", requireCustomerSession, async (req, res) => {
  res.json({
    ok: true,
    accountId: String(req.portal.accountId),
    customerName: req.portal.customer.name || null,
    email: req.portal.account.email,
    expiresAt: req.portal.expiresAt,
  });
});

// Everything below needs a signed-in customer.
router.use(requireCustomerSession);

router.get("/profile", async (req, res, next) => {
  try {
    res.json(await portal.profile(req.portal.customer, req.portal.account));
  } catch (error) {
    next(error);
  }
});

router.get("/dashboard", async (req, res, next) => {
  try {
    res.json(await portal.dashboard(req.portal.customer));
  } catch (error) {
    next(error);
  }
});

router.get("/products", async (req, res, next) => {
  try {
    res.json(
      await portal.listProducts({
        q: typeof req.query.q === "string" ? req.query.q : "",
        category: typeof req.query.category === "string" ? req.query.category.slice(0, 80) : "",
        inStock: req.query.inStock === "1",
        page: req.query.page,
        pageSize: req.query.pageSize,
      })
    );
  } catch (error) {
    next(error);
  }
});

router.get("/products/:id", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "This product is currently unavailable." });
    const product = await portal.getProduct(req.params.id);
    if (!product) return res.status(404).json({ error: "This product is currently unavailable." });
    res.json(product);
  } catch (error) {
    next(error);
  }
});

router.get("/orders", async (req, res, next) => {
  try {
    res.json(await portal.listOrders(req.portal.customerId, { status: typeof req.query.status === "string" ? req.query.status : "", page: req.query.page }));
  } catch (error) {
    next(error);
  }
});

router.get("/orders/:id", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "We couldn't find that order." });
    const order = await portal.getOrder(req.portal.customerId, req.params.id);
    if (!order) return res.status(404).json({ error: "We couldn't find that order." });
    res.json(order);
  } catch (error) {
    next(error);
  }
});

const REQUEST_ID = /^[A-Za-z0-9_-]{8,100}$/;
const MAX_OPEN_PORTAL_ORDERS = 20;
const MAX_PORTAL_ORDERS_PER_HOUR = 30;

// Submitting the same cart again (refresh, double click, lost connection)
// with the same request id returns the order already created.
router.post("/orders", async (req, res, next) => {
  const requestId = typeof req.body?.requestId === "string" ? req.body.requestId : "";
  if (!REQUEST_ID.test(requestId)) {
    return res.status(400).json({ error: "We couldn't submit your order. Please try again.", code: "BAD_REQUEST_ID" });
  }
  const customer = req.portal.customer;
  const key = crypto.createHash("sha256").update(`${customer._id}:${requestId}`).digest("hex");
  let claim = null;
  let created = null;
  try {
    const { options } = await portal.loadOptions();
    if (!options.allowOrders) {
      return res.status(403).json({ error: "Online ordering is turned off right now. Please contact us to place an order.", code: "ORDERS_DISABLED" });
    }
    try {
      claim = await PortalOrderRequest.create({ key, customerId: customer._id, expiresAt: new Date(Date.now() + 2 * 24 * 3600 * 1000) });
    } catch (error) {
      if (!error || error.code !== 11000) throw error;
      const existing = await PortalOrderRequest.findOne({ key }).lean();
      if (existing && existing.orderId) {
        const order = await portal.getOrder(customer._id, existing.orderId);
        if (order) return res.status(200).json({ order, duplicate: true });
      }
      return res.status(409).json({ error: "Your order is already being submitted. Please wait a moment.", code: "IN_PROGRESS" });
    }
    // Limits how much a single account can submit (also protects against a
    // compromised account flooding the order list).
    const [openOrders, lastHour] = await Promise.all([
      Order.countDocuments({ customerId: customer._id, source: "CLIENT_PORTAL", status: { $in: OPEN_ORDER_STATUSES } }),
      Order.countDocuments({ customerId: customer._id, source: "CLIENT_PORTAL", createdAt: { $gt: new Date(Date.now() - 3600 * 1000) } }),
    ]);
    if (openOrders >= MAX_OPEN_PORTAL_ORDERS || lastHour >= MAX_PORTAL_ORDERS_PER_HOUR) {
      throw new OrderRequestError(
        "You have several orders waiting for approval. Please wait for us to confirm them, or contact us.",
        429,
        "TOO_MANY_ORDERS"
      );
    }
    const order = await createPortalOrder({ customer, items: req.body?.items, note: req.body?.note });
    created = order;
    // From here the order exists: the claim is kept even if a later step
    // fails, so a retry with the same request id finds this order.
    await PortalOrderRequest.updateOne({ _id: claim._id }, { $set: { orderId: order._id } }).catch(() => {});
    await audit("PORTAL_ORDER_SUBMITTED", {
      actor: `Customer: ${customer.name || customer.whatsappPhone}`,
      entityType: "Order",
      entityId: order._id,
      summary: `Order ${order.orderNumber} submitted from the customer portal (${order.items.length} product${order.items.length === 1 ? "" : "s"})`,
      details: { source: "CLIENT_PORTAL", status: order.status },
    });
    return res.status(201).json({ order: await portal.getOrder(customer._id, order._id), duplicate: false });
  } catch (error) {
    if (created) {
      // The order was saved; only building the reply failed.
      return res.status(201).json({ order: { id: String(created._id), orderNumber: created.orderNumber, status: created.status }, duplicate: false });
    }
    // Nothing was created, so the same request id may be tried again.
    if (claim) await PortalOrderRequest.deleteOne({ _id: claim._id }).catch(() => {});
    if (error instanceof OrderRequestError) return sendError(error, res, next);
    console.error("Portal order submission failed:", error instanceof Error ? error.name : "UnknownError");
    return res.status(500).json({ error: "We couldn't submit your order. Please try again.", code: "ORDER_FAILED" });
  }
});

// A request to cancel or change an order that is not yet approved. Nothing
// changes until the business acts on it in the admin panel.
router.post("/orders/:id/cancel-request", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "We couldn't find that order." });
    const kind = req.body?.kind === "CHANGE" ? "CHANGE" : "CANCEL";
    const message = typeof req.body?.message === "string" ? req.body.message.trim().slice(0, 1000) : "";
    if (kind === "CHANGE" && !message) {
      return res.status(400).json({ error: "Tell us what you would like to change." });
    }
    const updated = await Order.findOneAndUpdate(
      {
        _id: req.params.id,
        customerId: req.portal.customerId,
        status: { $in: OPEN_ORDER_STATUSES },
        "customerRequest.status": { $ne: "OPEN" },
      },
      {
        $set: {
          customerRequest: { kind, message: message || null, status: "OPEN", requestedAt: new Date(), resolvedAt: null, resolvedBy: null, resolutionNote: null },
        },
      },
      { new: true }
    );
    if (!updated) {
      const own = await portal.findOwnOrder(req.portal.customerId, req.params.id);
      if (!own) return res.status(404).json({ error: "We couldn't find that order." });
      if (own.customerRequest && own.customerRequest.status === "OPEN") {
        return res.status(409).json({ error: "We already have a request for this order. We'll get back to you soon." });
      }
      return res.status(409).json({ error: "This order can no longer be changed online. Please contact us." });
    }
    await audit("PORTAL_ORDER_REQUEST", {
      actor: `Customer: ${req.portal.customer.name || req.portal.customer.whatsappPhone}`,
      entityType: "Order",
      entityId: updated._id,
      summary: `Customer asked to ${kind === "CANCEL" ? "cancel" : "change"} order ${updated.orderNumber}`,
    });
    res.json(await portal.getOrder(req.portal.customerId, updated._id));
  } catch (error) {
    next(error);
  }
});

router.get("/invoices", async (req, res, next) => {
  try {
    const { options } = await portal.loadOptions();
    if (!options.showInvoices) return res.status(403).json({ error: "Invoices aren't available online. Please contact us for a copy.", code: "INVOICES_DISABLED" });
    res.json(await portal.listInvoices(req.portal.customerId));
  } catch (error) {
    next(error);
  }
});

// The id is the order id; the order must belong to the signed-in customer.
router.get("/invoices/:id/download", async (req, res, next) => {
  try {
    const { options } = await portal.loadOptions();
    if (!options.showInvoices) return res.status(403).json({ error: "Invoices aren't available online. Please contact us for a copy.", code: "INVOICES_DISABLED" });
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "We couldn't find that invoice." });
    const order = await portal.findOwnOrder(req.portal.customerId, req.params.id);
    if (!order || order.status !== "APPROVED") return res.status(404).json({ error: "We couldn't find that invoice." });
    const { pdf, invoiceNumber } = await generateInvoice(order._id);
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${invoiceNumber}.pdf"`,
      "Content-Length": pdf.length,
    });
    res.send(pdf);
  } catch (error) {
    if (error && error.status === 404) return res.status(404).json({ error: "We couldn't find that invoice." });
    next(error);
  }
});

router.get("/account-summary", async (req, res, next) => {
  try {
    const { options } = await portal.loadOptions();
    if (!options.showCredit) return res.status(403).json({ error: "Account balance details aren't shown online. Please contact us.", code: "CREDIT_HIDDEN" });
    res.json(await portal.accountSummary(req.portal.customer));
  } catch (error) {
    next(error);
  }
});

router.use((_req, res) => res.status(404).json({ error: "Not found" }));

// Customers never see technical error details.
router.use((error, _req, res, _next) => {
  if (error && (error.type === "entity.parse.failed" || error.type === "entity.too.large" || error.status === 400 || error.status === 413)) {
    return res.status(error.status === 413 ? 413 : 400).json({ error: "We couldn't read that request. Please try again." });
  }
  console.error("Customer portal error:", error instanceof Error ? error.name : "UnknownError");
  res.status(500).json({ error: "Something went wrong. Please try again." });
});

module.exports = router;
