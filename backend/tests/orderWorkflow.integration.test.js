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

  const originalCustomerUpdate = Customer.findOneAndUpdate.bind(Customer);
  Customer.findOneAndUpdate = async (filter, update, options) => {
    if (!filter.$expr) return originalCustomerUpdate(filter, update, options);
    const amount = filter.$expr.$lte[0].$add[1];
    const doc = await Customer.collection.findOne({ _id: filter._id });
    const outstanding = (doc && doc.outstandingAmount) || 0;
    if (!doc || outstanding + amount > (doc.creditLimit || 0)) return null;
    const result = await Customer.collection.updateOne(
      { _id: doc._id, outstandingAmount: doc.outstandingAmount },
      { $inc: { outstandingAmount: amount } }
    );
    return result.modifiedCount === 1 ? Customer.findById(doc._id) : null;
  };
}

const models = [Customer, Conversation, Message, Order, Product, Counter];
const ALICE = "+919900000001";
const BOB = "+919900000002";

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
    notifications = [];
    groundedCalls = [];
    deps = {
      extractOrder: async (text) => {
        const extraction = EXTRACTIONS.get(text);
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

      assert.equal(await Customer.countDocuments({}), 2);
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

  describe("priority 5: admin API used by the dashboard", () => {
    async function adminGet(path) {
      const previousToken = process.env.ADMIN_API_TOKEN;
      process.env.ADMIN_API_TOKEN = "workflow-test-admin-token";
      const server = require("../server").listen(0);
      try {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin${path}`, {
          headers: { Authorization: "Bearer workflow-test-admin-token" },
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
      assert.equal(body.totalCustomers, 2);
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
  });
});
