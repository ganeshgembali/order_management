const Setting = require("../models/Setting");

const EDITABLE = [
  "businessName", "address", "phone", "email", "gstin", "invoicePrefix", "invoiceFooter",
  "adminDisplayName", "reminderDaysBeforeDue", "notifyOnNewOrders", "notifyOnMediaFailures",
];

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

module.exports = { getBusinessSettings, updateBusinessSettings, EDITABLE };
