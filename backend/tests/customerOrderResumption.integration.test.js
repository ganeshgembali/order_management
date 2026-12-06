require("dotenv").config({
  path: require("node:path").resolve(__dirname, "..", ".env"),
});

const {
  parseMongoTestUri,
  assertOwnedTestDatabase,
} = require("../config/testMongoConfig");
const integrationEnabled =
  process.env.RUN_ORDER_WORKFLOW_INTEGRATION === "1";
const integrationMongoConfig = integrationEnabled
  ? parseMongoTestUri(process.env.TEST_MONGO_URI, {
      expectedDatabaseName: process.env.TEST_MONGO_EXPECTED_DATABASE,
      allowedHostname: process.env.TEST_MONGO_ALLOWED_HOSTNAME,
    })
  : null;

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { after, before, beforeEach, describe, test } = require("node:test");
const mongoose = require("mongoose");

const Customer = require("../models/Customer");
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const Order = require("../models/Order");
const Product = require("../models/Product");
const { handleIncomingCustomerMessage } = require("../services/customerRegistrationService");
const { healthCheck } = require("../services/aiServiceClient");
const { reindexProduct } = require("../services/productService");
const { approveOrder, rejectOrder } = require("../services/orderService");
const {
  parseTwilioForm,
  processTwilioIncomingMessage,
} = require("../controllers/twilioWebhookController");

const twilioEnvironment = {};
const TEST_DATABASE_MARKER = "__order_workflow_test_owner";
const TEST_DATABASE_LOCK_ID = "workflow-test-owner";
const integrationRunId = crypto.randomUUID();
const applicationModels = [Customer, Conversation, Message, Order, Product];
const twilioTestSettings = {
  TWILIO_ACCOUNT_SID: "test-account-sid",
  TWILIO_AUTH_TOKEN: "integration-test-token",
  TWILIO_WHATSAPP_FROM: "whatsapp:+14155238886",
};

function createSender() {
  const sentMessages = [];
  let sequence = 0;
  const sendTwilio = async (to, text) => {
    sequence += 1;
    const message = {
      sid: `SM-IT-${sequence}`,
      status: "queued",
      to: `whatsapp:${String(to).replace(/^whatsapp:/i, "")}`,
      from: "whatsapp:+14155238886",
      body: text,
    };
    sentMessages.push(message);
    return message;
  };
  return {
    sentMessages,
    sendTwilio,
    sendText: async (to, text) => {
      const sent = await sendTwilio(to, text);
      return { messages: [{ id: sent.sid }] };
    },
  };
}

function newMessageSid() {
  return `SM${crypto.randomBytes(16).toString("hex").toUpperCase()}`;
}

async function seedProduct(overrides = {}) {
  const product = await Product.create({
    productCode: "IT-MAGGI-12",
    name: "Maggi Noodles 12-Pack Box",
    aliases: ["maggi", "maggi noodles", "maggi box"],
    brand: "Maggi",
    category: "Instant Food",
    description: "Test catalog product for order workflow integration.",
    packSize: 12,
    unit: "box",
    price: 137.5,
    unitPrice: 137.5,
    stock: 50,
    stockQuantity: 50,
    reorderLevel: 5,
    isActive: true,
    ...overrides,
  });
  let indexed;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      indexed = await reindexProduct(product._id);
      break;
    } catch (error) {
      const transient =
        /AI service returned invalid JSON|Unable to connect to the AI service|AI service returned HTTP 5\d\d/.test(
          error.message
        );
      if (!transient || attempt === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    }
  }
  assert.equal(indexed.dimensions, 1024);
  return product;
}

async function createInboundMessage(phone, text, provider = "TWILIO") {
  return Message.create({
    provider,
    messageId: newMessageSid(),
    direction: "INBOUND",
    senderPhone: phone,
    recipientPhone: "+14155238886",
    type: "text",
    text,
    processingStatus: "PROCESSING",
  });
}

async function createRegisteredCustomer(phone, creditLimit = 100000) {
  return Customer.create({
    whatsappPhone: phone,
    name: "Integration Customer",
    registrationStatus: "COMPLETED",
    currentStep: "NORMAL",
    creditLimit,
    outstandingAmount: 0,
  });
}

