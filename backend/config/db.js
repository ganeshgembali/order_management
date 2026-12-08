const mongoose = require("mongoose");
const Customer = require("../models/Customer");
const Product = require("../models/Product");
const Message = require("../models/Message");
const Conversation = require("../models/Conversation");
const Order = require("../models/Order");
const CreditTransaction = require("../models/CreditTransaction");
const MediaJob = require("../models/MediaJob");
const AuthSession = require("../models/AuthSession");
const LoginThrottle = require("../models/LoginThrottle");
const CustomerAccount = require("../models/CustomerAccount");
const PortalInvitation = require("../models/PortalInvitation");
const PortalOrderRequest = require("../models/PortalOrderRequest");
const { runMigrations } = require("./migrations");

async function connectDatabase() {
  const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;

  if (!mongoUri) {
    console.warn("MONGO_URI or MONGODB_URI is not configured; continuing without MongoDB.");
    return null;
  }

  await mongoose.connect(mongoUri);
  // Index changes run before the models build their indexes.
  await runMigrations();
  await Promise.all([
    CreditTransaction.init(),
    MediaJob.init(),
    Customer.init(),
    Product.init(),
    Message.init(),
    Conversation.init(),
    Order.init(),
    AuthSession.init(),
    LoginThrottle.init(),
    CustomerAccount.init(),
    PortalInvitation.init(),
    PortalOrderRequest.init(),
  ]);
  console.log("MongoDB connected");
  return mongoose.connection;
}

module.exports = connectDatabase;
