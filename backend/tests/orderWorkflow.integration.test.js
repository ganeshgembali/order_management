// End-to-end order workflow tests against an isolated, dedicated test MongoDB.
//
// Not run by `npm test`. Enable with RUN_ISOLATED_WORKFLOW_TESTS=1 plus the
// TEST_MONGO_* settings (see backend/.env.example). The database name must
// contain "test" and match TEST_MONGO_EXPECTED_DATABASE, and the run refuses to
// start when the database already contains application data.
//
// The WhatsApp transport and the three AI calls (extraction, embedding/rerank,
// grounded reply) are injected test doubles, so no message is sent and no AI
// provider is contacted. Every catalogue, stock, credit and order rule runs
// against the real services and real Mongoose models.
require("dotenv").config({
  path: require("node:path").resolve(__dirname, "..", ".env"),
});

const { parseMongoTestUri, assertOwnedTestDatabase } = require("../config/testMongoConfig");

const enabled = process.env.RUN_ISOLATED_WORKFLOW_TESTS === "1";
const mongoConfig = enabled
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
const { matchExtractedItem } = require("../services/productMatchingService");
const Counter = require("../models/Counter");
const CreditTransaction = require("../models/CreditTransaction");
const credit = require("../services/creditService");
const { approveOrder, rejectOrder, generateOrderNumber } = require("../services/orderService");


// FerretDB compatibility (opt-in, TEST_MONGO_FERRETDB_COMPAT=1).
// approveOrder() uses an aggregation-pipeline update and an $expr filter for
// its atomic stock and credit guards. FerretDB implements neither, so when this
// flag is set the two statements are replaced by an equivalent read +
// optimistic-concurrency write. Against real MongoDB leave the flag unset: the
// production statements then run unmodified.
function installFerretCompatShim() {
  const originalProductUpdate = Product.findOneAndUpdate.bind(Product);
  Product.findOneAndUpdate = async (filter, update, options) => {
    if (!Array.isArray(update)) return originalProductUpdate(filter, update, options);
    const quantity = filter.$expr.$gte[1];
    const doc = await Product.collection.findOne({ _id: filter._id, isActive: true });
    const current = doc ? doc.stock ?? doc.stockQuantity : null;
    if (!doc || !(current >= quantity)) return null;
    const next = Math.max(0, current - quantity);
    const guard = { _id: doc._id };
    if (doc.stock !== undefined && doc.stock !== null) guard.stock = doc.stock;
    const result = await Product.collection.updateOne(guard, {
      $set: { stock: next, stockQuantity: next },
    });
    return result.modifiedCount === 1 ? { ...doc, stock: next, stockQuantity: next } : null;
  };

  // Rollback path: FerretDB rejects the projection Mongoose adds for the
  // select:false embedding fields on findAndModify.
  Product.findByIdAndUpdate = async (id, update) => {
    await Product.collection.updateOne({ _id: new mongoose.Types.ObjectId(String(id)) }, update);
    return null;
  };
}

const models = [Customer, Conversation, Message, Order, Product, Counter, CreditTransaction];
const ALICE = "+919900000001";
const BOB = "+919900000002";
const CAROL = "+919900000003"; // credit disabled, limit 0

function item(requestedName, quantity, unit = null, extra = {}) {
  return { requestedName, brand: null, quantity, unit, packSize: null, ...extra };
}
function order(items, extra = {}) {
  return {
    intent: "PLACE_ORDER",
    language: "English",
    items,
    needsClarification: false,
    orderNumber: null,
    ...extra,
  };
}

// What the Qwen extraction endpoint would return for each customer message.
const EXTRACTIONS = new Map([
  ["I need 20 bags of basmati rice", order([item("basmati rice", 20, "bags")])],
  ["basmati rice", order([item("basmati rice", null, null)], { needsClarification: true })],
  [
    "2 bags basmati rice, 12 bottles sunflower oil and 3 boxes maggi",
    order([
      item("basmati rice", 2, "bags"),
      item("sunflower oil", 12, "bottles"),
      item("maggi", 3, "boxes"),
    ]),
  ],
  [
    "2 bags basmati rice, 7 bags mystery grain and 3 boxes maggi",
    order([
      item("basmati rice", 2, "bags"),
      item("mystery grain", 7, "bags"),
      item("maggi", 3, "boxes"),
    ]),
  ],
  ["make it 30 bags", order([item("basmati rice", 30, "bags")])],
  ["add 12 bottles sunflower oil", order([item("sunflower oil", 12, "bottles")])],
  ["I need 100 bags of basmati rice", order([item("basmati rice", 100, "bags")])],
  ["I need 20 bags of sona masoori", order([item("sona masoori", 20, "bags")])],
  ["5 bags of unobtainium", order([item("unobtainium", 5, "bags")])],
  ["10 pouches of rock salt", order([item("rock salt", 10, "pouches")])],
  ["Add 5 tins of sunflower oil", order([item("sunflower oil", 5, "tins")])],
  ["10 boxes of maggi", order([item("maggi", 10, "boxes")])],
  [
    "price of basmati rice?",
    { ...order([item("basmati rice", null)]), intent: "INQUIRE" },
  ],
  [
    "how much basmati rice in stock?",
    { ...order([item("basmati rice", null)]), intent: "CHECK_STOCK" },
  ],
]);

