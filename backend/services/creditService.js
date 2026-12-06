// Credit sales, payments and the credit ledger.
//
// The backend owns every financial calculation here; no LLM output reaches
// these functions. Balance changes are single-document conditional updates
// ($inc guarded by a filter), paired with a ledger entry that carries a unique
// idempotency key, so retries and duplicate submissions cannot apply twice.
// Customer.outstandingAmount is a snapshot of the running ledger sum.

const Customer = require("../models/Customer");
const Order = require("../models/Order");
const CreditTransaction = require("../models/CreditTransaction");

const PAYMENT_METHODS = ["CASH", "UPI", "BANK_TRANSFER", "CHEQUE"];
const EPSILON = 0.005;
const DAY_MS = 24 * 60 * 60 * 1000;

class CreditError extends Error {
  constructor(message, status = 400, code = "CREDIT_ERROR") {
    super(message);
    this.name = "CreditError";
    this.status = status;
    this.code = code;
  }
}

function round2(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function isDuplicateKey(error) {
  return Boolean(error && error.code === 11000);
}

function addDays(date, days) {
  return new Date(new Date(date).getTime() + Number(days || 0) * DAY_MS);
}

// ---------------------------------------------------------------- profile

function getCreditProfile(customer) {
  const limit = round2(customer.creditLimit || 0);
  const outstanding = round2(customer.outstandingAmount || 0);
  const explicit = customer.creditEnabled;
  const enabled = explicit === true || ((explicit === null || explicit === undefined) && limit > 0);
  const accountStatus = customer.accountStatus || "ACTIVE";
  return {
    enabled,
    limit,
    outstanding,
    availableCredit: enabled ? Math.max(0, round2(limit - outstanding)) : 0,
    paymentTermsDays: Number.isFinite(Number(customer.paymentTermsDays))
      ? Number(customer.paymentTermsDays)
      : 15,
    accountStatus,
    restricted: accountStatus !== "ACTIVE",
  };
}

// Decides whether an order total can be sold on credit. Pure and deterministic.
function evaluateOrderCredit(customer, totalAmount) {
  const profile = getCreditProfile(customer);
  const total = round2(totalAmount);
  const base = { availableCredit: profile.availableCredit, creditLimit: profile.limit, outstandingAmount: profile.outstanding };
  if (profile.restricted) {
    return {
      ...base,
      status: "ACCOUNT_RESTRICTED",
      reason: `Customer account is ${profile.accountStatus.toLowerCase()}.`,
    };
  }
  if (!profile.enabled || profile.limit <= 0) {
    return { ...base, status: "NOT_ENABLED", reason: "Credit is not enabled for this account." };
  }
  if (total > profile.availableCredit + EPSILON) {
    return { ...base, status: "INSUFFICIENT", reason: "Insufficient customer credit." };
  }
  return { ...base, status: "AVAILABLE", reason: null };
}

// ---------------------------------------------------------------- ledger

async function ledgerBalance(customerId) {
  const entries = await CreditTransaction.find({ customerId }).select("balanceDelta").lean();
  return round2(entries.reduce((sum, entry) => sum + entry.balanceDelta, 0));
}

async function incOutstanding(customerId, delta, guard = {}) {
  return Customer.findOneAndUpdate(
    { _id: customerId, ...guard },
    { $inc: { outstandingAmount: delta } },
    { new: true }
  );
}

// Applies a credit sale for an order. Idempotent per order: a retry finds the
// existing ledger entry and does not change the balance again.
async function applyCreditSale({ customer, order, recordedBy, exception = null }) {
  const key = `sale:${order._id}`;
  const existing = await CreditTransaction.findOne({ idempotencyKey: key });
  if (existing) return { applied: false, entry: existing };

  const profile = getCreditProfile(customer);
  const total = round2(order.totalAmount);
  if (profile.restricted) {
    throw new CreditError(`Customer account is ${profile.accountStatus.toLowerCase()}.`, 409, "ACCOUNT_RESTRICTED");
  }
  if (!profile.enabled && !exception) {
    throw new CreditError("Credit is not enabled for this account.", 409, "NOT_ENABLED");
  }

  const guard = {
    accountStatus: { $nin: ["SUSPENDED", "BLOCKED"] },
    creditEnabled: customer.creditEnabled ?? null,
  };
  if (customer.creditLimit !== undefined) guard.creditLimit = customer.creditLimit;
  if (!exception) {
    guard.outstandingAmount = { $lte: round2(profile.limit - total) + EPSILON };
  }
  const updated = await incOutstanding(customer._id, total, guard);
  if (!updated) {
    throw new CreditError("Insufficient customer credit.", 409, "INSUFFICIENT_CREDIT");
  }

  try {
    const entry = await CreditTransaction.create({
      customerId: customer._id,
      type: "CREDIT_SALE",
      amount: total,
      balanceDelta: total,
      balanceAfter: updated.outstandingAmount,
      orderId: order._id,
      orderNumber: order.orderNumber,
      dueDate: addDays(new Date(), profile.paymentTermsDays),
      recordedBy,
      exception: Boolean(exception),
      exceptionReason: exception ? exception.reason : null,
      idempotencyKey: key,
    });
    return { applied: true, entry, customer: updated, profile };
  } catch (error) {
    await incOutstanding(customer._id, -total);
    if (isDuplicateKey(error)) {
      return { applied: false, entry: await CreditTransaction.findOne({ idempotencyKey: key }) };
    }
    throw error;
  }
}

// Undo of applyCreditSale when approval fails after the debt was recorded.
async function rollbackCreditSale({ customerId, orderId }) {
  const entry = await CreditTransaction.findOneAndDelete({ idempotencyKey: `sale:${orderId}` });
  if (entry) await incOutstanding(customerId, -entry.amount);
  return Boolean(entry);
}

function parseAmount(value) {
  const amount = typeof value === "string" ? Number(value.trim()) : value;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
    throw new CreditError("Amount must be a positive number.");
  }
  if (Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6) {
    throw new CreditError("Amount cannot have more than two decimal places.");
  }
  return round2(amount);
}

