const mongoose = require("mongoose");
const { normalizeWhatsAppPhone } = require("../services/phoneNumberService");

const customerSchema = new mongoose.Schema(
  {
    whatsappPhone: {
      type: String,
      required: true,
      unique: true,
      set: normalizeWhatsAppPhone,
      validate: {
        validator: (value) => /^\+[1-9]\d{7,14}$/.test(value),
        message: "WhatsApp phone number must be in international format.",
      },
    },
    name: {
      type: String,
      default: null,
      trim: true,
    },
    registrationStatus: {
      type: String,
      enum: ["PENDING", "REGISTERED", "COMPLETED"],
      default: "PENDING",
    },
    currentStep: {
      type: String,
      enum: ["ASK_NAME", "WAITING_FOR_NAME", "READY", "NORMAL"],
      default: "ASK_NAME",
    },
    preferredLanguage: {
      type: String,
      default: null,
    },
    creditLimit: {
      type: Number,
      min: 0,
      default: 0,
    },
    outstandingAmount: {
      type: Number,
      min: 0,
      default: 0,
    },
  },
  { timestamps: true, collection: "customers" }
);

module.exports =
  mongoose.models.Customer || mongoose.model("Customer", customerSchema);
