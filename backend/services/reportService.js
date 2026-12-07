// Read-only business reports. Sales count only APPROVED orders, dated by
// approval time. Aggregation is done in JavaScript over bounded queries so it
// behaves the same on every MongoDB-compatible server.
const Order = require("../models/Order");
const Customer = require("../models/Customer");
const Product = require("../models/Product");
const CreditTransaction = require("../models/CreditTransaction");
const { buildAccountSummaries } = require("./creditService");
const { getProductStock, getProductPrice } = require("./productService");

const DAY = 24 * 60 * 60 * 1000;
const MAX_RANGE_DAYS = 400;
const round = (value) => Math.round(Number(value || 0) * 100) / 100;

function parseRange(query = {}, defaultDays = 30) {
  const to = query.to ? new Date(`${query.to}T23:59:59.999Z`) : new Date();
  const from = query.from
    ? new Date(`${query.from}T00:00:00.000Z`)
    : new Date(to.getTime() - (defaultDays - 1) * DAY);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) {
    throw Object.assign(new Error("Invalid date range."), { status: 400 });
  }
  if ((to - from) / DAY > MAX_RANGE_DAYS) {
    throw Object.assign(new Error(`Date ranges are limited to ${MAX_RANGE_DAYS} days.`), { status: 400 });
  }
  return { from, to };
}

async function approvedOrders(from, to) {
  return Order.find({
    status: "APPROVED",
    "approval.approvedAt": { $gte: from, $lte: to },
  })
    .select("orderNumber customerId items totalAmount amountPaid paymentMode paymentStatus approval.approvedAt")
    .lean();
}

function bucketKey(date, granularity) {
  const d = new Date(date);
  if (granularity === "month") return d.toISOString().slice(0, 7);
  if (granularity === "week") {
    const day = (d.getUTCDay() + 6) % 7; // Monday start
    const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day));
    return monday.toISOString().slice(0, 10);
  }
  return d.toISOString().slice(0, 10);
}

async function sales(query) {
  const granularity = ["day", "week", "month"].includes(query.granularity) ? query.granularity : "day";
  const { from, to } = parseRange(query, granularity === "month" ? 365 : granularity === "week" ? 84 : 30);
  const orders = await approvedOrders(from, to);
  const buckets = new Map();
  if (granularity === "day") {
    for (let t = from.getTime(); t <= to.getTime(); t += DAY) buckets.set(bucketKey(t, "day"), { orders: 0, amount: 0 });
  }
  for (const order of orders) {
    const key = bucketKey(order.approval.approvedAt, granularity);
    const bucket = buckets.get(key) || { orders: 0, amount: 0 };
    bucket.orders += 1;
    bucket.amount += order.totalAmount;
    buckets.set(key, bucket);
  }
  const rows = [...buckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([period, bucket]) => ({ period, orders: bucket.orders, amount: round(bucket.amount) }));
  return {
    title: { day: "Daily sales", week: "Weekly sales", month: "Monthly sales" }[granularity],
    columns: ["period", "orders", "amount"],
    rows,
    totals: { orders: orders.length, amount: round(orders.reduce((s, o) => s + o.totalAmount, 0)) },
    from,
    to,
  };
}

async function dailySales(days = 14) {
  return (await sales({ granularity: "day", from: new Date(Date.now() - (days - 1) * DAY).toISOString().slice(0, 10) })).rows;
}

async function orderStatusCounts() {
  const statuses = ["PENDING_APPROVAL", "ON_HOLD", "NEEDS_CLARIFICATION", "APPROVED", "REJECTED", "CANCELLED"];
  const counts = await Promise.all(statuses.map((status) => Order.countDocuments({ status })));
  return statuses.map((status, index) => ({ status, count: counts[index] }));
}

async function productSales(query) {
  const { from, to } = parseRange(query);
  const rows = new Map();
  for (const order of await approvedOrders(from, to)) {
    for (const item of order.items) {
      const key = String(item.productId);
      const row = rows.get(key) || { product: item.productName, unit: item.unit, quantity: 0, orders: 0, amount: 0 };
      row.quantity += item.quantity;
      row.orders += 1;
      row.amount += item.subtotal;
      rows.set(key, row);
    }
  }
  return {
    title: "Product-wise sales",
    columns: ["product", "unit", "quantity", "orders", "amount"],
    rows: [...rows.values()].map((row) => ({ ...row, amount: round(row.amount) })).sort((a, b) => b.amount - a.amount),
    from,
    to,
  };
}