describe(
  "real MongoDB and AI order workflow integration",
  { skip: !integrationEnabled },
  () => {
    let connected = false;
    let ownsTestDatabase = false;
    let sender;
    let product;

    async function acquireTestDatabaseOwnership() {
      assertOwnedTestDatabase(
        mongoose.connection.name,
        integrationMongoConfig.databaseName
      );
      const database = mongoose.connection.db;
      const expectedCollections = new Set([
        ...applicationModels.map((model) => model.collection.name),
        TEST_DATABASE_MARKER,
      ]);
      const collections = await database
        .listCollections({}, { nameOnly: true })
        .toArray();
      const unexpected = collections.find(
        (collection) => !expectedCollections.has(collection.name)
      );
      if (unexpected) {
        throw new Error(
          "Refusing to use a test database containing an unexpected collection."
        );
      }

      for (const model of applicationModels) {
        if (
          collections.some(
            (collection) => collection.name === model.collection.name
          ) &&
          (await database.collection(model.collection.name).countDocuments({})) > 0
        ) {
          throw new Error(
            "Refusing to use a test database containing existing application data."
          );
        }
      }
      if (
        collections.some(
          (collection) => collection.name === TEST_DATABASE_MARKER
        ) &&
        (await database.collection(TEST_DATABASE_MARKER).countDocuments({})) > 0
      ) {
        throw new Error(
          "Refusing to use a test database containing an existing ownership marker."
        );
      }

      try {
        await database
          .collection(TEST_DATABASE_MARKER)
          .insertOne({ _id: TEST_DATABASE_LOCK_ID, runId: integrationRunId });
      } catch (error) {
        if (error && error.code === 11000) {
          throw new Error(
            "Refusing to use a test database that is already owned by another run."
          );
        }
        throw new Error(
          "Unable to acquire the test database ownership lock; verify database-scoped write permission."
        );
      }
      ownsTestDatabase = true;
    }

    async function assertTestDatabaseOwnership() {
      assertOwnedTestDatabase(
        mongoose.connection.name,
        integrationMongoConfig.databaseName
      );
      const marker = await mongoose.connection.db
        .collection(TEST_DATABASE_MARKER)
        .findOne({ _id: TEST_DATABASE_LOCK_ID, runId: integrationRunId });
      if (!marker) {
        throw new Error(
          "Refusing to modify a test database without this run's ownership lock."
        );
      }
    }

    before(async () => {
      for (const [key, value] of Object.entries(twilioTestSettings)) {
        twilioEnvironment[key] = process.env[key];
        process.env[key] = value;
      }

      try {
        await mongoose.connect(integrationMongoConfig.uri, {
          serverSelectionTimeoutMS: 15000,
        });
      } catch (error) {
        throw new Error(
          `Unable to connect to the configured test MongoDB (${error instanceof Error ? error.name : "UnknownError"}).`
        );
      }
      connected = true;
      await acquireTestDatabaseOwnership();
      await Promise.all([
        Customer.init(),
        Conversation.init(),
        Message.init(),
        Order.init(),
        Product.init(),
      ]);
      await healthCheck();
    });

    after(async () => {
      try {
        if (connected) {
          try {
            if (ownsTestDatabase) {
              await assertTestDatabaseOwnership();
              await Promise.all(
                applicationModels.map((model) => model.deleteMany({}))
              );
              await mongoose.connection.db
                .collection(TEST_DATABASE_MARKER)
                .deleteOne({
                  _id: TEST_DATABASE_LOCK_ID,
                  runId: integrationRunId,
                });
            }
          } finally {
            await mongoose.disconnect();
          }
        }
      } finally {
        for (const key of Object.keys(twilioTestSettings)) {
          if (twilioEnvironment[key] === undefined) delete process.env[key];
          else process.env[key] = twilioEnvironment[key];
        }
      }
    });

    beforeEach(async () => {
      await assertTestDatabaseOwnership();
      await Promise.all(applicationModels.map((model) => model.deleteMany({})));
      sender = createSender();
      product = await seedProduct();
    });

    test("new customer registration resumes the original order message", async () => {
      const phone = "+15551230001";
      const originalMessage = await createInboundMessage(phone, "I need 10 maggi");

      await handleIncomingCustomerMessage(originalMessage, sender.sendText);

      let customer = await Customer.findOne({ whatsappPhone: phone });
      let conversation = await Conversation.findOne({
        customerId: customer._id,
      });
      assert.equal(customer.registrationStatus, "PENDING");
      assert.equal(customer.currentStep, "ASK_NAME");
      assert.equal(String(conversation.originalMessageId), String(originalMessage._id));
      assert.equal(
        (await Message.findById(conversation.originalMessageId)).messageId,
        originalMessage.messageId
      );
      assert.match(sender.sentMessages[0].body, /reply with your name/i);

      customer.creditLimit = 100000;
      await customer.save();
      const nameMessage = await createInboundMessage(phone, "Ganesh");
      await handleIncomingCustomerMessage(nameMessage, sender.sendText);

      customer = await Customer.findById(customer._id);
      conversation = await Conversation.findById(conversation._id);
      const order = await Order.findOne({
        conversationId: conversation._id,
        originalMessageId: originalMessage._id,
      });
      assert.equal(customer.name, "Ganesh");
      assert.equal(customer.registrationStatus, "COMPLETED");
      assert.equal(customer.currentStep, "NORMAL");
      assert.equal(
        String(conversation.registrationCompletionMessageId),
        String(nameMessage._id)
      );
      assert.ok(order);
      assert.equal(String(order.originalMessageId), String(originalMessage._id));
      assert.notEqual(String(order.originalMessageId), String(nameMessage._id));
      assert.equal(order.status, "PENDING_APPROVAL");
      assert.equal(order.items[0].unitPrice, product.price);
      assert.equal(order.totalAmount, order.items[0].quantity * product.price);
      assert.equal(order.customerReceiptStatus, "SENT");
      assert.equal(
        await Customer.countDocuments({ whatsappPhone: phone }),
        1
      );
      assert.match(sender.sentMessages.at(-1).body, new RegExp(order.orderNumber));
      assert.match(sender.sentMessages.at(-1).body, /Pending admin approval/i);
      assert.match(sender.sentMessages.at(-1).body, /not a confirmed order/i);
      assert.equal(
        await Order.countDocuments({
          conversationId: conversation._id,
          originalMessageId: originalMessage._id,
        }),
        1
      );
    });

    test("registered customer order is processed directly", async () => {
      const phone = "+15551230002";
      const customer = await createRegisteredCustomer(phone);
      const originalMessage = await createInboundMessage(
        phone,
        "I need 2 Maggi boxes"
      );

      await handleIncomingCustomerMessage(originalMessage, sender.sendText);

      const order = await Order.findOne({ originalMessageId: originalMessage._id });
      assert.ok(order);
      assert.equal(order.customerId.toString(), customer._id.toString());
      assert.equal(order.items[0].unitPrice, product.price);
      assert.equal(order.totalAmount, order.items[0].quantity * product.price);
      assert.equal(order.status, "PENDING_APPROVAL");
    });

    test("ambiguous product matching persists candidates and asks for clarification", async () => {
      await Product.deleteOne({ productCode: "IT-MAGGI-12" });
      await seedProduct({
        productCode: "IT-MAGGI-24",
        name: "Ambiguous Maggi 24-Pack Box",
        aliases: ["ambiguous maggi"],
        packSize: 24,
      });
      await seedProduct({
        productCode: "IT-MAGGI-36",
        name: "Ambiguous Maggi 36-Pack Box",
        aliases: ["ambiguous maggi"],
        packSize: 36,
      });
      const phone = "+15551230003";
      await createRegisteredCustomer(phone);
      const message = await createInboundMessage(
        phone,
        "I need 1 box of ambiguous maggi"
      );

      await handleIncomingCustomerMessage(message, sender.sendText);

      const conversation = await Conversation.findOne({
        customerId: (await Customer.findOne({ whatsappPhone: phone }))._id,
      });
      assert.equal(
        conversation.pendingClarification.kind,
        "PRODUCT_VARIANT"
      );
      assert.ok(conversation.pendingClarification.candidates.length >= 2);
      assert.match(sender.sentMessages.at(-1).body, /Which/i);
      assert.equal(
        String(conversation.originalMessageId),
        String(message._id)
      );
      assert.equal(await Order.countDocuments({}), 0);
    });

    test("insufficient stock asks about the actual available quantity", async () => {
      product.stock = 1;
      product.stockQuantity = 1;
      await product.save();
      const phone = "+15551230004";
      await createRegisteredCustomer(phone);
      const message = await createInboundMessage(
        phone,
        "I need 5 Maggi boxes"
      );

      await handleIncomingCustomerMessage(message, sender.sendText);

      const conversation = await Conversation.findOne({
        customerId: (await Customer.findOne({ whatsappPhone: phone }))._id,
      });
      assert.equal(conversation.pendingClarification.kind, "STOCK");
      assert.equal(conversation.pendingClarification.availableStock, 1);
      assert.match(sender.sentMessages.at(-1).body, /Only 1 box/i);
      assert.equal(await Order.countDocuments({}), 0);
    });

    test("insufficient credit creates an on-hold order with actual credit details", async () => {
      const phone = "+15551230005";
      await createRegisteredCustomer(phone, 10);
      const message = await createInboundMessage(
        phone,
        "I need 1 Maggi box"
      );

      await handleIncomingCustomerMessage(message, sender.sendText);

      const order = await Order.findOne({ originalMessageId: message._id });
      assert.ok(order);
      assert.equal(order.status, "ON_HOLD");
      assert.equal(order.creditValidation.status, "INSUFFICIENT");
      assert.equal(order.items[0].unitPrice, product.price);
      assert.match(sender.sentMessages.at(-1).body, /available credit/i);
      assert.match(sender.sentMessages.at(-1).body, /not approved or confirmed/i);
    });

    test("duplicate Twilio MessageSid creates and replies to one order only", async () => {
      const phone = "+15551230006";
      await createRegisteredCustomer(phone);
      const form = {
        AccountSid: twilioTestSettings.TWILIO_ACCOUNT_SID,
        From: `whatsapp:${phone}`,
        To: "whatsapp:+14155238886",
        Body: "I need 2 Maggi boxes",
        MessageSid: newMessageSid(),
        NumMedia: "0",
      };
      const parsed = parseTwilioForm(form);
      const dependencies = {
        sendMessage: sender.sendTwilio,
        mediaDownloader: async () => {
          throw new Error("Media downloader should not be called for text.");
        },
      };

      const first = await processTwilioIncomingMessage(parsed, dependencies);
      const second = await processTwilioIncomingMessage(parsed, dependencies);

      assert.equal(first.duplicate, false);
      assert.equal(second.duplicate, true);
      assert.equal(
        await Message.countDocuments({
          provider: "TWILIO",
          messageId: form.MessageSid,
        }),
        1
      );
      assert.equal(
        await Order.countDocuments({
          originalMessageId: first.message._id,
        }),
        1
      );
      assert.equal(
        sender.sentMessages.filter((message) =>
          message.body.includes("Pending admin approval")
        ).length,
        1
      );
    });

    test("admin approval rechecks balances and sends one Twilio confirmation", async () => {
      const phone = "+15551230007";
      const customer = await createRegisteredCustomer(phone);
      const originalMessage = await createInboundMessage(
        phone,
        "I need 2 Maggi boxes"
      );
      await handleIncomingCustomerMessage(originalMessage, sender.sendText);

      const order = await Order.findOne({
        originalMessageId: originalMessage._id,
      });
      const originalStock = product.stock;
      const firstApproval = await approveOrder(order._id, "Integration Admin", {
        sendTwilioWhatsAppText: sender.sendTwilio,
      });
      const secondApproval = await approveOrder(order._id, "Integration Admin", {
        sendTwilioWhatsAppText: sender.sendTwilio,
      });

      const updatedProduct = await Product.findById(product._id);
      const updatedCustomer = await Customer.findById(customer._id);
      const updatedOrder = await Order.findById(order._id);
      assert.equal(firstApproval.approved, true);
      assert.equal(secondApproval.approved, false);
      assert.equal(updatedOrder.status, "APPROVED");
      assert.equal(
        updatedProduct.stock,
        originalStock - order.items[0].quantity
      );
      assert.equal(updatedCustomer.outstandingAmount, order.totalAmount);
      assert.equal(updatedOrder.approvalNotificationStatus, "SENT");
      assert.equal(
        sender.sentMessages.filter((message) =>
          message.body.includes(`${order.orderNumber} has been approved`)
        ).length,
        1
      );
    });

    test("admin rejection sends one Twilio notification without changing stock", async () => {
      const phone = "+15551230008";
      await createRegisteredCustomer(phone);
      const originalMessage = await createInboundMessage(
        phone,
        "I need 1 Maggi box"
      );
      await handleIncomingCustomerMessage(originalMessage, sender.sendText);

      const order = await Order.findOne({
        originalMessageId: originalMessage._id,
      });
      const originalStock = product.stock;
      const firstRejection = await rejectOrder(
        order._id,
        "Unavailable for this delivery",
        { sendTwilioWhatsAppText: sender.sendTwilio }
      );
      const secondRejection = await rejectOrder(
        order._id,
        "Unavailable for this delivery",
        { sendTwilioWhatsAppText: sender.sendTwilio }
      );

      const updatedProduct = await Product.findById(product._id);
      const updatedOrder = await Order.findById(order._id);
      assert.equal(firstRejection.status, "REJECTED");
      assert.equal(secondRejection.status, "REJECTED");
      assert.equal(updatedProduct.stock, originalStock);
      assert.equal(updatedOrder.rejectionNotificationStatus, "SENT");
      assert.equal(
        sender.sentMessages.filter((message) =>
          message.body.includes(
            `${order.orderNumber} has been rejected. Reason: Unavailable for this delivery`
          )
        ).length,
        1
      );
    });
  }
);
