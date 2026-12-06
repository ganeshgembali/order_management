const assert = require("node:assert/strict");
const { afterEach, beforeEach, test } = require("node:test");

const Customer = require("../models/Customer");
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const Order = require("../models/Order");
const Product = require("../models/Product");
const {
  parseTwilioForm,
  processTwilioIncomingMessage,
} = require("../controllers/twilioWebhookController");
const {
  handleIncomingCustomerMessage,
} = require("../services/customerRegistrationService");

const originalMethods = {
  customerFindOne: Customer.findOne,
  conversationFindOne: Conversation.findOne,
  messageCreate: Message.create,
  messageFindById: Message.findById,
  productFindOne: Product.findOne,
  productFindById: Product.findById,
  orderFindOne: Order.findOne,
  orderFindOneAndUpdate: Order.findOneAndUpdate,
};

let customer;
let conversation;
let sentTexts;

function createInboundMessage(text) {
  return {
    _id: "incoming-message",
    messageId: "SM-INCOMING",
    provider: "TWILIO",
    senderPhone: "+15551234567",
    type: "text",
    text,
    async save() {},
  };
}

beforeEach(() => {
  customer = {
    _id: "customer-1",
    whatsappPhone: "+15551234567",
    registrationStatus: "COMPLETED",
    currentStep: "NORMAL",
  };
  conversation = {
    _id: "conversation-1",
    customerId: customer._id,
    provider: "TWILIO",
    status: "ACTIVE",
    state: "EXTRACTING_ORDER",
    originalMessageId: "original-message",
    messageIds: ["original-message"],
    expiresAt: new Date(Date.now() + 60_000),
    draftItems: [],
    pendingClarification: null,
    async save() {},
  };
  sentTexts = [];

  Customer.findOne = async () => customer;
  Conversation.findOne = async () => conversation;
  Message.create = async (document) => document;
});

afterEach(() => {
  Customer.findOne = originalMethods.customerFindOne;
  Conversation.findOne = originalMethods.conversationFindOne;
  Message.create = originalMethods.messageCreate;
  Message.findById = originalMethods.messageFindById;
  Product.findOne = originalMethods.productFindOne;
  Product.findById = originalMethods.productFindById;
  Order.findOne = originalMethods.orderFindOne;
  Order.findOneAndUpdate = originalMethods.orderFindOneAndUpdate;
});

function createSender() {
  return async (_phoneNumber, text) => {
    sentTexts.push(text);
    return { messages: [{ id: `SM-OUT-${sentTexts.length}` }] };
  };
}

test("an unmatched product asks for a product name instead of empty variant choices", async () => {
  conversation.draftItems = [];

  await handleIncomingCustomerMessage(
    createInboundMessage("I need 5 boxes of unknown cereal"),
    createSender(),
    {
      extractOrder: async () => ({
        intent: "PLACE_ORDER",
        items: [
          {
            requestedName: "unknown cereal",
            quantity: 5,
            unit: "box",
            brand: null,
            packSize: null,
          },
        ],
        needsClarification: false,
      }),
      getConversationContext: async () => [],
      matchExtractedItem: async () => ({
        status: "NO_MATCH",
        candidates: [],
      }),
    }
  );

  assert.equal(conversation.pendingClarification.kind, "PRODUCT_NAME");
  assert.match(sentTexts[0], /could not find a catalogue product/i);
  assert.match(sentTexts[0], /more specific product name or brand/i);
  assert.doesNotMatch(sentTexts[0], /choose one of the listed product variants/i);
});

test("credit inquiries are answered from stored account records, never from model text", async () => {
  customer.creditLimit = 1000;
  customer.outstandingAmount = 200;
  let generationCalls = 0;

  await handleIncomingCustomerMessage(
    createInboundMessage("How much credit do I have?"),
    createSender(),
    {
      getConversationContext: async () => [],
      extractOrder: async () => ({
        intent: "CHECK_CREDIT",
        language: "English",
        items: [],
        needsClarification: false,
      }),
      accountDeps: {
        getAccountSummary: async (account) => {
          assert.equal(account, customer);
          return {
            creditEnabled: true,
            creditLimit: 1000,
            outstandingAmount: 200,
            availableCredit: 800,
            accountStatus: "ACTIVE",
          };
        },
      },
      generateGroundedResponse: async () => {
        generationCalls += 1;
        return "Your credit is 999999.";
      },
    }
  );

  assert.equal(generationCalls, 0);
  assert.match(sentTexts[0], /INR 1000\.00/);
  assert.match(sentTexts[0], /INR 200\.00/);
  assert.match(sentTexts[0], /INR 800\.00/);
  assert.doesNotMatch(sentTexts[0], /999999/);
});

