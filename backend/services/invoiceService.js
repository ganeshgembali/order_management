// PDF invoices for approved orders. All figures come from the stored order,
// customer and credit records; nothing is recalculated from current prices.
const PDFDocument = require("pdfkit");
const Order = require("../models/Order");
const Customer = require("../models/Customer");
const Counter = require("../models/Counter");
const { getBusinessSettings } = require("./settingsService");

const money = (value) => `INR ${Number(value || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const date = (value) => (value ? new Date(value).toISOString().slice(0, 10) : "-");

// Assigns the invoice number once, atomically; later calls reuse it.
async function ensureInvoiceNumber(order, prefix) {
  if (order.invoiceNumber) return order;
  const year = new Date(order.approval?.approvedAt || Date.now()).getFullYear();
  const counter = await Counter.findOneAndUpdate(
    { _id: `invoice-number-${year}` },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );
  const number = `${prefix || "INV"}-${year}-${String(counter.seq).padStart(5, "0")}`;
  const updated = await Order.findOneAndUpdate(
    { _id: order._id, $or: [{ invoiceNumber: { $exists: false } }, { invoiceNumber: null }] },
    { $set: { invoiceNumber: number, invoiceIssuedAt: new Date() } },
    { new: true }
  );
  return updated || Order.findById(order._id);
}

function renderInvoice({ order, customer, business }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 48, info: { Title: `Invoice ${order.invoiceNumber}` } });
    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    doc.fontSize(18).font("Helvetica-Bold").text(business.businessName || "TradeFlow AI");
    doc.font("Helvetica").fontSize(9).fillColor("#4b5563");
    for (const line of [business.address, business.phone, business.email, business.gstin && `GSTIN: ${business.gstin}`]) {
      if (line) doc.text(line);
    }
    doc.moveDown().fillColor("#111827").fontSize(14).font("Helvetica-Bold").text("TAX INVOICE", { align: "right" });
    doc.font("Helvetica").fontSize(10);
    doc.text(`Invoice: ${order.invoiceNumber}`, { align: "right" });
    doc.text(`Invoice date: ${date(order.invoiceIssuedAt)}`, { align: "right" });
    doc.text(`Order: ${order.orderNumber}`, { align: "right" });
    doc.moveDown();
    doc.font("Helvetica-Bold").text("Bill to");
    doc.font("Helvetica").text(customer.name || "Customer").text(customer.whatsappPhone);
    doc.moveDown();

    const columns = [48, 290, 360, 450];
    const header = (y) => {
      doc.font("Helvetica-Bold").fontSize(9);
      ["Product", "Quantity", "Unit price", "Amount"].forEach((title, index) =>
        doc.text(title, columns[index], y, { width: index === 0 ? 230 : 90, align: index === 0 ? "left" : "right" })
      );
      doc.moveTo(48, y + 14).lineTo(547, y + 14).strokeColor("#d1d5db").stroke();
      return y + 20;
    };
    let y = header(doc.y);
    doc.font("Helvetica").fontSize(9);
    for (const item of order.items) {
      if (y > 740) { doc.addPage(); y = header(60); doc.font("Helvetica").fontSize(9); }
      doc.text(item.productName, columns[0], y, { width: 230 });
      doc.text(`${item.quantity} ${item.unit}`, columns[1], y, { width: 90, align: "right" });
      doc.text(money(item.unitPrice), columns[2], y, { width: 90, align: "right" });
      doc.text(money(item.subtotal), columns[3], y, { width: 90, align: "right" });
      y = Math.max(doc.y, y + 14) + 4;
    }
    doc.moveTo(48, y).lineTo(547, y).stroke();
    y += 8;
    const paid = Number(order.amountPaid || 0);
    const outstanding = Math.max(0, Number(order.totalAmount) - paid);
    const rows = [
      ["Total", money(order.totalAmount)],
      ["Payment mode", String(order.paymentMode || "CREDIT").replace("_", " ")],
      ["Amount paid", money(paid)],
      ["Outstanding", money(outstanding)],
      ["Due date", outstanding > 0 ? date(order.dueDate) : "-"],
    ];
    for (const [label, value] of rows) {
      doc.font(label === "Total" ? "Helvetica-Bold" : "Helvetica").text(label, 330, y, { width: 120 });
      doc.text(value, 450, y, { width: 90, align: "right" });
      y += 15;
    }
    doc.moveDown(3).font("Helvetica").fontSize(9).fillColor("#4b5563").text(business.invoiceFooter || "", 48, y + 20);
    doc.end();
  });
}

async function generateInvoice(orderId) {
  let order = await Order.findById(orderId);
  if (!order) throw Object.assign(new Error("Order not found."), { status: 404 });
  if (order.status !== "APPROVED") {
    throw Object.assign(new Error("Invoices are issued only for approved orders."), { status: 409 });
  }
  const business = await getBusinessSettings();
  order = await ensureInvoiceNumber(order, business.invoicePrefix);
  const customer = await Customer.findById(order.customerId).lean();
  if (!customer) throw Object.assign(new Error("Customer not found."), { status: 404 });
  const pdf = await renderInvoice({ order, customer, business });
  return { pdf, invoiceNumber: order.invoiceNumber };
}

module.exports = { generateInvoice, ensureInvoiceNumber };
