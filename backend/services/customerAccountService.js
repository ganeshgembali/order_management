// WhatsApp replies about the sender's own orders and credit account.
//
// Every value comes from MongoDB records of the customer identified by the
// authenticated WhatsApp sender. Nothing here accepts a customer reference from
// the LLM, and the reply text is rendered by the backend, so the model cannot
// introduce or alter an amount, status or date.

const Order = require("../models/Order");
const { getAccountSummary, round2 } = require("./creditService");

const OPEN_STATUSES = ["PENDING_APPROVAL", "ON_HOLD", "NEEDS_CLARIFICATION", "PROCESSING"];

const ORDER_STATUS_REGEX =
  /\b(order\s+status|status\s+of\s+(?:my|the)\s+order|where\s+is\s+my\s+order|(?:is|has|was)\s+my\s+order|my\s+(?:latest|last|recent|newest)\s+order|(?:show|track|check)\s+(?:my\s+)?(?:latest\s+|last\s+)?orders?|what\s+happened\s+to\s+(?:my\s+)?order)\b|ORD-\d{4}-\d{3,}/i;
const CREDIT_REGEX =
  /\b(how\s+much\s+(?:do\s+)?i\s+owe|outstanding|my\s+balance|available\s+credit|credit\s+(?:limit|balance|available)|how\s+much\s+credit|amount\s+due)\b/i;
const PAYMENT_DUE_REGEX =
  /\b(payment\s+due|when\s+(?:is|do|should).{0,30}\b(?:due|pay)|due\s+date|overdue|pay\s+(?:part|partial|half)|part\s+payment|partial\s+payment)\b/i;
const LATEST_REGEX = /\b(latest|last|recent|newest)\b/i;

// Deterministic backup for messages the model may misclassify. It never turns
// an order request into an account question.
function detectAccountIntent(text) {
  const value = String(text || "");
  if (ORDER_STATUS_REGEX.test(value)) return "CHECK_ORDER_STATUS";
  if (PAYMENT_DUE_REGEX.test(value)) return "CHECK_PAYMENT_DUE";
  if (CREDIT_REGEX.test(value)) return "CHECK_CREDIT";
  return null;
}

function money(amount) {
  return `INR ${round2(amount).toFixed(2)}`;
}

function formatDate(date) {
  return new Date(date).toISOString().slice(0, 10);
}

function statusLabel(order) {
  switch (order.status) {
    case "PENDING_APPROVAL":
      return "Pending admin approval";
    case "ON_HOLD":
      return "On hold";
    case "NEEDS_CLARIFICATION":
      return "Awaiting stock clarification";
    case "PROCESSING":
      return "Being processed";
    case "APPROVED":
      return "Approved";
    case "REJECTED":
      return "Rejected";
    case "CANCELLED":
      return "Cancelled";
    case "FULFILLED":
      return "Fulfilled";
    default:
      return order.status;
  }
}

function formatOrderStatus(order) {
  const lines = [
    `Order ${order.orderNumber}: ${statusLabel(order)}`,
    ...order.items.map((item) => `- ${item.productName}: ${item.quantity} ${item.unit}`),
    `Total: ${money(order.totalAmount)}`,
  ];
  const due = round2(order.totalAmount - (order.amountPaid || 0));
  if (order.status === "APPROVED") {
    if (order.paymentMode === "CREDIT") {
      lines.push(`Payment: credit order, ${String(order.paymentStatus || "UNPAID").toLowerCase()}`);
      lines.push(`Paid: ${money(order.amountPaid || 0)}`);
      if (due > 0.005) lines.push(`Due amount: ${money(due)}`);
      if (order.dueDate && due > 0.005) lines.push(`Payment due date: ${formatDate(order.dueDate)}`);
    } else {
      lines.push(`Payment: ${order.paymentMode.replace("_", " ").toLowerCase()}, ${String(order.paymentStatus).toLowerCase()}`);
    }
  } else if (["PENDING_APPROVAL", "ON_HOLD", "NEEDS_CLARIFICATION"].includes(order.status)) {
    lines.push("Payment: not yet charged; this is an order request awaiting approval.");
  }
  if (order.status === "ON_HOLD" && order.approval && order.approval.heldReason) {
    lines.push(`Reason on hold: ${order.approval.heldReason}`);
  }
  if (order.status === "REJECTED" && order.approval && order.approval.rejectionReason) {
    lines.push(`Reason: ${order.approval.rejectionReason}`);
  }
  return lines.join("\n");
}

// Picks the order(s) a status question refers to, always scoped to the customer.
async function resolveOrderStatusReply({ customer, orderNumber, text }, deps = {}) {
  const OrderModel = deps.Order || Order;
  const scope = { customerId: customer._id };
  if (orderNumber) {
    const order = await OrderModel.findOne({
      ...scope,
      orderNumber: String(orderNumber).trim().toUpperCase(),
    }).lean();
    return order
      ? formatOrderStatus(order)
      : "I could not find that order in your account. Please check the order number and send it again.";
  }

  const recent = await OrderModel.find(scope).sort({ createdAt: -1 }).limit(5).lean();
  if (!recent.length) return "You do not have any orders yet. Send the products and quantities you need to place one.";
  if (LATEST_REGEX.test(String(text || ""))) return formatOrderStatus(recent[0]);

  const open = recent.filter((order) => OPEN_STATUSES.includes(order.status));
  if (open.length === 1) return formatOrderStatus(open[0]);
  if (open.length > 1) {
    return [
      "You have more than one open order. Which one do you mean?",
      ...open.map((order) => `- ${order.orderNumber}: ${statusLabel(order)}`),
      "Reply with the order number.",
    ].join("\n");
  }
  return formatOrderStatus(recent[0]);
}

async function buildCreditReply(customer, deps = {}) {
  const summary = await (deps.getAccountSummary || getAccountSummary)(customer);
  if (!summary.creditEnabled) {
    return summary.outstandingAmount > 0
      ? `Credit is not enabled for your account. Your outstanding balance is ${money(summary.outstandingAmount)}.`
      : "Credit is not enabled for your account. Please contact the shop to arrange credit.";
  }
  const lines = [
    `Credit limit: ${money(summary.creditLimit)}`,
    `Outstanding balance: ${money(summary.outstandingAmount)}`,
    `Available credit: ${money(summary.availableCredit)}`,
  ];
  if (summary.accountStatus !== "ACTIVE") {
    lines.push(`Account status: ${summary.accountStatus.toLowerCase()}`);
  }
  return lines.join("\n");
}

async function buildPaymentDueReply(customer, deps = {}) {
  const summary = await (deps.getAccountSummary || getAccountSummary)(customer);
  if (summary.outstandingAmount <= 0.005) return "You have no outstanding payment. Your balance is INR 0.00.";
  const lines = [`Outstanding balance: ${money(summary.outstandingAmount)}`];
  if (summary.nextDueDate) lines.push(`Next payment due date: ${formatDate(summary.nextDueDate)}`);
  else lines.push("No payment due date is recorded yet.");
  if (summary.isOverdue) lines.push(`Overdue amount: ${money(summary.overdueAmount)}`);
  lines.push("Partial payments are accepted. After you pay, an administrator records the payment and your balance is updated.");
  return lines.join("\n");
}

module.exports = {
  detectAccountIntent,
  resolveOrderStatusReply,
  buildCreditReply,
  buildPaymentDueReply,
  formatOrderStatus,
};