test("Twilio product inquiries use MongoDB price and stock facts for Qwen replies", async () => {
  const product = {
    _id: "rice-25",
    name: "Basmati Rice 25kg Bag",
    productCode: "RICE-BAS-25",
    brand: "Farm",
    unit: "bag",
    packSize: 25,
    price: 1450,
    stock: 40,
    isActive: true,
  };
  Product.findOne = (filter) => ({
    select: async () => {
      assert.deepEqual(filter, { _id: "rice-25", isActive: true });
      return product;
    },
  });
  let generationFacts;
  const dependencies = {
    getConversationContext: async () => [
      { role: "customer", content: "I am asking about rice" },
    ],
    extractOrder: async (text, context) => {
      assert.deepEqual(context, [
        { role: "customer", content: "I am asking about rice" },
      ]);
      return {
        intent: text.includes("price") ? "INQUIRE" : "CHECK_STOCK",
        language: "English",
        items: [
          {
            requestedName: "Basmati rice",
            quantity: null,
            unit: "bag",
            brand: null,
            packSize: 25,
          },
        ],
        needsClarification: false,
      };
    },
    matchExtractedItem: async () => ({
      status: "MATCHED",
      selectedProductId: "rice-25",
      candidates: [{ productId: "rice-25", productName: product.name }],
    }),
    generateGroundedResponse: async ({ facts }) => {
      generationFacts = facts;
      return facts.products[0].stock === undefined
        ? "The price is INR 1450 per bag."
        : "There are 40 bags in stock.";
    },
  };

  await handleIncomingCustomerMessage(
    createInboundMessage("What is the price of Basmati rice?"),
    createSender(),
    dependencies
  );
  assert.equal(generationFacts.products[0].price, 1450);
  assert.equal(generationFacts.products[0].stock, undefined);
  assert.match(sentTexts[0], /1450/);

  await handleIncomingCustomerMessage(
    createInboundMessage("Do you have Basmati rice stock?"),
    createSender(),
    dependencies
  );
  assert.equal(generationFacts.products[0].stock, 40);
  assert.equal(generationFacts.products[0].price, undefined);
  assert.match(sentTexts[1], /40/);
});

test("Twilio inbound processing wires extraction, MongoDB lookup, and grounded reply", async () => {
  const product = {
    _id: "rice-25",
    name: "Basmati Rice 25kg Bag",
    productCode: "RICE-BAS-25",
    brand: "Farm",
    unit: "bag",
    packSize: 25,
    price: 1450,
    stock: 40,
    isActive: true,
  };
  Product.findOne = () => ({ select: async () => product });

  const records = new Map();
  const MessageModel = {
    async create(document) {
      const saved = {
        ...document,
        _id: document.messageId,
        async save() {
          records.set(this.messageId, this);
        },
      };
      if (records.has(saved.messageId)) {
        const duplicate = new Error("duplicate");
        duplicate.code = 11000;
        throw duplicate;
      }
      records.set(saved.messageId, saved);
      return saved;
    },
    async findOne(query) {
      return records.get(query.messageId) || null;
    },
    async findOneAndUpdate(filter, update) {
      const record = records.get(filter._id);
      if (!record || record.processingStatus !== "PENDING") return null;
      Object.assign(record, update.$set);
      return record;
    },
  };
  const parsed = parseTwilioForm({
    AccountSid: "test-account",
    From: "whatsapp:+15551234567",
    To: "whatsapp:+14155238886",
    Body: "What is the price of Basmati rice?",
    MessageSid: "SM-UNIT-TEST-ORDER-FLOW",
    NumMedia: "0",
  });
  let extractionCalls = 0;
  let matchingCalls = 0;
  let generatedFacts;
  const result = await processTwilioIncomingMessage(parsed, {
    MessageModel,
    processIncoming: (message, sendText) =>
      handleIncomingCustomerMessage(message, sendText, {
        getConversationContext: async () => [],
        extractOrder: async () => {
          extractionCalls += 1;
          return {
            intent: "INQUIRE",
            language: "English",
            items: [
              {
                requestedName: "Basmati rice",
                quantity: null,
                unit: "bag",
                brand: null,
                packSize: 25,
              },
            ],
            needsClarification: false,
          };
        },
        matchExtractedItem: async () => {
          matchingCalls += 1;
          return {
            status: "MATCHED",
            selectedProductId: product._id,
            candidates: [
              { productId: product._id, productName: product.name },
            ],
          };
        },
        generateGroundedResponse: async ({ facts }) => {
          generatedFacts = facts;
          return "The current price is INR 1450 per bag.";
        },
      }),
    sendMessage: async (_phone, text) => {
      sentTexts.push(text);
      return { sid: "SM-MOCKED-OUTBOUND" };
    },
    mediaDownloader: async () => {
      throw new Error("No media expected.");
    },
  });

  assert.equal(result.duplicate, false);
  assert.equal(result.message.processingStatus, "PROCESSED");
  assert.equal(extractionCalls, 1);
  assert.equal(matchingCalls, 1);
  assert.equal(generatedFacts.products[0].price, 1450);
  assert.match(sentTexts.at(-1), /1450/);
});

