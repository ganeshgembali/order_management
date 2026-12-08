// What customers see in the portal. Everything is read from the same
// products, orders and credit records the admin uses; this file only decides
// which fields a customer may see, following the business's portal settings.
// It never returns embeddings, matching scores, admin notes, audit details,
// other customers' data or internal error text.
const Order = require("../models/Order");
const Product = require("../models/Product");
const CreditTransaction = require("../models/CreditTransaction");
const { getProductPrice, getProductStock, normalizeText } = require("./productService");
const { lexicalMatch } = require("./productMatchingService");
const { buildAccountSummaries } = require("./creditService");
const { getBusinessSettings, portalOptions } = require("./settingsService");

async function loadOptions() {
  const settings = await getBusinessSettings();
  return { settings, options: portalOptions(settings) };
}

function availability(product) {
  const stock = getProductStock(product);
  if (stock <= 0) return "OUT_OF_STOCK";
  if (stock <= Number(product.reorderLevel || 0)) return "LOW_STOCK";
  return "IN_STOCK";
}

function publicProduct(product, options) {
  const view = {
    id: String(product._id),
    name: product.name,
    productCode: product.productCode || product.sku || null,
    brand: product.brand || null,
    category: product.category || null,
    description: product.description || null,
    unit: product.unit,
    packSize: product.packSize ?? null,
    variant: product.variant || null,
    orderable: product.isActive === true,
  };
  if (options.showPrices) view.price = getProductPrice(product);
  if (options.stockVisibility !== "HIDDEN") view.availability = availability(product);
  if (options.stockVisibility === "EXACT") view.stock = getProductStock(product);
  return view;
}

const PRODUCT_FIELDS = "name productCode sku brand category description unit packSize variant isActive price unitPrice stock stockQuantity reorderLevel aliases multilingualAliases";

// Search by name, product code, brand or the other names customers use,
// tolerating small spelling mistakes. Only products available for ordering.
async function listProducts({ q = "", category = "", inStock = false, page = 1, pageSize = 24 } = {}) {
  const { options } = await loadOptions();
  const products = await Product.find({ isActive: true }).select(PRODUCT_FIELDS).sort({ name: 1 }).lean();
  const categories = [...new Set(products.map((product) => product.category).filter(Boolean))].sort();
  const term = String(q || "").trim().slice(0, 100);
  let rows = category ? products.filter((product) => product.category === category) : products;
  // Only offered when stock is shown, so hidden stock cannot be inferred.
  if (inStock && options.stockVisibility !== "HIDDEN") rows = rows.filter((product) => getProductStock(product) > 0);
  if (term) {
    const needle = normalizeText(term);
    rows = rows
      .map((product) => {
        const plain = [product.name, product.productCode, product.sku, product.brand, ...(product.aliases || []), ...(product.multilingualAliases || [])]
          .filter(Boolean)
          .some((value) => normalizeText(value).includes(needle));
        const score = plain ? 1 : lexicalMatch(term, product).score;
        return { product, score };
      })
      .filter((row) => row.score >= 0.5)
      .sort((left, right) => right.score - left.score || left.product.name.localeCompare(right.product.name))
      .map((row) => row.product);
  }
  const size = Math.min(Math.max(Number.parseInt(pageSize, 10) || 24, 1), 60);
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / size));
  const current = Math.min(Math.max(Number.parseInt(page, 10) || 1, 1), pages);
  return {
    products: rows.slice((current - 1) * size, current * size).map((product) => publicProduct(product, options)),
    categories,
    page: current,
    pages,
    total,
    options: publicOptions(options),
  };
}

async function getProduct(id) {
  const { options } = await loadOptions();
  const product = await Product.findOne({ _id: id, isActive: true }).select(PRODUCT_FIELDS).lean();
  return product ? publicProduct(product, options) : null;
}

function publicOptions(options) {
  return {
    showPrices: options.showPrices,
    stockVisibility: options.stockVisibility,
    allowOrders: options.allowOrders,
    showInvoices: options.showInvoices,
    showCredit: options.showCredit,
  };
}

// ------------------------------------------------------------------ orders

const CUSTOMER_MESSAGES = {
  PENDING_APPROVAL: "Your order request has been submitted and is awaiting confirmation.",
  NEEDS_CLARIFICATION: "We don't have enough stock for part of this order. We'll contact you to confirm the quantities.",
  ON_HOLD: "Your order needs a quick check by our team before it can be confirmed. We'll be in touch.",
  PROCESSING: "Your order is being confirmed.",
  APPROVED: "Your order has been approved.",
  FULFILLED: "Your order is complete.",
  REJECTED: "This order was not accepted.",
  CANCELLED: "This order was cancelled.",
  DRAFT: "This order has not been submitted yet.",
};