function cleanText(value, max = 500) {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
}

// FIFO allocation of a payment to the customer's unpaid approved credit orders.
async function allocatePayment(customerId, amount) {
  const orders = await Order.find({
    customerId,
    status: "APPROVED",
    paymentMode: "CREDIT",
    paymentStatus: { $in: ["UNPAID", "PARTIAL"] },
  }).sort({ createdAt: 1 });
  const allocations = [];
  let remaining = amount;
  for (const order of orders) {
    if (remaining <= EPSILON) break;
    const due = round2(order.totalAmount - (order.amountPaid || 0));
    if (due <= EPSILON) continue;
    const applied = round2(Math.min(due, remaining));
    const newPaid = round2((order.amountPaid || 0) + applied);
    const result = await Order.updateOne(
      { _id: order._id, amountPaid: order.amountPaid || 0 },
      {
        $set: {
          amountPaid: newPaid,
          paymentStatus: newPaid >= order.totalAmount - EPSILON ? "PAID" : "PARTIAL",
        },
      }
    );
    if (result.modifiedCount === 1) {
      allocations.push({ orderId: order._id, orderNumber: order.orderNumber, amount: applied });
      remaining = round2(remaining - applied);
    }
  }
  return allocations;
}

async function recordPayment({
  customerId,
  amount,
  method,
  reference,
  paymentDate,
  notes,
  recordedBy,
  idempotencyKey,
}) {
  const value = parseAmount(amount);
  const paymentMethod = typeof method === "string" ? method.trim().toUpperCase() : "";
  if (!PAYMENT_METHODS.includes(paymentMethod)) {
    throw new CreditError(`Payment method must be one of ${PAYMENT_METHODS.join(", ")}.`);
  }
  const referenceText = cleanText(reference, 100);
  if (paymentMethod !== "CASH" && !referenceText) {
    throw new CreditError("A payment reference number is required for UPI, bank transfer and cheque payments.");
  }
  const date = paymentDate ? new Date(paymentDate) : new Date();
  if (Number.isNaN(date.getTime()) || date.getTime() > Date.now() + DAY_MS) {
    throw new CreditError("Payment date is invalid or in the future.");
  }
  const key = cleanText(idempotencyKey, 100);
  if (!recordedBy) throw new CreditError("The recording admin is required.");

  if (key) {
    const previous = await CreditTransaction.findOne({ idempotencyKey: `payment:${key}` });
    if (previous) return { duplicate: true, entry: previous };
  }
  const referenceKey = referenceText
    ? `${customerId}:${paymentMethod}:${referenceText.toLowerCase()}`
    : undefined;
  if (referenceKey && (await CreditTransaction.exists({ referenceKey }))) {
    throw new CreditError("A payment with this reference was already recorded.", 409, "DUPLICATE_PAYMENT");
  }

  const customer = await Customer.findById(customerId);
  if (!customer) throw new CreditError("Customer not found.", 404, "NOT_FOUND");

  // Atomic overpayment guard: only deducts when the balance covers the amount.
  const updated = await incOutstanding(customerId, -value, {
    outstandingAmount: { $gte: value - EPSILON },
  });
  if (!updated) {
    const current = round2((await Customer.findById(customerId)).outstandingAmount || 0);
    throw new CreditError(
      `Payment of INR ${value.toFixed(2)} exceeds the outstanding balance of INR ${current.toFixed(2)}.`,
      409,
      "OVERPAYMENT"
    );
  }

  let entry;
  try {
    entry = await CreditTransaction.create({
      customerId,
      type: "PAYMENT",
      amount: value,
      balanceDelta: -value,
      balanceAfter: updated.outstandingAmount,
      paymentMethod,
      reference: referenceText,
      paymentDate: date,
      notes: cleanText(notes),
      recordedBy,
      idempotencyKey: key ? `payment:${key}` : undefined,
      referenceKey,
    });
  } catch (error) {
    await incOutstanding(customerId, value);
    if (isDuplicateKey(error)) {
      if (key) {
        const previous = await CreditTransaction.findOne({ idempotencyKey: `payment:${key}` });
        if (previous) return { duplicate: true, entry: previous };
      }
      throw new CreditError("A payment with this reference was already recorded.", 409, "DUPLICATE_PAYMENT");
    }
    throw error;
  }

  const allocations = await allocatePayment(customerId, value);
  if (allocations.length) {
    entry.allocations = allocations;
    await entry.save();
  }
  return { duplicate: false, entry, outstandingAmount: updated.outstandingAmount };
}

