const mongoose = require("mongoose");
const Customer = require("../models/Customer");
const Product = require("../models/Product");
const Message = require("../models/Message");
const Conversation = require("../models/Conversation");
const Order = require("../models/Order");
const CreditTransaction = require("../models/CreditTransaction");
const MediaJob = require("../models/MediaJob");

async function connectDatabase() {
  const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;

  if (!mongoUri) {
    console.warn("MONGO_URI or MONGODB_URI is not configured; continuing without MongoDB.");
    return null;
  }

  await mongoose.connect(mongoUri);
  await Promise.all([
    CreditTransaction.init(),
    MediaJob.init(),
    Customer.init(),
    Product.init(),
    Message.init(),
    Conversation.init(),
    Order.init(),
  ]);
  console.log("MongoDB connected");
  return mongoose.connection;
}

module.exports = connectDatabase;