async function customerSales(query) {
  const { from, to } = parseRange(query);
  const orders = await approvedOrders(from, to);
  const customers = await Customer.find({ _id: { $in: [...new Set(orders.map((o) => String(o.customerId)))] } })
    .select("name whatsappPhone").lean();
  const byId = new Map(customers.map((c) => [String(c._id), c]));
  const rows = new Map();
  for (const order of orders) {
    const key = String(order.customerId);
    const customer = byId.get(key) || {};
    const row = rows.get(key) || { customer: customer.name || "-", whatsapp: customer.whatsappPhone || "-", orders: 0, amount: 0, creditSales: 0 };
    row.orders += 1;
    row.amount += order.totalAmount;
    if (order.paymentMode === "CREDIT") row.creditSales += order.totalAmount;
    rows.set(key, row);
  }
  return {
    title: "Customer-wise sales",
    columns: ["customer", "whatsapp", "orders", "amount", "creditSales"],
    rows: [...rows.values()].map((r) => ({ ...r, amount: round(r.amount), creditSales: round(r.creditSales) })).sort((a, b) => b.amount - a.amount),
    from,
    to,
  };
}

async function outstanding() {
  const customers = await Customer.find({ outstandingAmount: { $gt: 0 } }).lean();
  const summaries = await buildAccountSummaries(customers);
  const rows = customers.map((customer) => {
    const s = summaries.get(String(customer._id));
    return {
      customer: customer.name || "-",
      whatsapp: customer.whatsappPhone,
      creditLimit: s.creditLimit,
      outstanding: s.outstandingAmount,
      available: s.availableCredit,
      overdue: s.overdueAmount,
      nextDueDate: s.nextDueDate ? new Date(s.nextDueDate).toISOString().slice(0, 10) : "",
    };
  }).sort((a, b) => b.outstanding - a.outstanding);
  return {
    title: "Outstanding debt",
    columns: ["customer", "whatsapp", "creditLimit", "outstanding", "available", "overdue", "nextDueDate"],
    rows,
    totals: { outstanding: round(rows.reduce((s, r) => s + r.outstanding, 0)), overdue: round(rows.reduce((s, r) => s + r.overdue, 0)) },
  };
}

async function payments(query) {
  const { from, to } = parseRange(query);
  const entries = await CreditTransaction.find({ type: "PAYMENT", createdAt: { $gte: from, $lte: to } })
    .sort({ createdAt: -1 }).populate("customerId", "name whatsappPhone").lean();
  const rows = entries.map((entry) => ({
    date: new Date(entry.paymentDate || entry.createdAt).toISOString().slice(0, 10),
    customer: entry.customerId?.name || "-",
    whatsapp: entry.customerId?.whatsappPhone || "-",
    method: entry.paymentMethod,
    reference: entry.reference || "",
    amount: entry.amount,
    status: entry.reversedAt ? "REVERSED" : "RECORDED",
    recordedBy: entry.recordedBy || "",
  }));
  const valid = rows.filter((r) => r.status === "RECORDED");
  return {
    title: "Payment collections",
    columns: ["date", "customer", "whatsapp", "method", "reference", "amount", "status", "recordedBy"],
    rows,
    totals: { collected: round(valid.reduce((s, r) => s + r.amount, 0)), payments: valid.length },
    from,
    to,
  };
}

async function lowStock() {
  const products = await Product.find({ isActive: true }).select("productCode name unit stock stockQuantity reorderLevel price unitPrice").lean();
  const rows = products
    .map((p) => ({ code: p.productCode || "", product: p.name, unit: p.unit, stock: getProductStock(p), reorderLevel: Number(p.reorderLevel || 0), price: getProductPrice(p) }))
    .filter((r) => r.stock <= r.reorderLevel)
    .sort((a, b) => a.stock - b.stock);
  return { title: "Low stock", columns: ["code", "product", "unit", "stock", "reorderLevel", "price"], rows };
}

const REPORTS = {
  sales,
  "product-sales": productSales,
  "customer-sales": customerSales,
  outstanding,
  payments,
  "low-stock": lowStock,
};

async function runReport(name, query) {
  const report = REPORTS[name];
  return report ? report(query || {}) : null;
}

module.exports = { runReport, dailySales, orderStatusCounts, parseRange, bucketKey };