test("quantity follow-up updates a pending order and preserves added products", async () => {
  const rice = {
    _id: "rice-25",
    name: "Basmati Rice 25kg Bag",
    unit: "bag",
    packSize: 25,
    price: 1450,
    stock: 100,
    isActive: true,
  };
  const oil = {
    _id: "oil-tin",
    name: "Sunflower Oil Tin",
    unit: "tin",
    packSize: 1,
    price: 800,
    stock: 30,
    isActive: true,
  };
  const products = new Map([
    ["rice-25", rice],
    ["oil-tin", oil],
  ]);
  Product.findById = async (id) => products.get(String(id)) || null;

  const order = {
    _id: "pending-order",
    orderNumber: "ORD-TEST-1",
    customerId: customer._id,
    conversationId: conversation._id,
    status: "PENDING_APPROVAL",
    currency: "INR",
    items: [
      {
        productId: rice._id,
        productName: rice.name,
        quantity: 20,
        unit: "bag",
        unitPrice: 1450,
        subtotal: 29000,
      },
    ],
    totalAmount: 29000,
    customerReceiptStatus: "SENT",
    async save() {},
  };
  customer.creditLimit = 100000;
  customer.outstandingAmount = 0;
  const query = (value) => ({
    lean: async () => value,
    sort() {
      return this;
    },
    then(resolve, reject) {
      return Promise.resolve(value).then(resolve, reject);
    },
  });
  Order.findOne = (filter) =>
    query(
      filter._id === order._id &&
        filter.customerId === customer._id &&
        filter.status
        ? order
        : null
    );
  Order.findOneAndUpdate = async (_filter, update) => {
    Object.assign(order, update.$set);
    return order;
  };
  Message.findById = async () => ({
    _id: "original-message",
    messageId: "original-message-sid",
  });

  conversation.orderId = order._id;
  conversation.draftItems = [
    {
      requestedName: "Basmati rice",
      quantity: 20,
      unit: "bag",
      brand: null,
      packSize: 25,
      selectedProductId: rice._id,
      candidateProductIds: [rice._id],
      candidates: [],
    },
  ];
  const dependencies = {
    getConversationContext: async () => [
      { role: "customer", content: "I need 20 bags of Basmati rice" },
      { role: "assistant", content: "Your request is pending admin approval." },
    ],
    extractOrder: async (_text, context) => {
      assert.equal(context[0].content, "I need 20 bags of Basmati rice");
      return {
        intent: "PLACE_ORDER",
        language: "English",
        needsClarification: false,
        items: [
          {
            requestedName: "Basmati rice",
            quantity: 30,
            unit: "bag",
            brand: null,
            packSize: 25,
          },
          {
            requestedName: "Sunflower oil",
            quantity: 10,
            unit: "tin",
            brand: null,
            packSize: null,
          },
        ],
      };
    },
    matchExtractedItem: async (item) => {
      const selected = item.requestedName.toLowerCase().includes("oil")
        ? oil
        : rice;
      return {
        status: "MATCHED",
        selectedProductId: selected._id,
        candidates: [
          {
            productId: selected._id,
            productName: selected.name,
            unit: selected.unit,
            packSize: selected.packSize,
            score: 1,
          },
        ],
      };
    },
  };

  await handleIncomingCustomerMessage(
    createInboundMessage("Make it 30 and add 10 oil tins also"),
    createSender(),
    dependencies
  );

  assert.equal(order.status, "PENDING_APPROVAL");
  assert.deepEqual(
    order.items.map((item) => [String(item.productId), item.quantity]),
    [
      ["rice-25", 30],
      ["oil-tin", 10],
    ]
  );
  assert.equal(order.totalAmount, 51500);
  assert.equal(order.customerReceiptStatus, "SENT");
  assert.equal(rice.stock, 100);
  assert.equal(oil.stock, 30);
  assert.match(sentTexts.at(-1), /Pending admin approval/);
});