async function recordAdjustment({ customerId, amount, direction, reason, recordedBy, idempotencyKey }) {
  const value = parseAmount(amount);
  const increase = String(direction || "").toUpperCase() === "INCREASE";
  if (!increase && String(direction || "").toUpperCase() !== "DECREASE") {
    throw new CreditError("Adjustment direction must be INCREASE or DECREASE.");
  }
  const reasonText = cleanText(reason);
  if (!reasonText) throw new CreditError("An adjustment reason is required.");
  const key = cleanText(idempotencyKey, 100);
  if (key) {
    const previous = await CreditTransaction.findOne({ idempotencyKey: `adjustment:${key}` });
    if (previous) return { duplicate: true, entry: previous };
  }
  const delta = increase ? value : -value;
  const updated = await incOutstanding(
    customerId,
    delta,
    increase ? {} : { outstandingAmount: { $gte: value - EPSILON } }
  );
  if (!updated) {
    throw new CreditError("Adjustment would make the outstanding balance negative.", 409, "NEGATIVE_BALANCE");
  }
  try {
    const entry = await CreditTransaction.create({
      customerId,
      type: "ADJUSTMENT",
      amount: value,
      balanceDelta: delta,
      balanceAfter: updated.outstandingAmount,
      notes: reasonText,
      recordedBy,
      idempotencyKey: key ? `adjustment:${key}` : undefined,
    });
    return { duplicate: false, entry };
  } catch (error) {
    await incOutstanding(customerId, -delta);
    if (isDuplicateKey(error) && key) {
      return { duplicate: true, entry: await CreditTransaction.findOne({ idempotencyKey: `adjustment:${key}` }) };
    }
    throw error;
  }
}

async function reversePayment({ transactionId, reason, recordedBy }) {
  const reasonText = cleanText(reason);
  if (!reasonText) throw new CreditError("A reversal reason is required.");
  const claimed = await CreditTransaction.findOneAndUpdate(
    { _id: transactionId, type: "PAYMENT", reversedAt: null },
    { $set: { reversedAt: new Date(), reversalReason: reasonText }, $unset: { referenceKey: 1 } },
    { new: true }
  );
  if (!claimed) {
    const existing = await CreditTransaction.findById(transactionId);
    if (!existing || existing.type !== "PAYMENT") throw new CreditError("Payment not found.", 404, "NOT_FOUND");
    throw new CreditError("This payment was already reversed.", 409, "ALREADY_REVERSED");
  }
  const updated = await incOutstanding(claimed.customerId, claimed.amount);
  const entry = await CreditTransaction.create({
    customerId: claimed.customerId,
    type: "REVERSAL",
    amount: claimed.amount,
    balanceDelta: claimed.amount,
    balanceAfter: updated ? updated.outstandingAmount : null,
    notes: reasonText,
    recordedBy,
    reversesTransactionId: claimed._id,
    idempotencyKey: `reversal:${claimed._id}`,
  });
  for (const allocation of claimed.allocations || []) {
    const order = await Order.findById(allocation.orderId);
    if (!order) continue;
    const paid = Math.max(0, round2((order.amountPaid || 0) - allocation.amount));
    await Order.updateOne(
      { _id: order._id },
      { $set: { amountPaid: paid, paymentStatus: paid <= EPSILON ? "UNPAID" : "PARTIAL" } }
    );
  }
  return { entry, reversed: claimed };
}

