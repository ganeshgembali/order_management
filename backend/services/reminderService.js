// Payment reminders built from ledger-backed account summaries. Sending is
// always an explicit administrator action.
const Customer = require("../models/Customer");
const Message = require("../models/Message");
const AuditLog = require("../models/AuditLog");
const { buildAccountSummaries } = require("./creditService");
const { getBusinessSettings } = require("./settingsService");
const { sendTwilioWhatsAppText, sendTwilioWhatsAppTemplate } = require("./twilioWhatsAppService");
const { audit } = require("./auditService");

const DAY = 24 * 60 * 60 * 1000;
const money = (value) => `INR ${Number(value || 0).toFixed(2)}`;
const date = (value) => (value ? new Date(value).toISOString().slice(0, 10) : null);

class ReminderError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}

async function listReminderCandidates(now = new Date()) {
  const settings = await getBusinessSettings();
  const customers = await Customer.find({ outstandingAmount: { $gt: 0 } }).lean();
  const summaries = await buildAccountSummaries(customers, now);
  const horizon = now.getTime() + Number(settings.reminderDaysBeforeDue || 0) * DAY;
  const rows = [];
  for (const customer of customers) {
    const summary = summaries.get(String(customer._id));
    const reason = summary.isOverdue
      ? "OVERDUE"
      : summary.nextDueDate && new Date(summary.nextDueDate).getTime() <= horizon
        ? "DUE_SOON"
        : "OUTSTANDING";
    const lastInbound = await Message.findOne({ customerId: customer._id, direction: "INBOUND" })
      .sort({ createdAt: -1 }).select("createdAt").lean();
    const lastReminder = await AuditLog.findOne({ action: "PAYMENT_REMINDER_SENT", entityId: String(customer._id) })
      .sort({ createdAt: -1 }).select("createdAt").lean();
    rows.push({
      _id: customer._id,
      name: customer.name,
      whatsappPhone: customer.whatsappPhone,
      reason,
      outstandingAmount: summary.outstandingAmount,
      overdueAmount: summary.overdueAmount,
      nextDueDate: summary.nextDueDate,
      withinServiceWindow: Boolean(lastInbound && now - new Date(lastInbound.createdAt) < DAY),
      lastReminderAt: lastReminder ? lastReminder.createdAt : null,
    });
  }
  const order = { OVERDUE: 0, DUE_SOON: 1, OUTSTANDING: 2 };
  return rows.sort((a, b) => order[a.reason] - order[b.reason] || b.outstandingAmount - a.outstandingAmount);
}

async function sendPaymentReminder(customerId, { actor = "Admin", now = new Date(), deps = {} } = {}) {
  const customer = await Customer.findById(customerId).lean();
  if (!customer) throw new ReminderError("Customer not found.", 404);
  const [summary] = [...(await buildAccountSummaries([customer], now)).values()];
  if (!(summary.outstandingAmount > 0)) throw new ReminderError("This customer has no outstanding balance.");
  const recent = await AuditLog.findOne({
    action: "PAYMENT_REMINDER_SENT",
    entityId: String(customer._id),
    createdAt: { $gt: new Date(now.getTime() - 20 * 60 * 60 * 1000) },
  }).lean();
  if (recent) throw new ReminderError("A reminder was already sent to this customer in the last 20 hours.");

  const business = await getBusinessSettings();
  const lastInbound = await Message.findOne({ customerId: customer._id, direction: "INBOUND" })
    .sort({ createdAt: -1 }).select("createdAt").lean();
  const inWindow = Boolean(lastInbound && now - new Date(lastInbound.createdAt) < DAY);
  const text = [
    `Payment reminder from ${business.businessName}.`,
    `Your outstanding balance is ${money(summary.outstandingAmount)}.`,
    summary.isOverdue ? `${money(summary.overdueAmount)} is overdue.` : null,
    summary.nextDueDate ? `Next due date: ${date(summary.nextDueDate)}.` : null,
    "Partial payments are welcome. If you have already paid, please reply with the payment reference.",
  ].filter(Boolean).join(" ");

  const sendText = deps.sendText || sendTwilioWhatsAppText;
  const sendTemplate = deps.sendTemplate || sendTwilioWhatsAppTemplate;
  let sent;
  let channel;
  if (inWindow) {
    sent = await sendText(customer.whatsappPhone, text);
    channel = "SESSION_MESSAGE";
  } else if (process.env.TWILIO_REMINDER_CONTENT_SID) {
    sent = await sendTemplate(customer.whatsappPhone, process.env.TWILIO_REMINDER_CONTENT_SID, {
      1: customer.name || "Customer",
      2: money(summary.outstandingAmount),
      3: date(summary.nextDueDate) || "-",
    });
    channel = "TEMPLATE";
  } else {
    throw new ReminderError(
      "The customer has not messaged in the last 24 hours, so WhatsApp requires an approved template. Set TWILIO_REMINDER_CONTENT_SID to send reminders outside the service window."
    );
  }
  await Message.create({
    provider: "TWILIO",
    messageId: sent.sid,
    direction: "OUTBOUND",
    recipientPhone: customer.whatsappPhone,
    type: "text",
    text: channel === "TEMPLATE" ? `[Template reminder] ${text}` : text,
    deliveryStatus: "accepted",
    processingStatus: "PROCESSED",
    customerId: customer._id,
  });
  await audit("PAYMENT_REMINDER_SENT", {
    actor,
    entityType: "Customer",
    entityId: customer._id,
    summary: `Payment reminder sent (${channel}) for ${money(summary.outstandingAmount)}`,
    details: { channel, outstandingAmount: summary.outstandingAmount, overdueAmount: summary.overdueAmount },
  });
  return { channel, messageId: sent.sid, text };
}

module.exports = { listReminderCandidates, sendPaymentReminder, ReminderError };