const OPEN = ["PENDING_APPROVAL", "ON_HOLD", "NEEDS_CLARIFICATION"];

// Steps that really happened, from the order's own dates and status. Nothing
// is shown that the system does not record (for example, no delivery steps).
function timeline(order) {
  const steps = [{ key: "SUBMITTED", label: "Order received", at: order.createdAt, state: "done" }];
  const status = order.status;
  if (OPEN.includes(status)) {
    const label = { PENDING_APPROVAL: "Awaiting approval", NEEDS_CLARIFICATION: "Needs clarification", ON_HOLD: "On hold" }[status];
    steps.push({ key: status, label, at: null, state: "current" });
    steps.push({ key: "APPROVED", label: "Approved", at: null, state: "upcoming" });
  } else if (status === "PROCESSING") {
    steps.push({ key: "PROCESSING", label: "Processing", at: null, state: "current" });
    steps.push({ key: "APPROVED", label: "Approved", at: null, state: "upcoming" });
  } else if (status === "APPROVED" || status === "FULFILLED") {
    steps.push({ key: "APPROVED", label: "Approved", at: order.approval?.approvedAt || null, state: "done" });
    if (order.invoiceNumber) steps.push({ key: "INVOICED", label: "Invoice issued", at: order.invoiceIssuedAt || null, state: "done" });
    if (status === "FULFILLED") steps.push({ key: "FULFILLED", label: "Completed", at: order.updatedAt, state: "done" });
  } else if (status === "REJECTED") {
    steps.push({ key: "REJECTED", label: "Not accepted", at: order.updatedAt, state: "stopped" });
  } else if (status === "CANCELLED") {
    steps.push({ key: "CANCELLED", label: "Cancelled", at: order.cancelledAt || order.updatedAt, state: "stopped" });
  }
  return steps;
}

function customerOrder(order, options, { detail = false } = {}) {
  const view = {
    id: String(order._id),
    orderNumber: order.orderNumber,
    createdAt: order.createdAt,
    status: order.status,
    statusMessage: CUSTOMER_MESSAGES[order.status] || null,
    source: order.source || "WHATSAPP",
    itemCount: order.items.length,
    items: order.items.map((item) => ({
      productName: item.productName,
      quantity: item.quantity,
      unit: item.unit,
      ...(options.showPrices ? { unitPrice: item.unitPrice, subtotal: item.subtotal } : {}),
    })),
    invoiceAvailable: options.showInvoices && order.status === "APPROVED",
    invoiceNumber: options.showInvoices ? order.invoiceNumber || null : null,
    canRequestChange: OPEN.includes(order.status) && !(order.customerRequest && order.customerRequest.status === "OPEN"),
  };
  if (options.showPrices) view.totalAmount = order.totalAmount;
  if (options.showCredit || options.showInvoices) {
    view.paymentStatus = order.status === "APPROVED" ? order.paymentStatus : null;
    view.dueDate = order.status === "APPROVED" && order.paymentMode === "CREDIT" ? order.dueDate : null;
  }
  if (detail) {
    view.timeline = timeline(order);
    view.customerNote = order.customerNote || null;
    // The rejection reason is the message the business chose to send the customer.
    view.rejectionReason = order.status === "REJECTED" ? order.approval?.rejectionReason || null : null;
    view.request =
      order.customerRequest && order.customerRequest.kind
        ? {
            kind: order.customerRequest.kind,
            message: order.customerRequest.message,
            status: order.customerRequest.status,
            requestedAt: order.customerRequest.requestedAt,
            resolvedAt: order.customerRequest.resolvedAt,
            // The admin's note is internal; only the outcome is shown.
          }
        : null;
  }
  return view;
}

async function listOrders(customerId, { status = "", page = 1 } = {}) {
  const { options } = await loadOptions();
  const filter = { customerId };
  if (status === "OPEN") filter.status = { $in: [...OPEN, "PROCESSING"] };
  else if (status && /^[A-Z_]{3,30}$/.test(status)) filter.status = status;
  const size = 20;
  const total = await Order.countDocuments(filter);
  const pages = Math.max(1, Math.ceil(total / size));
  const current = Math.min(Math.max(Number.parseInt(page, 10) || 1, 1), pages);
  const orders = await Order.find(filter).sort({ createdAt: -1 }).skip((current - 1) * size).limit(size).lean();
  return { orders: orders.map((order) => customerOrder(order, options)), page: current, pages, total };
}

// Always filtered by the signed-in customer: another customer's order id
// simply is not found.
async function findOwnOrder(customerId, orderId) {
  return Order.findOne({ _id: orderId, customerId });
}

async function getOrder(customerId, orderId) {
  const { options } = await loadOptions();
  const order = await findOwnOrder(customerId, orderId);
  return order ? customerOrder(order.toObject(), options, { detail: true }) : null;
}