test("Qwen extraction failure produces a safe retry prompt without creating an order", async () => {
  let matchCalls = 0;
  await handleIncomingCustomerMessage(
    createInboundMessage("I need rice"),
    createSender(),
    {
      getConversationContext: async () => [],
      extractOrder: async () => {
        throw new Error("private provider details");
      },
      matchExtractedItem: async () => {
        matchCalls += 1;
        return { status: "NO_MATCH", candidates: [] };
      },
    }
  );

  assert.equal(matchCalls, 0);
  assert.match(sentTexts[0], /could not understand/i);
  assert.doesNotMatch(sentTexts[0], /private provider details/);
});

test("pipeline diagnostics preserve AI and Sandbox errors without customer data", async () => {
  const messageText = "I need a confidential rice product";
  const aiCause = Object.assign(new Error("fetch failed"), {
    code: "ECONNREFUSED",
  });
  const aiError = new Error("Unable to connect to the AI service.", {
    cause: aiCause,
  });
  const outboundError = new Error(
    "Twilio Sandbox sending is disabled; set the explicit test flag."
  );
  const entries = [];
  const originalWarn = console.warn;
  const originalError = console.error;
  console.warn = (...args) => entries.push(args);
  console.error = (...args) => entries.push(args);
  try {
    await assert.rejects(
      handleIncomingCustomerMessage(
        createInboundMessage(messageText),
        async () => {
          throw outboundError;
        },
        {
          getConversationContext: async () => [],
          extractOrder: async () => {
            throw aiError;
          },
        }
      ),
      (error) => error === outboundError
    );
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
  }

  const logs = JSON.stringify(entries);
  const extractionLog = entries.find((entry) =>
    String(entry[0]).includes("intent extraction failed")
  )[1];
  const pipelineLog = entries.find((entry) =>
    String(entry[0]).includes("order pipeline failed")
  )[1];
  assert.equal(extractionLog.stage, "intent_extraction");
  assert.equal(extractionLog.messageId, "SM-INCOMING");
  assert.equal(extractionLog.error.cause.code, "ECONNREFUSED");
  assert.equal(pipelineLog.stage, "twilio_outbound");
  assert.equal(pipelineLog.messageId, "SM-INCOMING");
  assert.match(pipelineLog.error.message, /Sandbox sending is disabled/);
  assert.doesNotMatch(logs, /confidential rice product|\+15551234567/);
});

test("a corrected product name is retried and does not ask for nonexistent variants", async () => {
  conversation.draftItems = [
    {
      requestedName: "unknown cereal",
      quantity: 5,
      unit: "piece",
      brand: null,
      packSize: null,
      selectedProductId: null,
      candidates: [],
      candidateProductIds: [],
      matchScore: null,
    },
  ];
  conversation.pendingClarification = {
    kind: "PRODUCT_VARIANT",
    itemIndex: 0,
    candidates: [],
  };

  let matchedName;
  let matchedUnit;
  await handleIncomingCustomerMessage(
    createInboundMessage("Maggi noodles"),
    createSender(),
    {
      matchExtractedItem: async (item) => {
        matchedName = item.requestedName;
        matchedUnit = item.unit;
        return { status: "NO_MATCH", candidates: [] };
      },
    }
  );

  assert.equal(matchedName, "Maggi noodles");
  assert.equal(matchedUnit, null);
  assert.equal(conversation.pendingClarification.kind, "PRODUCT_NAME");
  assert.match(sentTexts[0], /still could not find "Maggi noodles"/i);
  assert.doesNotMatch(sentTexts[0], /choose one of the listed product variants/i);
});