// ---------------------------------------------------------------- migration

// Records each existing non-zero outstandingAmount as an opening-balance entry.
// Safe to run repeatedly: the idempotency key is unique per customer, and the
// snapshot is never changed. Also materializes creditEnabled for old customers.
async function migrateOpeningBalances() {
  const customers = await Customer.find({}).lean();
  let created = 0;
  for (const customer of customers) {
    if (customer.creditEnabled === null || customer.creditEnabled === undefined) {
      await Customer.updateOne(
        { _id: customer._id, $or: [{ creditEnabled: null }, { creditEnabled: { $exists: false } }] },
        { $set: { creditEnabled: Number(customer.creditLimit || 0) > 0 } }
      );
    }
    const outstanding = round2(customer.outstandingAmount || 0);
    if (outstanding <= 0) continue;
    if (await CreditTransaction.exists({ customerId: customer._id })) continue;
    try {
      await CreditTransaction.create({
        customerId: customer._id,
        type: "OPENING_BALANCE",
        amount: outstanding,
        balanceDelta: outstanding,
        balanceAfter: outstanding,
        dueDate: addDays(new Date(), customer.paymentTermsDays ?? 15),
        notes: "Opening balance migrated from existing outstanding amount.",
        recordedBy: "system-migration",
        idempotencyKey: `opening:${customer._id}`,
      });
      created += 1;
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
    }
  }
  return { customers: customers.length, created };
}

// ---------------------------------------------------------------- summaries

async function buildAccountSummaries(customers, now = new Date()) {
  const ids = customers.map((customer) => customer._id);
  const [orders, openings] = await Promise.all([
    Order.find({
      customerId: { $in: ids },
      status: "APPROVED",
      paymentMode: "CREDIT",
      paymentStatus: { $in: ["UNPAID", "PARTIAL"] },
    })
      .select("customerId orderNumber totalAmount amountPaid dueDate")
      .lean(),
    CreditTransaction.find({ customerId: { $in: ids }, type: "OPENING_BALANCE" })
      .select("customerId dueDate")
      .lean(),
  ]);
  const byCustomer = new Map();
  for (const order of orders) {
    const key = String(order.customerId);
    if (!byCustomer.has(key)) byCustomer.set(key, []);
    byCustomer.get(key).push(order);
  }
  const openingDue = new Map(openings.map((entry) => [String(entry.customerId), entry.dueDate]));

  const summaries = new Map();
  for (const customer of customers) {
    const profile = getCreditProfile(customer);
    const unpaid = (byCustomer.get(String(customer._id)) || []).map((order) => ({
      orderNumber: order.orderNumber,
      remaining: round2(order.totalAmount - (order.amountPaid || 0)),
      dueDate: order.dueDate || null,
    }));
    const allocated = round2(unpaid.reduce((sum, item) => sum + item.remaining, 0));
    const unallocated = Math.max(0, round2(profile.outstanding - allocated));
    const dueItems = [...unpaid];
    if (unallocated > EPSILON) {
      dueItems.push({ orderNumber: null, remaining: unallocated, dueDate: openingDue.get(String(customer._id)) || null });
    }
    const dated = dueItems.filter((item) => item.dueDate);
    const nextDueDate = dated.length
      ? new Date(Math.min(...dated.map((item) => new Date(item.dueDate).getTime())))
      : null;
    const overdueAmount = round2(
      dated.filter((item) => new Date(item.dueDate) < now).reduce((sum, item) => sum + item.remaining, 0)
    );
    summaries.set(String(customer._id), {
      creditEnabled: profile.enabled,
      creditLimit: profile.limit,
      outstandingAmount: profile.outstanding,
      availableCredit: profile.availableCredit,
      paymentTermsDays: profile.paymentTermsDays,
      accountStatus: profile.accountStatus,
      utilizationPercent: profile.limit > 0 ? round2((profile.outstanding / profile.limit) * 100) : 0,
      nextDueDate,
      overdueAmount,
      isOverdue: overdueAmount > EPSILON,
      unpaidOrders: unpaid,
    });
  }
  return summaries;
}

async function getAccountSummary(customer, now = new Date()) {
  return (await buildAccountSummaries([customer], now)).get(String(customer._id));
}

module.exports = {
  CreditError,
  PAYMENT_METHODS,
  round2,
  addDays,
  getCreditProfile,
  evaluateOrderCredit,
  applyCreditSale,
  rollbackCreditSale,
  recordPayment,
  recordAdjustment,
  reversePayment,
  migrateOpeningBalances,
  ledgerBalance,
  buildAccountSummaries,
  getAccountSummary,
};