describe("isolated order workflow", { skip: !enabled }, () => {
  let sent;
  let notifications;
  let groundedCalls;
  let sequence = 0;
  let deps;
  const overrides = new Map();
  const asIntent = (intent, orderNumber = null) => ({
    intent,
    language: "English",
    items: [],
    needsClarification: false,
    orderNumber,
  });

  const sendText = async (to, text) => {
    sequence += 1;
    sent.push({ to, text });
    return { messages: [{ id: `SM-TEST-${sequence}` }] };
  };

  async function say(phone, text) {
    const message = await Message.create({
      provider: "TWILIO",
      messageId: `SM${crypto.randomBytes(12).toString("hex")}`,
      direction: "INBOUND",
      senderPhone: phone,
      recipientPhone: "+14155238886",
      type: "text",
      text,
      processingStatus: "PROCESSING",
    });
    const before = sent.length;
    await handleIncomingCustomerMessage(message, sendText, deps);
    return sent.slice(before);
  }

  const customerOf = (phone) => Customer.findOne({ whatsappPhone: phone });
  const ordersOf = async (phone) =>
    Order.find({ customerId: (await customerOf(phone))._id }).sort({ createdAt: 1 });
  const productByCode = (code) => Product.findOne({ productCode: code });

  async function seed() {
    const base = { reorderLevel: 5, isActive: true, multilingualAliases: [] };
    const rows = [
      { productCode: "RICE-BAS-25", name: "Basmati Rice 25kg Bag", aliases: ["basmati rice"], brand: "India Gate", packSize: 25, unit: "bag", price: 1450, stock: 40 },
      { productCode: "RICE-SM-25", name: "Sona Masoori Rice 25kg Bag", aliases: ["sona masoori"], brand: "Generic", packSize: 25, unit: "bag", price: 1250, stock: 55 },
      { productCode: "OIL-SUN-1L", name: "Sunflower Oil 1L Bottle", aliases: ["sunflower oil"], brand: "Gold Drop", packSize: 1, unit: "bottle", price: 180, stock: 100 },
      { productCode: "MAGGI-12", name: "Maggi Noodles 12-Pack Box", aliases: ["maggi"], brand: "Maggi", packSize: 12, unit: "box", price: 137.5, stock: 50 },
      { productCode: "SALT-1KG", name: "Rock Salt 1kg Pouch", aliases: ["rock salt"], brand: "Tata", packSize: 1, unit: "pouch", price: 30, stock: 0 },
    ];
    for (const row of rows) {
      await Product.create({
        ...base,
        ...row,
        unitPrice: row.price,
        stockQuantity: row.stock,
      });
    }
    await Customer.create({
      whatsappPhone: CAROL,
      name: "Carol Cash Store",
      registrationStatus: "COMPLETED",
      currentStep: "NORMAL",
      creditEnabled: false,
      creditLimit: 0,
      outstandingAmount: 0,
    });
    for (const [phone, name] of [[ALICE, "Alice Traders"], [BOB, "Bob Stores"]]) {
      await Customer.create({
        whatsappPhone: phone,
        name,
        registrationStatus: "COMPLETED",
        currentStep: "NORMAL",
        creditLimit: 100000,
        outstandingAmount: 0,
      });
    }
  }

  before(async () => {
    if (process.env.TEST_MONGO_FERRETDB_COMPAT === "1") installFerretCompatShim();
    await mongoose.connect(mongoConfig.parsed.toString(), { serverSelectionTimeoutMS: 15000 });
    assertOwnedTestDatabase(mongoose.connection.name, mongoConfig.databaseName);
    for (const model of models) {
      // FerretDB (a MongoDB-compatible test server) does not implement partial
      // indexes; real MongoDB builds every index. Any other failure is real.
      await model.init().catch((error) => {
        if (!/is not implemented yet/.test(String(error && error.message))) throw error;
      });
      if ((await model.countDocuments({})) > 0) {
        throw new Error("Refusing to use a test database that already contains application data.");
      }
    }
  });

  after(async () => {
    if (mongoose.connection.readyState === 1) {
      assertOwnedTestDatabase(mongoose.connection.name, mongoConfig.databaseName);
      await Promise.all(models.map((model) => model.deleteMany({})));
      await mongoose.disconnect();
    }
  });

  beforeEach(async () => {
    assertOwnedTestDatabase(mongoose.connection.name, mongoConfig.databaseName);
    await Promise.all(models.map((model) => model.deleteMany({})));
    sent = [];
    overrides.clear();
    notifications = [];
    groundedCalls = [];
    deps = {
      extractOrder: async (text) => {
        const extraction = overrides.get(text) || EXTRACTIONS.get(text);
        if (!extraction) throw new Error(`No test extraction defined for "${text}"`);
        return structuredClone(extraction);
      },
      // The real matcher runs. Embedding and reranking calls are doubles that
      // fail, so matching falls back to the catalogue's exact/alias scoring.
      matchExtractedItem: (candidate, context) =>
        matchExtractedItem(candidate, {
          ...context,
          embed: async () => {
            throw new Error("embedding unavailable in tests");
          },
          rerankProducts: async () => {
            throw new Error("reranking unavailable in tests");
          },
        }),
      generateGroundedResponse: async (request) => {
        groundedCalls.push(request);
        return `Verified: ${request.facts.products
          .map((p) => `${p.name} ${p.price ?? p.stock}`)
          .join(", ")}`;
      },
    };
    await seed();
  });

  const approvalDeps = () => ({
    sendTwilioWhatsAppText: async (to, body) => {
      notifications.push({ to, body });
      return { sid: `SM-NOTIFY-${notifications.length}` };
    },
  });

  describe("priority 1: extraction to order", () => {
    test('"I need 20 bags of basmati rice" creates one pending order', async () => {
      const replies = await say(ALICE, "I need 20 bags of basmati rice");

      assert.equal(replies.length, 1);
      assert.doesNotMatch(replies[0].text, /missing product, quantity, or unit/i);
      assert.equal(replies[0].to, ALICE);
      const [created] = await ordersOf(ALICE);
      assert.equal(created.status, "PENDING_APPROVAL");
      assert.equal(created.items.length, 1);
      assert.equal(created.items[0].quantity, 20);
      assert.equal(created.items[0].unit, "bag");
      assert.equal(created.totalAmount, 29000);
    });

    test("plural units of every catalogue unit match (bottles, pouches, boxes)", async () => {
      await say(ALICE, "2 bags basmati rice, 12 bottles sunflower oil and 3 boxes maggi");
      const [created] = await ordersOf(ALICE);
      assert.deepEqual(
        created.items.map((line) => [line.productName, line.quantity]),
        [
          ["Basmati Rice 25kg Bag", 2],
          ["Sunflower Oil 1L Bottle", 12],
          ["Maggi Noodles 12-Pack Box", 3],
        ]
      );
    });

    test("a complete order sent while a product-name question is open uses the stated quantity", async () => {
      await say(ALICE, "5 bags of unobtainium");
      const replies = await say(ALICE, "I need 20 bags of basmati rice");

      assert.doesNotMatch(replies[0].text, /missing product, quantity, or unit/i);
      const [created] = await ordersOf(ALICE);
      assert.equal(created.items[0].quantity, 20, "must not keep the stale quantity 5");
    });

    test("a missing quantity is asked for, and the answer completes the same order", async () => {
      const first = await say(ALICE, "basmati rice");
      assert.match(first[0].text, /How many/i);
      const second = await say(ALICE, "I need 20 bags of basmati rice");
      assert.match(second[0].text, /Order request ORD-/);
      const [created] = await ordersOf(ALICE);
      assert.equal(created.items[0].quantity, 20);

      // A bare quantity works too.
      const conversationCount = await Conversation.countDocuments({});
      assert.equal(conversationCount, 1);
    });

    test("a bare quantity answers the quantity question", async () => {
      await say(ALICE, "basmati rice");
      await say(ALICE, "15 bags");
      const [created] = await ordersOf(ALICE);
      assert.equal(created.items[0].quantity, 15);
    });

    test("an unresolved product never dead-ends the conversation", async () => {
      const first = await say(ALICE, "5 bags of unobtainium");
      assert.match(first[0].text, /could not find/i);
      const stuck = await say(ALICE, "still nothing");
      assert.match(stuck[0].text, /still could not find/i);
      const fixed = await say(ALICE, "basmati rice");
      assert.match(fixed[0].text, /Order request ORD-/);
      const [created] = await ordersOf(ALICE);
      assert.equal(created.items[0].quantity, 5);
    });

    test("products after an unresolved one are kept, not dropped", async () => {
      const first = await say(
        ALICE,
        "2 bags basmati rice, 7 bags mystery grain and 3 boxes maggi"
      );
      assert.match(first[0].text, /mystery grain/);
      assert.equal(await Order.countDocuments({}), 0);

      const done = await say(ALICE, "sona masoori");
      assert.match(done[0].text, /Order request ORD-/);
      const [created] = await ordersOf(ALICE);
      assert.deepEqual(
        created.items.map((line) => [line.productName, line.quantity]),
        [
          ["Basmati Rice 25kg Bag", 2],
          ["Sona Masoori Rice 25kg Bag", 7],
          ["Maggi Noodles 12-Pack Box", 3],
        ]
      );
    });

    test("a quantity inside a sentence is not read as a variant choice", async () => {
      await Product.create({
        productCode: "RICE-BAS-5",
        name: "Basmati Rice 5kg Bag",
        aliases: ["basmati rice"],
        brand: "India Gate",
        packSize: 5,
        unit: "bag",
        price: 400,
        unitPrice: 400,
        stock: 90,
        stockQuantity: 90,
        isActive: true,
      });
      const choices = await say(ALICE, "I need 20 bags of basmati rice");
      assert.match(choices[0].text, /Which basmati rice/i);
      const reprompt = await say(ALICE, "make it 30 bags");
      assert.match(reprompt[0].text, /Order request ORD-|Which basmati rice|choose/i);
      assert.equal(
        (await Conversation.findOne({}).lean()).draftItems.filter((d) => d.selectedProductId)
          .length <= 1,
        true
      );
    });
  });

  describe("priority 2: multiple customers", () => {
    test("two numbers get separate customers, conversations, orders and replies", async () => {
      await say(ALICE, "I need 20 bags of basmati rice");
      await say(BOB, "10 boxes of maggi");
      await say(ALICE, "make it 30 bags");
      await say(BOB, "I need 20 bags of sona masoori");

      assert.equal(await Customer.countDocuments({}), 3);
      assert.equal(await Conversation.countDocuments({}), 2);
      const [aliceOrders, bobOrders] = [await ordersOf(ALICE), await ordersOf(BOB)];
      assert.equal(aliceOrders.length, 1);
      assert.equal(bobOrders.length, 1);
      assert.deepEqual(
        aliceOrders[0].items.map((line) => [line.productName, line.quantity]),
        [["Basmati Rice 25kg Bag", 30]]
      );
      assert.deepEqual(
        bobOrders[0].items.map((line) => [line.productName, line.quantity]).sort(),
        [
          ["Maggi Noodles 12-Pack Box", 10],
          ["Sona Masoori Rice 25kg Bag", 20],
        ].sort()
      );
      assert.notEqual(aliceOrders[0].conversationId, bobOrders[0].conversationId);
      for (const entry of sent) {
        assert.ok([ALICE, BOB].includes(entry.to));
      }
      // Every outbound record is linked to the customer it was sent to.
      for (const phone of [ALICE, BOB]) {
        const customer = await customerOf(phone);
        const outbound = await Message.find({ customerId: customer._id, direction: "OUTBOUND" });
        assert.ok(outbound.length >= 2);
        assert.ok(outbound.every((m) => m.recipientPhone === phone));
        assert.ok(
          outbound.every((m) => !/ORD-.*Maggi/.test(m.text) || phone === BOB),
          "Alice must never see Bob's items"
        );
      }
    });

    test("clarifications stay independent per customer", async () => {
      await say(ALICE, "5 bags of unobtainium");
      const bob = await say(BOB, "basmati rice");
      assert.match(bob[0].text, /How many/);
      assert.equal(bob[0].to, BOB);

      const aliceFix = await say(ALICE, "sona masoori");
      assert.equal(aliceFix[0].to, ALICE);
      assert.match(aliceFix[0].text, /Sona Masoori/);
      const bobDone = await say(BOB, "10 bags");
      assert.equal(bobDone[0].to, BOB);
      assert.match(bobDone[0].text, /Basmati Rice/);
      assert.doesNotMatch(bobDone[0].text, /Sona/);
    });

    test("approval and rejection notify only the order's customer", async () => {
      await say(ALICE, "I need 20 bags of basmati rice");
      await say(BOB, "10 boxes of maggi");
      const [aliceOrder] = await ordersOf(ALICE);
      const [bobOrder] = await ordersOf(BOB);

      await approveOrder(aliceOrder._id, "Test Admin", approvalDeps());
      await rejectOrder(bobOrder._id, "Out of season", approvalDeps());

      assert.deepEqual(
        notifications.map((n) => n.to).sort(),
        [ALICE, BOB].sort()
      );
      assert.match(notifications.find((n) => n.to === ALICE).body, /approved/);
      assert.match(notifications.find((n) => n.to === BOB).body, /rejected/);
      assert.equal((await customerOf(BOB)).outstandingAmount, 0);
      assert.equal((await customerOf(ALICE)).outstandingAmount, 29000);
    });
  });

  describe("priority 3: order workflow", () => {
    test("multi-product order totals are computed from catalogue prices", async () => {
      await say(ALICE, "2 bags basmati rice, 12 bottles sunflower oil and 3 boxes maggi");
      const [created] = await ordersOf(ALICE);
      assert.equal(created.totalAmount, 2 * 1450 + 12 * 180 + 3 * 137.5);
    });

    test("quantity change updates the same pending order", async () => {
      await say(ALICE, "I need 20 bags of basmati rice");
      const [before] = await ordersOf(ALICE);
      await say(ALICE, "make it 30 bags");
      const afterOrders = await ordersOf(ALICE);
      assert.equal(afterOrders.length, 1);
      assert.equal(afterOrders[0].orderNumber, before.orderNumber);
      assert.equal(afterOrders[0].items[0].quantity, 30);
      assert.equal(afterOrders[0].totalAmount, 43500);
    });

    test("adding a product keeps the existing lines", async () => {
      await say(ALICE, "I need 20 bags of basmati rice");
      await say(ALICE, "add 12 bottles sunflower oil");
      const [created] = await ordersOf(ALICE);
      assert.deepEqual(
        created.items.map((line) => [line.productName, line.quantity]),
        [
          ["Basmati Rice 25kg Bag", 20],
          ["Sunflower Oil 1L Bottle", 12],
        ]
      );
      assert.equal(created.totalAmount, 20 * 1450 + 12 * 180);
    });

    test("price and stock inquiries use verified MongoDB facts and create no order", async () => {
      const price = await say(ALICE, "price of basmati rice?");
      const stock = await say(ALICE, "how much basmati rice in stock?");

      assert.equal(await Order.countDocuments({}), 0);
      assert.equal(groundedCalls.length, 2);
      assert.equal(groundedCalls[0].facts.products[0].price, 1450);
      assert.equal(groundedCalls[1].facts.products[0].stock, 40);
      assert.match(price[0].text, /1450/);
      assert.match(stock[0].text, /40/);
    });

    test("insufficient stock offers the available quantity and orders it on acceptance", async () => {
      const offer = await say(ALICE, "I need 100 bags of basmati rice");
      assert.match(offer[0].text, /Only 40 bag/);
      assert.equal(await Order.countDocuments({}), 0);

      const confirmed = await say(ALICE, "yes");
      assert.match(confirmed[0].text, /Order request ORD-/);
      const [created] = await ordersOf(ALICE);
      assert.equal(created.items[0].quantity, 40);
    });

    test("an out-of-stock product is not ordered", async () => {
      const reply = await say(ALICE, "10 pouches of rock salt");
      assert.match(reply[0].text, /out of stock/i);
      assert.equal(await Order.countDocuments({}), 0);
    });

    test("insufficient credit holds the order and approval cannot deduct stock", async () => {
      await Customer.updateOne({ whatsappPhone: ALICE }, { $set: { creditLimit: 1000 } });
      const reply = await say(ALICE, "I need 20 bags of basmati rice");
      assert.match(reply[0].text, /exceeds available credit/);
      const [held] = await ordersOf(ALICE);
      assert.equal(held.status, "ON_HOLD");

      await assert.rejects(
        approveOrder(held._id, "Test Admin", approvalDeps()),
        /Insufficient customer credit/
      );
      assert.equal((await productByCode("RICE-BAS-25")).stock, 40);
      assert.equal((await customerOf(ALICE)).outstandingAmount, 0);
      assert.equal(notifications.length, 0);
    });

    test("approval deducts stock and credit exactly once, even when repeated", async () => {
      await say(ALICE, "I need 20 bags of basmati rice");
      const [pending] = await ordersOf(ALICE);

      const first = await approveOrder(pending._id, "Test Admin", approvalDeps());
      const second = await approveOrder(pending._id, "Test Admin", approvalDeps());
      await Promise.allSettled([
        approveOrder(pending._id, "Test Admin", approvalDeps()),
        approveOrder(pending._id, "Test Admin", approvalDeps()),
      ]);

      assert.equal(first.approved, true);
      assert.equal(second.approved, false);
      const rice = await productByCode("RICE-BAS-25");
      assert.equal(rice.stock, 20);
      assert.equal(rice.stockQuantity, 20);
      assert.equal((await customerOf(ALICE)).outstandingAmount, 29000);
      assert.equal((await Order.findById(pending._id)).status, "APPROVED");
      assert.equal(notifications.length, 1);
      assert.equal(notifications[0].to, ALICE);
      assert.equal((await Conversation.findOne({})).status, "COMPLETED");
    });

    test("rejection leaves stock and credit untouched and notifies once", async () => {
      await say(ALICE, "I need 20 bags of basmati rice");
      const [pending] = await ordersOf(ALICE);

      await rejectOrder(pending._id, "Out of season", approvalDeps());
      await rejectOrder(pending._id, "Out of season", approvalDeps());

      assert.equal((await productByCode("RICE-BAS-25")).stock, 40);
      assert.equal((await customerOf(ALICE)).outstandingAmount, 0);
      assert.equal((await Order.findById(pending._id)).status, "REJECTED");
      assert.equal(notifications.length, 1);
      assert.match(notifications[0].body, /Out of season/);
      await assert.rejects(
        approveOrder(pending._id, "Test Admin", approvalDeps()),
        /cannot be approved/
      );
      assert.equal((await productByCode("RICE-BAS-25")).stock, 40);
    });

    test("a new order after approval starts a fresh conversation and order", async () => {
      await say(ALICE, "I need 20 bags of basmati rice");
      const [first] = await ordersOf(ALICE);
      await approveOrder(first._id, "Test Admin", approvalDeps());

      await say(ALICE, "10 boxes of maggi");
      const all = await ordersOf(ALICE);
      assert.equal(all.length, 2);
      assert.notEqual(all[0].orderNumber, all[1].orderNumber);
      assert.equal(all[0].status, "APPROVED");
      assert.equal(all[1].status, "PENDING_APPROVAL");
      assert.equal(all[1].items.length, 1);
    });
  });

  describe("order numbers and rejection reason", () => {
    test("sequential order numbers are unique and continue after existing orders", async () => {
      const numbers = [];
      for (let i = 0; i < 5; i += 1) numbers.push(await generateOrderNumber());
      assert.equal(new Set(numbers).size, 5);

      const year = new Date().getFullYear();
      await say(ALICE, "I need 20 bags of basmati rice");
      const [created] = await ordersOf(ALICE);
      assert.equal(created.orderNumber, `ORD-${year}-0006`);
    });

    // FerretDB loses concurrent $inc updates (verified with the raw driver,
    // independent of this code), so this atomicity check is only meaningful on
    // real MongoDB and is skipped when the compatibility shim is active.
    test(
      "concurrent order numbers are unique (real MongoDB only)",
      { skip: process.env.TEST_MONGO_FERRETDB_COMPAT === "1" },
      async () => {
        const numbers = await Promise.all(Array.from({ length: 25 }, () => generateOrderNumber()));
        assert.equal(new Set(numbers).size, 25);
      }
    );

    test("a new counter is seeded from existing orders", async () => {
      await say(ALICE, "I need 20 bags of basmati rice");
      await Counter.deleteMany({});
      await say(BOB, "10 boxes of maggi");
      const numbers = (await Order.find({}).sort({ orderNumber: 1 })).map((o) => o.orderNumber);
      assert.equal(new Set(numbers).size, 2);
    });

    test("rejection without a reason is refused and changes nothing", async () => {
      await say(ALICE, "I need 20 bags of basmati rice");
      const [pending] = await ordersOf(ALICE);
      await assert.rejects(rejectOrder(pending._id, "  ", approvalDeps()), /reason is required/);
      assert.equal((await Order.findById(pending._id)).status, "PENDING_APPROVAL");
      assert.equal(notifications.length, 0);
    });
  });


  // ------------------------------------------------------------------
  describe("order-status inquiries", () => {
    async function tinOilSetup() {
      await Product.updateOne(
        { productCode: "OIL-SUN-1L" },
        { $set: { unit: "tin", name: "Sunflower Oil 1L Tin" } }
      );
    }

    test("exact conversation: order, add product, then status (model says CHECK_ORDER_STATUS)", async () => {
      await tinOilSetup();
      await say(ALICE, "I need 20 bags of basmati rice");
      await say(ALICE, "Add 5 tins of sunflower oil");
      overrides.set("What is my order status?", asIntent("CHECK_ORDER_STATUS"));

      const [reply] = await say(ALICE, "What is my order status?");

      assert.equal(await Order.countDocuments({}), 1);
      assert.doesNotMatch(reply.text, /Which catalogue product/i);
      assert.equal(reply.to, ALICE);
      assert.match(reply.text, /ORD-\d{4}-0001: Pending admin approval/);
      assert.match(reply.text, /Basmati Rice 25kg Bag: 20 bag/);
      assert.match(reply.text, /Sunflower Oil 1L Tin: 5 tin/);
      assert.match(reply.text, /Total: INR 29900\.00/);
    });

    test("the original misclassification (INQUIRE with no product) is still answered as order status", async () => {
      await tinOilSetup();
      await say(ALICE, "I need 20 bags of basmati rice");
      await say(ALICE, "Add 5 tins of sunflower oil");
      overrides.set("What is my order status?", { ...asIntent("INQUIRE") });

      const [reply] = await say(ALICE, "What is my order status?");

      assert.doesNotMatch(reply.text, /Which catalogue product/i);
      assert.match(reply.text, /Order ORD-/);
    });

    test("status phrases are recognised and never ask for a product", async () => {
      await say(ALICE, "I need 20 bags of basmati rice");
      for (const phrase of [
        "Is my order confirmed?",
        "Has my order been approved?",
        "Show my latest order",
        "Where is my order?",
      ]) {
        overrides.set(phrase, asIntent("OTHER"));
        const [reply] = await say(ALICE, phrase);
        assert.match(reply.text, /Order ORD-.*Pending admin approval/s, phrase);
        assert.doesNotMatch(reply.text, /catalogue product/i, phrase);
      }
    });

    test("a requested order number is looked up for the sender only", async () => {
      await say(ALICE, "I need 20 bags of basmati rice");
      await say(BOB, "10 boxes of maggi");
      const [aliceOrder] = await ordersOf(ALICE);
      const text = `What happened to order ${aliceOrder.orderNumber}?`;
      overrides.set(text, asIntent("CHECK_ORDER_STATUS", aliceOrder.orderNumber));

      const [asAlice] = await say(ALICE, text);
      const [asBob] = await say(BOB, text);

      assert.match(asAlice.text, /Basmati Rice/);
      assert.equal(asBob.to, BOB);
      assert.match(asBob.text, /could not find that order in your account/);
      assert.doesNotMatch(asBob.text, /Basmati|29000/);
    });

    test("customers only ever see their own latest order", async () => {
      await say(ALICE, "I need 20 bags of basmati rice");
      await say(BOB, "10 boxes of maggi");
      overrides.set("Where is my order?", asIntent("CHECK_ORDER_STATUS"));

      const [forBob] = await say(BOB, "Where is my order?");
      const [forAlice] = await say(ALICE, "Where is my order?");

      assert.match(forBob.text, /Maggi/);
      assert.doesNotMatch(forBob.text, /Basmati/);
      assert.match(forAlice.text, /Basmati/);
      assert.doesNotMatch(forAlice.text, /Maggi/);
      assert.equal(forBob.to, BOB);
      assert.equal(forAlice.to, ALICE);
    });

    test("several open orders are listed and the customer is asked which one", async () => {
      await say(ALICE, "I need 20 bags of basmati rice");
      const [first] = await ordersOf(ALICE);
      await Order.create({
        orderNumber: "ORD-9999-0002",
        customerId: first.customerId,
        originalMessageId: first.originalMessageId,
        items: first.items,
        totalAmount: 100,
        status: "ON_HOLD",
      });
      overrides.set("What is my order status?", asIntent("CHECK_ORDER_STATUS"));
      overrides.set("Show my latest order", asIntent("CHECK_ORDER_STATUS"));

      const [ask] = await say(ALICE, "What is my order status?");
      assert.match(ask.text, /Which one do you mean/);
      assert.match(ask.text, new RegExp(first.orderNumber));
      assert.match(ask.text, /ORD-9999-0002/);

      const [latest] = await say(ALICE, "Show my latest order");
      assert.match(latest.text, /ORD-9999-0002/);
      assert.doesNotMatch(latest.text, /Which one do you mean/);
    });

    test("after approval the status shows payment status, due amount and due date", async () => {
      await say(ALICE, "I need 20 bags of basmati rice");
      const [pending] = await ordersOf(ALICE);
      await approveOrder(pending._id, "Test Admin", approvalDeps());

      const [reply] = await say(ALICE, "Has my order been approved?");

      assert.match(reply.text, /: Approved/);
      assert.match(reply.text, /Payment: credit order, unpaid/);
      assert.match(reply.text, /Due amount: INR 29000\.00/);
      assert.match(reply.text, /Payment due date: \d{4}-\d{2}-\d{2}/);
    });

    test("a held order shows the actual hold reason", async () => {
      await say(CAROL, "I need 20 bags of basmati rice");
      overrides.set("Where is my order?", asIntent("CHECK_ORDER_STATUS"));
      const [reply] = await say(CAROL, "Where is my order?");
      assert.match(reply.text, /On hold/);
      assert.match(reply.text, /Reason on hold: Credit is not enabled for this account\./);
    });

    test("order status takes priority over a stale product clarification, which stays open", async () => {
      await say(ALICE, "5 bags of unobtainium");
      const [reply] = await say(ALICE, "What is my order status?");
      assert.match(reply.text, /do not have any orders yet/);
      assert.doesNotMatch(reply.text, /could not find a catalogue product/);

      const [fixed] = await say(ALICE, "basmati rice");
      assert.match(fixed.text, /Order request ORD-/);
      const [created] = await ordersOf(ALICE);
      assert.equal(created.items[0].quantity, 5);
    });
  });

  // ------------------------------------------------------------------
  describe("credit sales", () => {
    const place = async (phone = ALICE) => {
      await say(phone, "I need 20 bags of basmati rice");
      return (await ordersOf(phone))[0];
    };

    test("a credit-enabled customer's order proceeds to admin approval", async () => {
      await Customer.updateOne({ whatsappPhone: ALICE }, { $set: { creditEnabled: true } });
      const created = await place();
      assert.equal(created.status, "PENDING_APPROVAL");
      assert.equal(created.creditValidation.status, "AVAILABLE");
      assert.equal(created.creditValidation.availableCredit, 100000);
    });

    test("credit disabled, or a zero limit, is never given credit automatically", async () => {
      const zero = await place(CAROL);
      assert.equal(zero.status, "ON_HOLD");
      assert.equal(zero.creditValidation.status, "NOT_ENABLED");
      assert.match(sent.at(-1).text, /Credit is not enabled for your account/);

      await Customer.updateOne({ whatsappPhone: BOB }, { $set: { creditEnabled: false } });
      const disabled = await place(BOB);
      assert.equal(disabled.status, "ON_HOLD");
      assert.equal(disabled.approval.heldReason, "Credit is not enabled for this account.");
      await assert.rejects(approveOrder(disabled._id, "Test Admin", approvalDeps()), /Credit is not enabled/);
      assert.equal((await customerOf(BOB)).outstandingAmount, 0);
      assert.equal(await CreditTransaction.countDocuments({ customerId: disabled.customerId }), 0);
    });

    test("a suspended account is held with its status as the reason", async () => {
      await Customer.updateOne({ whatsappPhone: ALICE }, { $set: { accountStatus: "SUSPENDED" } });
      const held = await place();
      assert.equal(held.status, "ON_HOLD");
      assert.equal(held.creditValidation.status, "ACCOUNT_RESTRICTED");
      assert.match(held.approval.heldReason, /suspended/);
    });

    test("credit limit is validated against the actual outstanding balance", async () => {
      await Customer.updateOne({ whatsappPhone: ALICE }, { $set: { creditLimit: 100000, outstandingAmount: 75000 } });
      await credit.migrateOpeningBalances();
      const held = await place();
      assert.equal(held.status, "ON_HOLD");
      assert.equal(held.creditValidation.availableCredit, 25000);
      assert.match(sent.at(-1).text, /exceeds available credit INR 25000\.00/);
    });

    test("approval commits the debt once, writes one ledger entry and sets the due date", async () => {
      const created = await place();
      const first = await approveOrder(created._id, "Test Admin", approvalDeps());
      const retry = await approveOrder(created._id, "Test Admin", approvalDeps());

      assert.equal(first.approved, true);
      assert.equal(retry.approved, false);
      const customer = await customerOf(ALICE);
      assert.equal(customer.outstandingAmount, 29000);
      const ledger = await CreditTransaction.find({ customerId: customer._id });
      assert.equal(ledger.length, 1);
      assert.equal(ledger[0].type, "CREDIT_SALE");
      assert.equal(ledger[0].orderNumber, created.orderNumber);
      assert.equal(ledger[0].recordedBy, "Test Admin");
      assert.equal(await credit.ledgerBalance(customer._id), 29000);

      const approved = await Order.findById(created._id);
      assert.equal(approved.paymentMode, "CREDIT");
      assert.equal(approved.paymentStatus, "UNPAID");
      const days = Math.round((approved.dueDate - approved.approval.approvedAt) / 86400000);
      assert.equal(days, 15);
    });

    test("approval rechecks credit against the current balance", async () => {
      const created = await place();
      await Customer.updateOne({ whatsappPhone: ALICE }, { $set: { outstandingAmount: 90000 } });

      await assert.rejects(approveOrder(created._id, "Test Admin", approvalDeps()), /Insufficient customer credit/);

      const held = await Order.findById(created._id);
      assert.equal(held.status, "ON_HOLD");
      assert.equal((await productByCode("RICE-BAS-25")).stock, 40);
      assert.equal((await customerOf(ALICE)).outstandingAmount, 90000);
    });

    test("an over-limit exception needs a reason and is recorded in the order and ledger", async () => {
      await Customer.updateOne({ whatsappPhone: ALICE }, { $set: { creditLimit: 10000 } });
      const held = await place();
      assert.equal(held.status, "ON_HOLD");

      await assert.rejects(
        approveOrder(held._id, "Test Admin", approvalDeps(), { creditException: { reason: "  " } }),
        /reason is required/
      );
      assert.equal((await customerOf(ALICE)).outstandingAmount, 0);

      const result = await approveOrder(held._id, "Test Admin", approvalDeps(), {
        creditException: { reason: "Long-standing customer, owner agreed" },
      });
      assert.equal(result.approved, true);
      assert.equal(result.order.creditApproval.exception, true);
      assert.equal(result.order.creditApproval.reason, "Long-standing customer, owner agreed");
      assert.equal(result.order.creditApproval.authorizedBy, "Test Admin");
      const [entry] = await CreditTransaction.find({ customerId: held.customerId });
      assert.equal(entry.exception, true);
      assert.equal(entry.exceptionReason, "Long-standing customer, owner agreed");
      assert.equal((await customerOf(ALICE)).outstandingAmount, 29000);
    });

    test("an exception cannot override a disabled credit account", async () => {
      const held = await place(CAROL);
      await assert.rejects(
        approveOrder(held._id, "Test Admin", approvalDeps(), { creditException: { reason: "please" } }),
        /Credit is not enabled/
      );
      assert.equal((await customerOf(CAROL)).outstandingAmount, 0);
    });

    test("a cash or UPI sale is approved without touching credit", async () => {
      const held = await place(CAROL);
      const result = await approveOrder(held._id, "Test Admin", approvalDeps(), { paymentMode: "UPI" });
      assert.equal(result.approved, true);
      assert.equal(result.order.paymentMode, "UPI");
      assert.equal(result.order.paymentStatus, "PAID");
      assert.equal(result.order.amountPaid, 29000);
      assert.equal((await customerOf(CAROL)).outstandingAmount, 0);
      assert.equal(await CreditTransaction.countDocuments({}), 0);
    });
  });

  // ------------------------------------------------------------------
  describe("payments and ledger", () => {
    const admin = "Test Admin";
    async function approvedCreditOrder(phone = ALICE) {
      await say(phone, "I need 20 bags of basmati rice");
      const [created] = await ordersOf(phone);
      await approveOrder(created._id, admin, approvalDeps());
      return created;
    }
    const pay = (customer, extra = {}) =>
      credit.recordPayment({
        customerId: customer._id,
        amount: 10000,
        method: "UPI",
        reference: `UTR-${crypto.randomBytes(4).toString("hex")}`,
        recordedBy: admin,
        ...extra,
      });

    test("a partial payment reduces the balance and marks the order partially paid", async () => {
      const created = await approvedCreditOrder();
      const customer = await customerOf(ALICE);

      const result = await pay(customer, { amount: 15000 });

      assert.equal(result.entry.type, "PAYMENT");
      assert.equal((await customerOf(ALICE)).outstandingAmount, 14000);
      const order = await Order.findById(created._id);
      assert.equal(order.paymentStatus, "PARTIAL");
      assert.equal(order.amountPaid, 15000);
      assert.equal(await credit.ledgerBalance(customer._id), 14000);
      assert.equal(result.entry.allocations[0].orderNumber, created.orderNumber);
    });

    test("a full payment clears the balance and marks the order paid", async () => {
      const created = await approvedCreditOrder();
      const customer = await customerOf(ALICE);
      await pay(customer, { amount: 29000, method: "CASH", reference: null });
      assert.equal((await customerOf(ALICE)).outstandingAmount, 0);
      assert.equal((await Order.findById(created._id)).paymentStatus, "PAID");
      const summary = await credit.getAccountSummary(await customerOf(ALICE));
      assert.equal(summary.nextDueDate, null);
      assert.equal(summary.isOverdue, false);
    });

    test("overpayment is rejected and changes nothing", async () => {
      await approvedCreditOrder();
      const customer = await customerOf(ALICE);
      await assert.rejects(pay(customer, { amount: 29000.01 }), /exceeds the outstanding balance/);
      assert.equal((await customerOf(ALICE)).outstandingAmount, 29000);
      assert.equal(await CreditTransaction.countDocuments({ type: "PAYMENT" }), 0);
    });

    test("a payment with nothing owed is rejected", async () => {
      const customer = await customerOf(BOB);
      await assert.rejects(pay(customer, { amount: 1 }), /exceeds the outstanding balance/);
    });

    test("duplicate submissions and reused references are prevented", async () => {
      await approvedCreditOrder();
      const customer = await customerOf(ALICE);

      const first = await pay(customer, { amount: 5000, idempotencyKey: "form-1", reference: "UTR-1" });
      const retry = await pay(customer, { amount: 5000, idempotencyKey: "form-1", reference: "UTR-1" });
      assert.equal(first.duplicate, false);
      assert.equal(retry.duplicate, true);
      await assert.rejects(
        pay(customer, { amount: 5000, idempotencyKey: "form-2", reference: "utr-1" }),
        /already recorded/
      );
      assert.equal((await customerOf(ALICE)).outstandingAmount, 24000);
      assert.equal(await CreditTransaction.countDocuments({ type: "PAYMENT" }), 1);
    });

    test("payment details are validated", async () => {
      await approvedCreditOrder();
      const customer = await customerOf(ALICE);
      await assert.rejects(pay(customer, { amount: 0 }), /positive/);
      await assert.rejects(pay(customer, { amount: -5 }), /positive/);
      await assert.rejects(pay(customer, { amount: "abc" }), /positive/);
      await assert.rejects(pay(customer, { amount: 10.123 }), /two decimal/);
      await assert.rejects(pay(customer, { method: "BARTER" }), /Payment method/);
      await assert.rejects(pay(customer, { reference: "" }), /reference number is required/);
      await assert.rejects(pay(customer, { paymentDate: "2999-01-01" }), /future/);
      assert.equal((await customerOf(ALICE)).outstandingAmount, 29000);
    });

    test("a reversal restores the balance and order payment status exactly once", async () => {
      const created = await approvedCreditOrder();
      const customer = await customerOf(ALICE);
      const { entry } = await pay(customer, { amount: 29000, reference: "UTR-REV" });

      await assert.rejects(credit.reversePayment({ transactionId: entry._id, reason: "", recordedBy: admin }), /reason is required/);
      await credit.reversePayment({ transactionId: entry._id, reason: "Cheque bounced", recordedBy: admin });
      await assert.rejects(
        credit.reversePayment({ transactionId: entry._id, reason: "again", recordedBy: admin }),
        /already reversed/
      );

      assert.equal((await customerOf(ALICE)).outstandingAmount, 29000);
      assert.equal((await Order.findById(created._id)).paymentStatus, "UNPAID");
      assert.equal(await credit.ledgerBalance(customer._id), 29000);
      // The reference can be used again after the payment was reversed.
      await pay(customer, { amount: 1000, reference: "UTR-REV" });
    });

    test("adjustments are audited, need a reason and cannot make the balance negative", async () => {
      await approvedCreditOrder();
      const customer = await customerOf(ALICE);
      await assert.rejects(
        credit.recordAdjustment({ customerId: customer._id, amount: 100, direction: "DECREASE", reason: "", recordedBy: admin }),
        /reason is required/
      );
      await credit.recordAdjustment({ customerId: customer._id, amount: 1000, direction: "DECREASE", reason: "Goodwill discount", recordedBy: admin });
      await assert.rejects(
        credit.recordAdjustment({ customerId: customer._id, amount: 99999, direction: "DECREASE", reason: "too much", recordedBy: admin }),
        /negative/
      );
      assert.equal((await customerOf(ALICE)).outstandingAmount, 28000);
      assert.equal(await credit.ledgerBalance(customer._id), 28000);
    });

    test("due dates drive overdue status", async () => {
      const created = await approvedCreditOrder();
      const fresh = await customerOf(ALICE);
      let summary = await credit.getAccountSummary(fresh);
      assert.equal(summary.isOverdue, false);
      assert.equal(Math.round((summary.nextDueDate - new Date()) / 86400000), 15);
      assert.equal(summary.availableCredit, 71000);
      assert.equal(summary.utilizationPercent, 29);

      await Order.updateOne({ _id: created._id }, { $set: { dueDate: new Date(Date.now() - 3 * 86400000) } });
      summary = await credit.getAccountSummary(fresh);
      assert.equal(summary.isOverdue, true);
      assert.equal(summary.overdueAmount, 29000);

      await pay(fresh, { amount: 29000 });
      summary = await credit.getAccountSummary(await customerOf(ALICE));
      assert.equal(summary.isOverdue, false);
    });

    test("payment terms set the due date", async () => {
      await Customer.updateOne({ whatsappPhone: ALICE }, { $set: { paymentTermsDays: 30 } });
      const created = await approvedCreditOrder();
      const order = await Order.findById(created._id);
      assert.equal(Math.round((order.dueDate - order.approval.approvedAt) / 86400000), 30);
    });

    test("existing balances migrate once as opening-balance entries without changing them", async () => {
      await Customer.updateOne({ whatsappPhone: BOB }, { $set: { outstandingAmount: 35000, creditLimit: 100000 } });

      const first = await credit.migrateOpeningBalances();
      const second = await credit.migrateOpeningBalances();

      assert.equal(first.created, 1);
      assert.equal(second.created, 0);
      const customer = await customerOf(BOB);
      assert.equal(customer.outstandingAmount, 35000);
      assert.equal(customer.creditEnabled, true);
      assert.equal((await customerOf(CAROL)).creditEnabled, false);
      const entries = await CreditTransaction.find({ customerId: customer._id });
      assert.equal(entries.length, 1);
      assert.equal(entries[0].type, "OPENING_BALANCE");
      assert.equal(await credit.ledgerBalance(customer._id), 35000);

      // Example from the brief: 35,000 outstanding, customer pays 15,000.
      await pay(customer, { amount: 15000 });
      assert.equal((await customerOf(BOB)).outstandingAmount, 20000);
      assert.equal((await credit.getAccountSummary(await customerOf(BOB))).availableCredit, 80000);
    });

    // FerretDB loses concurrent updates, so atomicity can only be shown on real MongoDB.
    const realMongoOnly = { skip: process.env.TEST_MONGO_FERRETDB_COMPAT === "1" };

    test("concurrent payments never overdraw the balance (real MongoDB only)", realMongoOnly, async () => {
      await approvedCreditOrder();
      const customer = await customerOf(ALICE);
      const results = await Promise.allSettled(
        Array.from({ length: 10 }, (_, index) => pay(customer, { amount: 5000, reference: `UTR-C${index}` }))
      );
      const ok = results.filter((r) => r.status === "fulfilled").length;
      assert.equal(ok, 5);
      assert.equal((await customerOf(ALICE)).outstandingAmount, 4000);
      assert.equal(await credit.ledgerBalance(customer._id), 4000);
    });

    test("the same payment submitted concurrently is recorded once (real MongoDB only)", realMongoOnly, async () => {
      await approvedCreditOrder();
      const customer = await customerOf(ALICE);
      await Promise.allSettled(
        Array.from({ length: 6 }, () => pay(customer, { amount: 5000, idempotencyKey: "same-click", reference: "UTR-ONE" }))
      );
      assert.equal(await CreditTransaction.countDocuments({ type: "PAYMENT" }), 1);
      assert.equal((await customerOf(ALICE)).outstandingAmount, 24000);
    });

    test("concurrent approvals commit the credit sale once (real MongoDB only)", realMongoOnly, async () => {
      await say(ALICE, "I need 20 bags of basmati rice");
      const [created] = await ordersOf(ALICE);
      await Promise.allSettled(
        Array.from({ length: 5 }, () => approveOrder(created._id, admin, approvalDeps()))
      );
      assert.equal((await customerOf(ALICE)).outstandingAmount, 29000);
      assert.equal(await CreditTransaction.countDocuments({ type: "CREDIT_SALE" }), 1);
      assert.equal((await productByCode("RICE-BAS-25")).stock, 20);
    });
  });

  // ------------------------------------------------------------------
  describe("account questions from the WhatsApp sender's own records", () => {
    test("owed amount, available credit, due date and part payments come from the ledger", async () => {
      await say(ALICE, "I need 20 bags of basmati rice");
      const [created] = await ordersOf(ALICE);
      await approveOrder(created._id, "Test Admin", approvalDeps());
      await credit.recordPayment({ customerId: (await customerOf(ALICE))._id, amount: 9000, method: "CASH", recordedBy: "Test Admin" });
      // The model may classify these badly, and may even name another customer.
      overrides.set("How much do I owe?", asIntent("INQUIRE"));
      overrides.set("How much credit is available?", asIntent("OTHER"));
      overrides.set("When is my payment due?", asIntent("OTHER"));
      overrides.set("Can I pay part of my bill?", asIntent("OTHER"));

      const [owe] = await say(ALICE, "How much do I owe?");
      const [available] = await say(ALICE, "How much credit is available?");
      const [due] = await say(ALICE, "When is my payment due?");
      const [part] = await say(ALICE, "Can I pay part of my bill?");

      assert.match(owe.text, /Outstanding balance: INR 20000\.00/);
      assert.match(available.text, /Available credit: INR 80000\.00/);
      assert.match(available.text, /Credit limit: INR 100000\.00/);
      assert.match(due.text, /Next payment due date: \d{4}-\d{2}-\d{2}/);
      assert.match(due.text, /Outstanding balance: INR 20000\.00/);
      assert.match(part.text, /Partial payments are accepted/);
      for (const reply of [owe, available, due, part]) assert.equal(reply.to, ALICE);
    });

    test("another customer's balance is never revealed", async () => {
      await Customer.updateOne({ whatsappPhone: BOB }, { $set: { outstandingAmount: 12345 } });
      await credit.migrateOpeningBalances();
      overrides.set("How much do I owe?", asIntent("CHECK_CREDIT"));

      const [alice] = await say(ALICE, "How much do I owe?");
      const [bob] = await say(BOB, "How much do I owe?");

      assert.match(alice.text, /Outstanding balance: INR 0\.00/);
      assert.doesNotMatch(alice.text, /12345/);
      assert.match(bob.text, /Outstanding balance: INR 12345\.00/);
    });

    test("a customer without credit is told so", async () => {
      overrides.set("How much credit is available?", asIntent("CHECK_CREDIT"));
      const [reply] = await say(CAROL, "How much credit is available?");
      assert.match(reply.text, /Credit is not enabled/);
    });
  });

  describe("priority 5: admin API used by the dashboard", () => {
    async function adminGet(path, { method = "GET", body } = {}) {
      const previousToken = process.env.ADMIN_API_TOKEN;
      process.env.ADMIN_API_TOKEN = "workflow-test-admin-token";
      const server = require("../server").listen(0);
      try {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin${path}`, {
          method,
          headers: {
            Authorization: "Bearer workflow-test-admin-token",
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return { status: response.status, body: await response.json() };
      } finally {
        await new Promise((resolve) => server.close(resolve));
        if (previousToken === undefined) delete process.env.ADMIN_API_TOKEN;
        else process.env.ADMIN_API_TOKEN = previousToken;
      }
    }

    test("dashboard shows orders with customers, approved revenue and low stock", async () => {
      await say(ALICE, "I need 20 bags of basmati rice");
      await say(BOB, "10 boxes of maggi");
      const [aliceOrder] = await ordersOf(ALICE);
      await approveOrder(aliceOrder._id, "Test Admin", approvalDeps());
      await Product.updateOne({ productCode: "MAGGI-12" }, { $set: { stock: 3, stockQuantity: 3, reorderLevel: 5 } });

      const { status, body } = await adminGet("/dashboard");

      assert.equal(status, 200);
      assert.equal(body.totalOrders, 2);
      assert.equal(body.approvedOrders, 1);
      assert.equal(body.pendingApprovals, 1);
      assert.equal(body.totalCustomers, 3);
      assert.equal(body.approvedRevenue, 29000);
      assert.ok(body.recentOrders.every((o) => o.customerId && o.customerId.whatsappPhone));
      assert.ok(body.lowStockProducts.some((p) => p.name.startsWith("Maggi") && p.stock === 3));
      assert.equal(body.activeConversations, 1);
      assert.ok(body.recentConversations.every((c) => c.customerId && c.customerId.name));
      assert.ok(body.recentMessages.every((m) => m.customerId && m.customerId.whatsappPhone));
    });

    test("customer chat history contains only that customer's messages in order", async () => {
      await say(ALICE, "I need 20 bags of basmati rice");
      await say(BOB, "10 boxes of maggi");
      const alice = await customerOf(ALICE);

      const { status, body } = await adminGet(`/customers/${alice._id}/messages`);

      assert.equal(status, 200);
      assert.equal(body[0].direction, "INBOUND");
      assert.equal(body[0].text, "I need 20 bags of basmati rice");
      assert.ok(body.some((m) => m.direction === "OUTBOUND" && /Basmati/.test(m.text)));
      assert.ok(body.every((m) => !/maggi/i.test(m.text)));
      assert.equal((await adminGet("/customers/not-an-id/messages")).status, 400);
    });

    test("credit dashboard, payment API, ledger and conversations reflect real records", async () => {
      await say(ALICE, "I need 20 bags of basmati rice");
      const [created] = await ordersOf(ALICE);
      const alice = await customerOf(ALICE);

      const approved = await adminGet(`/orders/${created._id}/approve`, { method: "POST", body: { approvedBy: "Dashboard Admin" } });
      assert.equal(approved.status, 200);

      const paid = await adminGet(`/customers/${alice._id}/payments`, {
        method: "POST",
        body: { amount: 9000, method: "UPI", reference: "UTR-API-1", idempotencyKey: "k1", recordedBy: "Dashboard Admin" },
      });
      assert.equal(paid.status, 201);
      const again = await adminGet(`/customers/${alice._id}/payments`, {
        method: "POST",
        body: { amount: 9000, method: "UPI", reference: "UTR-API-1", idempotencyKey: "k1" },
      });
      assert.equal(again.status, 200);
      assert.equal(again.body.duplicate, true);
      const over = await adminGet(`/customers/${alice._id}/payments`, {
        method: "POST",
        body: { amount: 999999, method: "CASH" },
      });
      assert.equal(over.status, 409);
      assert.equal(over.body.code, "OVERPAYMENT");

      const summary = (await adminGet("/credit/summary")).body;
      assert.equal(summary.totalReceivables, 20000);
      assert.equal(summary.customersWithBalance.length, 1);
      assert.equal(summary.customersWithBalance[0].availableCredit, 80000);
      assert.equal(summary.recentPayments[0].customerId.name, "Alice Traders");
      assert.equal(summary.totalAvailableCredit, 180000);

      const ledger = (await adminGet(`/customers/${alice._id}/ledger`)).body;
      assert.equal(ledger.balanceMatchesLedger, true);
      assert.deepEqual(ledger.entries.map((e) => e.type).sort(), ["CREDIT_SALE", "PAYMENT"]);

      const customers = (await adminGet("/customers")).body;
      const row = customers.find((c) => c.whatsappPhone === ALICE);
      assert.equal(row.credit.outstandingAmount, 20000);
      assert.ok(row.credit.nextDueDate);

      const dashboard = (await adminGet("/dashboard")).body;
      assert.equal(dashboard.totalReceivables, 20000);
      assert.equal(dashboard.overdueAccounts, 0);
      assert.equal(dashboard.recentPayments.length, 1);

      const conversations = (await adminGet("/conversations")).body;
      assert.equal(conversations.length, 1);
      assert.equal(conversations[0].customer.whatsappPhone, ALICE);
      assert.equal(conversations[0].latestOrder.orderNumber, created.orderNumber);
    });

    test("credit profile updates cannot edit the balance, and rejection needs a reason", async () => {
      const alice = await customerOf(ALICE);
      const updated = await adminGet(`/customers/${alice._id}/credit`, {
        method: "PUT",
        body: { creditLimit: 50000, creditEnabled: true, paymentTermsDays: 30, outstandingAmount: 1 },
      });
      assert.equal(updated.status, 200);
      assert.equal(updated.body.creditLimit, 50000);
      assert.equal(updated.body.paymentTermsDays, 30);
      assert.equal((await customerOf(ALICE)).outstandingAmount, 0);
      assert.equal((await adminGet(`/customers/${alice._id}/credit`, { method: "PUT", body: { creditLimit: -1 } })).status, 400);

      await say(ALICE, "I need 20 bags of basmati rice");
      const [pending] = await ordersOf(ALICE);
      const noReason = await adminGet(`/orders/${pending._id}/reject`, { method: "POST", body: {} });
      assert.equal(noReason.status, 400);
      const rejected = await adminGet(`/orders/${pending._id}/reject`, { method: "POST", body: { rejectionReason: "Out of stock soon" } });
      assert.equal(rejected.status, 200);
    });
  });
});