async function listInvoices(customerId) {
  const orders = await Order.find({ customerId, status: "APPROVED" })
    .sort({ "approval.approvedAt": -1, createdAt: -1 })
    .limit(200)
    .lean();
  const { options } = await loadOptions();
  return orders.map((order) => ({
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    invoiceNumber: order.invoiceNumber || null,
    issuedAt: order.invoiceIssuedAt || null,
    approvedAt: order.approval?.approvedAt || null,
    itemCount: order.items.length,
    ...(options.showPrices ? { totalAmount: order.totalAmount } : {}),
    paymentStatus: order.paymentStatus,
    dueDate: order.paymentMode === "CREDIT" ? order.dueDate : null,
  }));
}

// Read-only credit and payment details for the signed-in customer only.
async function accountSummary(customer) {
  const [summary] = [...(await buildAccountSummaries([customer])).values()];
  const payments = await CreditTransaction.find({ customerId: customer._id, type: "PAYMENT" })
    .sort({ createdAt: -1 })
    .limit(50)
    .select("amount paymentMethod reference paymentDate createdAt reversedAt")
    .lean();
  return {
    creditEnabled: summary.creditEnabled,
    creditLimit: summary.creditLimit,
    outstandingAmount: summary.outstandingAmount,
    availableCredit: summary.availableCredit,
    overdueAmount: summary.overdueAmount,
    isOverdue: summary.isOverdue,
    nextDueDate: summary.nextDueDate,
    paymentTermsDays: summary.paymentTermsDays,
    payments: payments.map((payment) => ({
      amount: payment.amount,
      method: payment.paymentMethod,
      reference: payment.reference || null,
      date: payment.paymentDate || payment.createdAt,
      reversed: Boolean(payment.reversedAt),
    })),
  };
}

async function dashboard(customer) {
  const { options, settings } = await loadOptions();
  const [counts, recent, recentInvoices] = await Promise.all([
    Order.aggregate([{ $match: { customerId: customer._id } }, { $group: { _id: "$status", count: { $sum: 1 } } }]),
    Order.find({ customerId: customer._id }).sort({ createdAt: -1 }).limit(5).lean(),
    options.showInvoices
      ? Order.find({ customerId: customer._id, status: "APPROVED" }).sort({ "approval.approvedAt": -1 }).limit(3).lean()
      : [],
  ]);
  const byStatus = Object.fromEntries(counts.map((row) => [row._id, row.count]));
  const total = counts.reduce((sum, row) => sum + row.count, 0);
  const result = {
    businessName: settings.businessName,
    customerName: customer.name || null,
    counts: {
      total,
      awaiting: OPEN.concat("PROCESSING").reduce((sum, status) => sum + (byStatus[status] || 0), 0),
      approved: byStatus.APPROVED || 0,
      // FULFILLED exists in the order model but the current workflow never
      // sets it, so it is only reported when such orders exist.
      ...(byStatus.FULFILLED ? { completed: byStatus.FULFILLED } : {}),
    },
    recentOrders: recent.map((order) => customerOrder(order, options)),
    recentInvoices: recentInvoices.map((order) => ({
      orderId: String(order._id),
      orderNumber: order.orderNumber,
      invoiceNumber: order.invoiceNumber || null,
      approvedAt: order.approval?.approvedAt || null,
      ...(options.showPrices ? { totalAmount: order.totalAmount } : {}),
    })),
    options: publicOptions(options),
  };
  if (options.showCredit) {
    const summary = await accountSummary(customer);
    result.credit = {
      outstandingAmount: summary.outstandingAmount,
      availableCredit: summary.availableCredit,
      overdueAmount: summary.overdueAmount,
      nextDueDate: summary.nextDueDate,
    };
  }
  return result;
}

async function profile(customer, account) {
  const { options, settings } = await loadOptions();
  return {
    customer: {
      name: customer.name || null,
      whatsappPhone: customer.whatsappPhone,
      customerSince: customer.createdAt,
      paymentTermsDays: options.showCredit ? customer.paymentTermsDays : undefined,
    },
    account: { email: account.email, phoneLoginEnabled: account.phoneLoginEnabled, lastLoginAt: account.lastLoginAt },
    business: {
      name: settings.businessName,
      phone: settings.phone || null,
      email: settings.email || null,
      address: settings.address || null,
    },
    options: publicOptions(options),
  };
}

module.exports = {
  CUSTOMER_MESSAGES,
  loadOptions,
  publicProduct,
  listProducts,
  getProduct,
  customerOrder,
  timeline,
  listOrders,
  findOwnOrder,
  getOrder,
  listInvoices,
  accountSummary,
  dashboard,
  profile,
};
