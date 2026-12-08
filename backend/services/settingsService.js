const Setting = require("../models/Setting");

const EDITABLE = [
  "businessName", "address", "phone", "email", "gstin", "invoicePrefix", "invoiceFooter",
  "adminDisplayName", "reminderDaysBeforeDue", "notifyOnNewOrders", "notifyOnMediaFailures",
  "portalShowPrices", "portalStockVisibility", "portalAllowOrders", "portalShowInvoices", "portalShowCredit",
];

// The customer portal options with their safe defaults filled in, for
// settings documents created before these options existed.
function portalOptions(settings = {}) {
  return {
    showPrices: settings.portalShowPrices !== false,
    stockVisibility: ["HIDDEN", "AVAILABILITY", "EXACT"].includes(settings.portalStockVisibility)
      ? settings.portalStockVisibility
      : "AVAILABILITY",
    allowOrders: settings.portalAllowOrders !== false,
    // Invoices show prices, so they are offered only when prices are shown.
    showInvoices: settings.portalShowInvoices !== false && settings.portalShowPrices !== false,
    showCredit: settings.portalShowCredit === true,
  };
}

async function getBusinessSettings() {
  const existing = await Setting.findOne({ key: "business" }).lean();
  if (existing) return existing;
  try {
    return (await Setting.create({ key: "business" })).toObject();
  } catch (error) {
    if (error && error.code === 11000) return Setting.findOne({ key: "business" }).lean();
    throw error;
  }
}

async function updateBusinessSettings(input) {
  await getBusinessSettings();
  const updates = {};
  for (const field of EDITABLE) {
    if (input[field] !== undefined) updates[field] = input[field];
  }
  return Setting.findOneAndUpdate({ key: "business" }, { $set: updates }, { new: true, runValidators: true }).lean();
}

module.exports = { getBusinessSettings, updateBusinessSettings, portalOptions, EDITABLE };
