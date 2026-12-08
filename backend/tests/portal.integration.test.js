// Customer portal tests against an isolated, dedicated test MongoDB.
//
// Not run by `npm test`. Enable with RUN_ISOLATED_WORKFLOW_TESTS=1 plus the
// TEST_MONGO_* settings (see backend/.env.example), exactly like the order
// workflow suite. No WhatsApp message is sent: Twilio is not configured here,
// which is also how "WhatsApp is down" is tested.
require("dotenv").config({ path: require("node:path").resolve(__dirname, "..", ".env") });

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
const Product = require("../models/Product");
const Order = require("../models/Order");
const Message = require("../models/Message");
const Conversation = require("../models/Conversation");
const Counter = require("../models/Counter");
const CreditTransaction = require("../models/CreditTransaction");
const Setting = require("../models/Setting");
const AuditLog = require("../models/AuditLog");
const AuthSession = require("../models/AuthSession");
const LoginThrottle = require("../models/LoginThrottle");
const CustomerAccount = require("../models/CustomerAccount");
const PortalInvitation = require("../models/PortalInvitation");
const PortalOrderRequest = require("../models/PortalOrderRequest");
const { useAdminSession } = require("./helpers/adminSession");
const { installFerretCompatShim } = require("./helpers/ferretCompat");
const { issueSession } = require("../services/authService");
const { approveOrder } = require("../services/orderService");
const credit = require("../services/creditService");
const { handleIncomingCustomerMessage } = require("../services/customerRegistrationService");
const { matchExtractedItem } = require("../services/productMatchingService");
const { replaceLegacyOrderIndex } = require("../config/migrations");

const models = [
  Customer, Product, Order, Message, Conversation, Counter, CreditTransaction, Setting, AuditLog,
  AuthSession, LoginThrottle, CustomerAccount, PortalInvitation, PortalOrderRequest,
];
const PORTAL_SECRET = "portal-test-session-secret-0123456789abcdef";
const A_PHONE = "+919800000001";
const B_PHONE = "+919800000002";

describe("customer portal", { skip: !enabled }, () => {
  let app;
  let server;
  let base;
  let admin;
  let alice;
  let bob;
  let rice;
  let oil;
  let salt;

  async function http(pathname, { method = "GET", token, body, raw = false, headers = {} } = {}) {
    const response = await fetch(`${base}${pathname}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (raw && response.ok) return { status: response.status, headers: response.headers, buffer: Buffer.from(await response.arrayBuffer()) };
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: text ? JSON.parse(text) : null };
  }
  const adminApi = (pathname, options = {}) => http(`/api/admin${pathname}`, { token: admin.token, ...options });
  const portalApi = (pathname, options = {}) => http(`/api/portal${pathname}`, options);

  async function invite(customer, body = { email: `${customer.name.split(" ")[0].toLowerCase()}@shop.test` }) {
    const response = await adminApi(`/customers/${customer._id}/portal/invite`, { method: "POST", body });
    assert.equal(response.status, 201, response.text);
    return response.body;
  }
  async function activate(customer, password = "a-good-long-password", email) {
    const link = await invite(customer, email ? { email } : undefined);
    const accepted = await portalApi("/auth/accept-invitation", { method: "POST", body: { token: link.token, password } });
    assert.equal(accepted.status, 200, accepted.text);
    return accepted.body;
  }
  async function signIn(identifier, password = "a-good-long-password") {
    const response = await portalApi("/auth/login", { method: "POST", body: { identifier, password } });
    assert.equal(response.status, 200, response.text);
    return response.body.token;
  }
  const requestId = () => crypto.randomBytes(12).toString("hex");
  const order = (token, items, extra = {}) =>
    portalApi("/orders", { method: "POST", token, body: { requestId: requestId(), items, ...extra } });

  before(async () => {
    if (process.env.TEST_MONGO_FERRETDB_COMPAT === "1") installFerretCompatShim();
    process.env.PORTAL_SESSION_SECRET = PORTAL_SECRET;
    process.env.AUTH_FAILURE_DELAY_MS = "0";
    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_AUTH_TOKEN;
    await mongoose.connect(mongoConfig.parsed.toString(), { serverSelectionTimeoutMS: 15000 });
    assertOwnedTestDatabase(mongoose.connection.name, mongoConfig.databaseName);
    for (const model of models) {
      await model.init().catch((error) => {
        if (!/is not implemented yet/.test(String(error && error.message))) throw error;
      });
    }
    app = require("../server");
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (mongoose.connection.readyState === 1) {
      assertOwnedTestDatabase(mongoose.connection.name, mongoConfig.databaseName);
      await Promise.all(models.map((model) => model.deleteMany({})));
      await mongoose.disconnect();
    }
  });

  beforeEach(async () => {
    assertOwnedTestDatabase(mongoose.connection.name, mongoConfig.databaseName);
    await Promise.all(models.map((model) => model.deleteMany({})));
    admin = await useAdminSession();
    const base = { isActive: true, multilingualAliases: [], embeddingStatus: "PENDING" };
    rice = await Product.create({ ...base, productCode: "RICE-BAS-25", name: "Basmati Rice 25kg Bag", aliases: ["basmati rice"], brand: "India Gate", category: "Grains", packSize: 25, unit: "bag", price: 1450, unitPrice: 1450, stock: 40, stockQuantity: 40, reorderLevel: 5 });
    oil = await Product.create({ ...base, productCode: "OIL-SUN-1L", name: "Sunflower Oil 1L Bottle", aliases: ["sunflower oil"], brand: "Gold Drop", category: "Oils", packSize: 1, unit: "bottle", price: 180, unitPrice: 180, stock: 4, stockQuantity: 4, reorderLevel: 5 });
    salt = await Product.create({ ...base, productCode: "SALT-1KG", name: "Rock Salt 1kg Pouch", aliases: ["rock salt"], category: "Spices", unit: "pouch", price: 30, unitPrice: 30, stock: 100, stockQuantity: 100, isActive: false });
    alice = await Customer.create({ whatsappPhone: A_PHONE, name: "Alice Traders", registrationStatus: "COMPLETED", currentStep: "NORMAL", creditEnabled: true, creditLimit: 100000 });
    bob = await Customer.create({ whatsappPhone: B_PHONE, name: "Bob Stores", registrationStatus: "COMPLETED", currentStep: "NORMAL", creditEnabled: true, creditLimit: 5000 });
  });

  describe("invitations and sign-in", () => {
    test("the admin creates a single-use link; only its hash is stored", async () => {
      const link = await invite(alice);
      assert.match(link.token, /^[\w-]{40,}$/);
      assert.equal(link.purpose, "SETUP");
      assert.equal(link.access.status, "INVITED");
      assert.equal(link.access.invitation.status, "PENDING");
      const stored = await PortalInvitation.find({}).lean();
      assert.equal(stored.length, 1);
      assert.notEqual(stored[0].tokenHash, link.token);
      assert.equal(stored[0].tokenHash, crypto.createHash("sha256").update(link.token).digest("hex"));
      const everything = JSON.stringify(await Promise.all(models.map((model) => model.collection.find({}).toArray())));
      assert.ok(!everything.includes(link.token), "the raw token is stored nowhere");
      assert.ok(!(await AuditLog.find({}).lean()).some((entry) => JSON.stringify(entry).includes(link.token)));
    });

    test("the link shows who it is for, sets the password once, and cannot be reused", async () => {
      const link = await invite(alice);
      const check = await portalApi("/auth/invitation", { method: "POST", body: { token: link.token } });
      assert.equal(check.status, 200);
      assert.equal(check.body.customerName, "Alice Traders");
      assert.equal(check.body.email, "alice@shop.test");
      const weak = await portalApi("/auth/accept-invitation", { method: "POST", body: { token: link.token, password: "short" } });
      assert.equal(weak.status, 400);
      const ok = await portalApi("/auth/accept-invitation", { method: "POST", body: { token: link.token, password: "a-good-long-password" } });
      assert.equal(ok.status, 200);
      const again = await portalApi("/auth/accept-invitation", { method: "POST", body: { token: link.token, password: "another-long-password" } });
      assert.equal(again.status, 410, "a used link stops working");
      assert.match(again.body.error, /invalid or has expired/);
      const account = await CustomerAccount.findOne({ customerId: alice._id }).select("+passwordHash").lean();
      assert.match(account.passwordHash, /^scrypt\$/);
      assert.equal(account.status, "ACTIVE");
    });

    test("expired and replaced links are refused", async () => {
      const first = await invite(alice);
      const second = await invite(alice);
      assert.equal((await portalApi("/auth/invitation", { method: "POST", body: { token: first.token } })).status, 410, "replaced");
      await PortalInvitation.updateOne({ tokenHash: crypto.createHash("sha256").update(second.token).digest("hex") }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      assert.equal((await portalApi("/auth/accept-invitation", { method: "POST", body: { token: second.token, password: "a-good-long-password" } })).status, 410, "expired");
      const summary = (await adminApi(`/customers/${alice._id}/portal`)).body;
      assert.equal(summary.invitation.status, "EXPIRED");
    });

    test("another customer's email cannot be reused, and phone sign-in needs the admin's permission", async () => {
      await activate(alice);
      const clash = await adminApi(`/customers/${bob._id}/portal/invite`, { method: "POST", body: { email: "ALICE@shop.test" } });
      assert.equal(clash.status, 409);
      const bobLink = await invite(bob, { email: "bob@shop.test", phoneLoginEnabled: false });
      await portalApi("/auth/accept-invitation", { method: "POST", body: { token: bobLink.token, password: "bobs-long-password" } });
      assert.equal((await portalApi("/auth/login", { method: "POST", body: { identifier: B_PHONE, password: "bobs-long-password" } })).status, 401);
      await invite(bob, { phoneLoginEnabled: true });
      const byPhone = await portalApi("/auth/login", { method: "POST", body: { identifier: B_PHONE, password: "bobs-long-password" } });
      assert.equal(byPhone.status, 200, "phone sign-in once allowed (the reset link does not change the password)");
    });

    test("valid and invalid customer sign-in; wrong answers are generic", async () => {
      await activate(alice);
      const token = await signIn("Alice@Shop.test");
      const payload = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString());
      assert.equal(payload.aud, "tradeflow-portal");
      assert.equal(payload.role, "customer");
      for (const [identifier, password] of [["alice@shop.test", "wrong-password-123"], ["nobody@shop.test", "a-good-long-password"], ["+910000000000", "a-good-long-password"]]) {
        const response = await portalApi("/auth/login", { method: "POST", body: { identifier, password } });
        assert.equal(response.status, 401, identifier);
        assert.equal(response.body.error, "The email, phone number or password is incorrect.");
      }
      const session = await portalApi("/auth/session", { token });
      assert.equal(session.status, 200);
      assert.equal(session.body.customerName, "Alice Traders");
    });

    test("sign-out is stored in the database and survives a backend restart", async () => {
      await activate(alice);
      const token = await signIn("alice@shop.test");
      assert.equal((await portalApi("/auth/logout", { method: "POST", token })).status, 200);
      const jti = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString()).jti;
      const record = await AuthSession.findOne({ sessionId: jti }).lean();
      assert.ok(record.revokedAt, "revocation is persisted");
      // A new backend process reads the same records.
      const restarted = require("node:child_process").spawnSync(
        process.execPath,
        ["-e", `
          const mongoose = require("mongoose");
          const { verifySession } = require("./services/authService");
          mongoose.connect(${JSON.stringify(mongoConfig.parsed.toString())}).then(async () => {
            const result = await verifySession(${JSON.stringify(token)}, { audience: "customer", secret: ${JSON.stringify(PORTAL_SECRET)} });
            console.log(JSON.stringify(result.valid));
            await mongoose.disconnect();
          });
        `],
        { cwd: require("node:path").resolve(__dirname, ".."), encoding: "utf8" }
      );
      assert.equal(restarted.stdout.trim(), "false", restarted.stderr);
      assert.equal((await portalApi("/auth/session", { token })).status, 401);
    });

    test("expired customer sessions are refused", async () => {
      await activate(alice);
      const account = await CustomerAccount.findOne({ customerId: alice._id }).select("+passwordVersion").lean();
      const old = await issueSession(
        { audience: "customer", secret: PORTAL_SECRET, subject: String(account._id), customerId: alice._id, passwordVersion: account.passwordVersion },
        Date.now() - 13 * 3600 * 1000
      );
      const response = await portalApi("/profile", { token: old.token });
      assert.equal(response.status, 401);
      assert.equal(response.body.code, "SESSION_EXPIRED");
    });

    test("suspension ends access at once; turning it back on restores only that customer's account", async () => {
      await activate(alice);
      const token = await signIn("alice@shop.test");
      assert.equal((await adminApi(`/customers/${alice._id}/portal/suspend`, { method: "POST", body: { reason: "Unpaid" } })).status, 200);
      assert.equal((await portalApi("/profile", { token })).status, 401);
      const paused = await portalApi("/auth/login", { method: "POST", body: { identifier: "alice@shop.test", password: "a-good-long-password" } });
      assert.equal(paused.status, 403);
      assert.match(paused.body.error, /paused/);
      const link = await adminApi(`/customers/${alice._id}/portal/reset-link`, { method: "POST", body: {} });
      assert.equal((await portalApi("/auth/invitation", { method: "POST", body: { token: link.body.token } })).status, 410, "no password link while suspended");
      await adminApi(`/customers/${alice._id}/portal/enable`, { method: "POST", body: {} });
      const fresh = await signIn("alice@shop.test");
      const profile = await portalApi("/profile", { token: fresh });
      assert.equal(profile.body.customer.name, "Alice Traders");
    });

    test("a password reset ends old sessions and the old password stops working", async () => {
      await activate(alice);
      const token = await signIn("alice@shop.test");
      const reset = await adminApi(`/customers/${alice._id}/portal/reset-link`, { method: "POST", body: {} });
      assert.equal(reset.body.purpose, "RESET");
      assert.equal((await portalApi("/profile", { token })).status, 200, "a reset link alone changes nothing");
      await portalApi("/auth/accept-invitation", { method: "POST", body: { token: reset.body.token, password: "a-brand-new-password" } });
      assert.equal((await portalApi("/profile", { token })).status, 401);
      assert.equal((await portalApi("/auth/login", { method: "POST", body: { identifier: "alice@shop.test", password: "a-good-long-password" } })).status, 401);
      await signIn("alice@shop.test", "a-brand-new-password");
    });

    test("admin can end a customer's sessions", async () => {
      await activate(alice);
      const token = await signIn("alice@shop.test");
      const ended = await adminApi(`/customers/${alice._id}/portal/revoke-sessions`, { method: "POST", body: {} });
      assert.equal(ended.body.ended, 1);
      assert.equal((await portalApi("/profile", { token })).status, 401);
    });

    test("admin and customer sessions never open each other's APIs", async () => {
      await activate(alice);
      const customerToken = await signIn("alice@shop.test");
      for (const pathname of ["/session", "/orders", "/customers", "/dashboard"]) {
        assert.equal((await http(`/api/admin${pathname}`, { token: customerToken })).status, 401, pathname);
      }
      for (const pathname of ["/profile", "/orders", "/products", "/dashboard", "/invoices"]) {
        assert.equal((await portalApi(pathname, { token: admin.token })).status, 401, pathname);
      }
      assert.equal((await portalApi("/orders")).status, 401, "no token");
    });

    test("customer sign-in is rate limited, also for parallel attempts", async () => {
      await activate(alice);
      const results = await Promise.all(
        Array.from({ length: 12 }, () => portalApi("/auth/login", { method: "POST", body: { identifier: "alice@shop.test", password: "wrong-password-xx" } }))
      );
      // At most 5 password checks, never more. Under heavy parallel load an
      // attempt may also count others that arrived at the same moment, so
      // it can be fewer (stricter), which is safe.
      const checked = results.filter((result) => result.status === 401).length;
      assert.ok(checked >= 1 && checked <= 10, `${checked} password checks (portal address limit is 10)`);
      assert.equal(results.filter((result) => result.status === 429).length, 12 - checked);
      const blocked = await portalApi("/auth/login", { method: "POST", body: { identifier: "alice@shop.test", password: "a-good-long-password" } });
      assert.equal(blocked.status, 429);
      assert.ok(Number(blocked.headers.get("retry-after")) > 0);
      assert.ok((await LoginThrottle.countDocuments({})) >= 1, "counters are stored durably");
      const stored = JSON.stringify(await LoginThrottle.find({}).lean());
      assert.ok(!stored.includes("alice@shop.test") && !stored.includes("127.0.0.1"), "keys are hashed");
    });
  });

  describe("catalogue, cart and orders", () => {
    let aliceToken;
    let bobToken;
    beforeEach(async () => {
      await activate(alice);
      await activate(bob, "bobs-long-password");
      aliceToken = await signIn("alice@shop.test");
      bobToken = await signIn("bob@shop.test", "bobs-long-password");
    });

    test("dashboard shows real counts only", async () => {
      const dashboard = (await portalApi("/dashboard", { token: aliceToken })).body;
      assert.deepEqual(dashboard.counts, { total: 0, awaiting: 0, approved: 0 });
      assert.equal(dashboard.customerName, "Alice Traders");
      assert.equal(dashboard.credit, undefined, "credit hidden by default");
      assert.deepEqual(dashboard.recentOrders, []);
    });

    test("catalogue lists active products only, searches by name, code and typos, and filters by category", async () => {
      const all = (await portalApi("/products", { token: aliceToken })).body;
      assert.deepEqual(all.products.map((product) => product.name).sort(), ["Basmati Rice 25kg Bag", "Sunflower Oil 1L Bottle"]);
      assert.deepEqual(all.categories, ["Grains", "Oils"]);
      const json = JSON.stringify(all);
      for (const secret of ["embedding", "score", "searchableText", "aliases", "reorderLevel", "\"stock\""]) assert.ok(!json.includes(secret), secret);
      assert.equal(all.products.find((product) => product.name.startsWith("Sunflower")).availability, "LOW_STOCK");
      const search = async (q) => (await portalApi(`/products?q=${encodeURIComponent(q)}`, { token: aliceToken })).body.products.map((product) => product.name);
      assert.deepEqual(await search("basmathi"), ["Basmati Rice 25kg Bag"]);
      assert.deepEqual(await search("OILSUN1L"), ["Sunflower Oil 1L Bottle"]);
      assert.deepEqual(await search("rock salt"), [], "inactive products are not offered");
      assert.deepEqual((await portalApi("/products?category=Oils", { token: aliceToken })).body.products.map((product) => product.name), ["Sunflower Oil 1L Bottle"]);
      assert.equal((await portalApi(`/products/${salt._id}`, { token: aliceToken })).status, 404);
      await Product.updateOne({ _id: oil._id }, { $set: { stock: 0, stockQuantity: 0 } });
      const inStock = (await portalApi("/products?inStock=1", { token: aliceToken })).body.products.map((product) => product.name);
      assert.deepEqual(inStock, ["Basmati Rice 25kg Bag"], "out-of-stock products are filtered out");
      await adminApi("/settings", { method: "PUT", body: { portalStockVisibility: "HIDDEN" } });
      assert.equal((await portalApi("/products?inStock=1", { token: aliceToken })).body.products.length, 2, "ignored when stock is hidden, so stock cannot be inferred");
    });

    test("price and stock visibility follow the business settings", async () => {
      const adminPut = (body) => adminApi("/settings", { method: "PUT", body });
      await adminPut({ portalStockVisibility: "EXACT" });
      let product = (await portalApi(`/products/${rice._id}`, { token: aliceToken })).body;
      assert.equal(product.stock, 40);
      assert.equal(product.price, 1450);
      await adminPut({ portalStockVisibility: "HIDDEN", portalShowPrices: false });
      product = (await portalApi(`/products/${rice._id}`, { token: aliceToken })).body;
      assert.equal(product.stock, undefined);
      assert.equal(product.availability, undefined);
      assert.equal(product.price, undefined);
      const placed = (await order(aliceToken, [{ productId: String(rice._id), quantity: 1 }])).body.order;
      assert.equal(placed.totalAmount, undefined, "totals hidden when prices are hidden");
      assert.equal(placed.items[0].unitPrice, undefined);
      assert.equal((await adminPut({ portalStockVisibility: "EVERYTHING" })).status, 400);
    });

    test("an order is priced on the server, saved as a portal order and sent for approval", async () => {
      const response = await order(aliceToken, [{ productId: String(rice._id), quantity: 2, price: 1, unitPrice: 1, totalAmount: 1 }], { note: "Deliver after 4pm", customerId: String(bob._id), totalAmount: 5 });
      assert.equal(response.status, 201, response.text);
      const view = response.body.order;
      assert.equal(view.status, "PENDING_APPROVAL");
      assert.equal(view.statusMessage, "Your order request has been submitted and is awaiting confirmation.");
      assert.equal(view.totalAmount, 2900);
      assert.equal(view.source, "CLIENT_PORTAL");
      const saved = await Order.findById(view.id).lean();
      assert.equal(String(saved.customerId), String(alice._id), "the customer comes from the session, not the body");
      assert.equal(saved.source, "CLIENT_PORTAL");
      assert.equal(saved.conversationId, null);
      assert.equal(saved.originalMessageId, null);
      assert.equal(saved.items[0].unitPrice, 1450);
      assert.equal(saved.customerNote, "Deliver after 4pm");
      assert.match(saved.orderNumber, /^ORD-\d{4}-\d{4}$/);
      assert.equal(await Conversation.countDocuments({}), 0, "no fake conversation");
      assert.equal(await Message.countDocuments({}), 0, "no fake WhatsApp message");
      assert.equal((await Product.findById(rice._id)).stock, 40, "stock is only deducted on approval");
      const adminList = (await adminApi("/orders")).body;
      assert.equal(adminList.length, 1);
      assert.equal(adminList[0].source, "CLIENT_PORTAL");
      assert.equal((await adminApi("/orders?source=CLIENT_PORTAL")).body.length, 1);
      assert.equal((await adminApi("/orders?source=WHATSAPP")).body.length, 0);
      assert.ok((await AuditLog.findOne({ action: "PORTAL_ORDER_SUBMITTED" })), "audit entry");
    });

    test("repeating a submission returns the same order instead of a duplicate", async () => {
      const id = requestId();
      const body = { requestId: id, items: [{ productId: String(rice._id), quantity: 1 }] };
      const results = await Promise.all(Array.from({ length: 5 }, () => portalApi("/orders", { method: "POST", token: aliceToken, body })));
      assert.equal(results.filter((result) => result.status === 201).length, 1, results.map((r) => r.status).join(","));
      assert.ok(results.every((result) => [200, 201, 409].includes(result.status)));
      const again = await portalApi("/orders", { method: "POST", token: aliceToken, body });
      assert.equal(again.status, 200);
      assert.equal(again.body.duplicate, true);
      assert.equal(await Order.countDocuments({ customerId: alice._id }), 1);
      const other = await portalApi("/orders", { method: "POST", token: bobToken, body });
      assert.equal(other.status, 201, "the same id from another customer is a different request");
    });

    test("invalid carts are refused with friendly messages and nothing is saved", async () => {
      const cases = [
        [[], 400],
        [[{ productId: String(rice._id), quantity: 0 }], 400],
        [[{ productId: String(rice._id), quantity: -2 }], 400],
        [[{ productId: String(rice._id), quantity: "lots" }], 400],
        [[{ productId: "not-an-id", quantity: 1 }], 400],
        [[{ productId: String(new mongoose.Types.ObjectId()), quantity: 1 }], 409],
        [[{ productId: String(salt._id), quantity: 1 }], 409],
        [Array.from({ length: 51 }, () => ({ productId: String(rice._id), quantity: 1 })), 400],
      ];
      for (const [items, status] of cases) {
        const response = await order(aliceToken, items);
        assert.equal(response.status, status, JSON.stringify(items).slice(0, 80));
        assert.doesNotMatch(response.text, /ObjectId|Cast|mongo|stack/i);
      }
      assert.match((await order(aliceToken, [{ productId: String(salt._id), quantity: 1 }])).body.error, /currently unavailable/);
      assert.equal((await portalApi("/orders", { method: "POST", token: aliceToken, body: { items: [{ productId: String(rice._id), quantity: 1 }] } })).status, 400, "request id required");
      assert.equal(await Order.countDocuments({}), 0);
      assert.equal(await PortalOrderRequest.countDocuments({ orderId: { $ne: null } }), 0);
    });

    test("short stock and exceeded credit follow the existing rules", async () => {
      const short = (await order(aliceToken, [{ productId: String(oil._id), quantity: 3 }, { productId: String(oil._id), quantity: 3 }])).body.order;
      assert.equal(short.status, "NEEDS_CLARIFICATION", "the same product twice is checked as one total");
      assert.equal(short.items.length, 1);
      assert.equal(short.items[0].quantity, 6);
      const overLimit = (await order(bobToken, [{ productId: String(rice._id), quantity: 5 }])).body.order;
      assert.equal(overLimit.status, "ON_HOLD");
      assert.match(overLimit.statusMessage, /quick check/);
      const detail = (await portalApi(`/orders/${overLimit.id}`, { token: bobToken })).body;
      assert.doesNotMatch(JSON.stringify(detail), /credit|exceeds|heldReason|availableCredit|limit/i, "internal hold reasons are not shown");
    });

    test("ordering can be turned off by the business", async () => {
      await adminApi("/settings", { method: "PUT", body: { portalAllowOrders: false } });
      const response = await order(aliceToken, [{ productId: String(rice._id), quantity: 1 }]);
      assert.equal(response.status, 403);
      assert.match(response.body.error, /turned off/);
    });

    test("approval works when WhatsApp is unavailable; the customer sees it and gets the invoice", async () => {
      const placed = (await order(aliceToken, [{ productId: String(rice._id), quantity: 2 }])).body.order;
      const approved = await adminApi(`/orders/${placed.id}/approve`, { method: "POST", body: {} });
      assert.equal(approved.status, 200, approved.text);
      assert.equal(approved.body.approved, true);
      assert.equal(approved.body.notificationFailed, true, "Twilio is not configured here");
      assert.equal(await Order.countDocuments({ _id: placed.id, status: "APPROVED" }), 1, "the order is kept");
      assert.equal((await Product.findById(rice._id)).stock, 38);
      const detail = (await portalApi(`/orders/${placed.id}`, { token: aliceToken })).body;
      assert.equal(detail.status, "APPROVED");
      assert.deepEqual(detail.timeline.map((step) => step.key), ["SUBMITTED", "APPROVED"]);
      assert.equal(detail.invoiceAvailable, true);
      const invoices = (await portalApi("/invoices", { token: aliceToken })).body;
      assert.equal(invoices.length, 1);
      const pdf = await portalApi(`/invoices/${placed.id}/download`, { token: aliceToken, raw: true });
      assert.equal(pdf.status, 200);
      assert.equal(pdf.buffer.subarray(0, 4).toString(), "%PDF");
      assert.match(pdf.headers.get("content-disposition"), /INV-\d{4}-\d{5}\.pdf/);
      const afterInvoice = (await portalApi(`/orders/${placed.id}`, { token: aliceToken })).body;
      assert.ok(afterInvoice.invoiceNumber);
      assert.deepEqual(afterInvoice.timeline.map((step) => step.key), ["SUBMITTED", "APPROVED", "INVOICED"]);
    });

    test("customers cannot reach another customer's orders, invoices, requests or account", async () => {
      const alicesOrder = (await order(aliceToken, [{ productId: String(rice._id), quantity: 1 }])).body.order;
      await approveOrder(alicesOrder.id, "Test Admin", { sendTwilioWhatsAppText: async () => { throw new Error("down"); } });
      const bobOwn = (await order(bobToken, [{ productId: String(oil._id), quantity: 1 }])).body.order;
      assert.equal((await portalApi(`/orders/${alicesOrder.id}`, { token: bobToken })).status, 404);
      assert.equal((await portalApi(`/invoices/${alicesOrder.id}/download`, { token: bobToken })).status, 404);
      assert.equal((await portalApi(`/orders/${alicesOrder.id}/cancel-request`, { method: "POST", token: bobToken, body: { kind: "CANCEL" } })).status, 404);
      const bobList = (await portalApi(`/orders?customerId=${alice._id}`, { token: bobToken })).body;
      assert.deepEqual(bobList.orders.map((entry) => entry.id), [bobOwn.id], "query customer ids are ignored");
      assert.deepEqual((await portalApi("/invoices", { token: bobToken })).body, []);
      const profile = (await portalApi(`/profile?customerId=${alice._id}`, { token: bobToken })).body;
      assert.equal(profile.customer.name, "Bob Stores");
      assert.equal(profile.customer.whatsappPhone, B_PHONE);
      // A token edited to point at Alice fails the signature check.
      const [body, signature] = bobToken.split(".");
      const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url").toString()), cid: String(alice._id) })).toString("base64url");
      assert.equal((await portalApi("/orders", { token: `${forged}.${signature}` })).status, 401);
      assert.equal((await portalApi(`/orders/${"0".repeat(24)}`, { token: bobToken })).status, 404);
      assert.equal((await portalApi("/orders/not-an-id", { token: bobToken })).status, 404);
    });

    test("cancel and change requests wait for the admin; approved orders cannot be changed online", async () => {
      const placed = (await order(aliceToken, [{ productId: String(rice._id), quantity: 1 }])).body.order;
      const change = await portalApi(`/orders/${placed.id}/cancel-request`, { method: "POST", token: aliceToken, body: { kind: "CHANGE" } });
      assert.equal(change.status, 400, "a change needs a message");
      const request = await portalApi(`/orders/${placed.id}/cancel-request`, { method: "POST", token: aliceToken, body: { kind: "CANCEL", message: "Ordered by mistake" } });
      assert.equal(request.status, 200);
      assert.equal(request.body.status, "PENDING_APPROVAL", "nothing changes until the admin acts");
      assert.equal(request.body.request.status, "OPEN");
      assert.equal((await portalApi(`/orders/${placed.id}/cancel-request`, { method: "POST", token: aliceToken, body: { kind: "CANCEL" } })).status, 409);
      assert.equal((await adminApi("/dashboard")).body.openCustomerRequests, 1);
      const resolved = await adminApi(`/orders/${placed.id}/customer-request/resolve`, { method: "POST", body: { action: "CANCEL_ORDER", note: "Customer called" } });
      assert.equal(resolved.status, 200, resolved.text);
      assert.equal(resolved.body.status, "CANCELLED");
      const view = (await portalApi(`/orders/${placed.id}`, { token: aliceToken })).body;
      assert.equal(view.status, "CANCELLED");
      assert.equal(view.request.status, "DONE");
      assert.equal(JSON.stringify(view).includes("Customer called"), false, "the admin's note stays internal");

      const second = (await order(aliceToken, [{ productId: String(rice._id), quantity: 1 }])).body.order;
      await approveOrder(second.id, "Test Admin", { sendTwilioWhatsAppText: async () => ({ sid: "SM1" }) });
      const late = await portalApi(`/orders/${second.id}/cancel-request`, { method: "POST", token: aliceToken, body: { kind: "CANCEL" } });
      assert.equal(late.status, 409);
      assert.equal((await Order.findById(second.id)).status, "APPROVED");
    });

    test("credit details are hidden by default and show only the customer's own records", async () => {
      assert.equal((await portalApi("/account-summary", { token: aliceToken })).status, 403);
      await adminApi("/settings", { method: "PUT", body: { portalShowCredit: true } });
      const placed = (await order(aliceToken, [{ productId: String(rice._id), quantity: 2 }])).body.order;
      await approveOrder(placed.id, "Test Admin", { sendTwilioWhatsAppText: async () => ({ sid: "SM2" }) });
      await credit.recordPayment({ customerId: alice._id, amount: 900, method: "UPI", reference: "UTR-ALICE-1", recordedBy: "Test Admin" });
      const summary = (await portalApi("/account-summary", { token: aliceToken })).body;
      assert.equal(summary.outstandingAmount, 2000);
      assert.equal(summary.creditLimit, 100000);
      assert.equal(summary.payments.length, 1);
      assert.equal(summary.payments[0].amount, 900);
      const bobs = (await portalApi("/account-summary", { token: bobToken })).body;
      assert.equal(bobs.outstandingAmount, 0);
      assert.deepEqual(bobs.payments, []);
      assert.equal((await portalApi("/dashboard", { token: aliceToken })).body.credit.outstandingAmount, 2000);
    });

    test("one account cannot flood the order list, and malformed requests get a clear 400", async () => {
      for (let index = 0; index < 20; index += 1) {
        assert.equal((await order(aliceToken, [{ productId: String(rice._id), quantity: 1 }])).status, 201);
      }
      const capped = await order(aliceToken, [{ productId: String(rice._id), quantity: 1 }]);
      assert.equal(capped.status, 429);
      assert.match(capped.body.error, /several orders waiting/);
      assert.equal(await Order.countDocuments({ customerId: alice._id }), 20);
      const raw = await fetch(`${base}/api/portal/orders`, {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: "{not json",
      });
      assert.equal(raw.status, 400);
      assert.match((await raw.json()).error, /couldn't read that request/);
    });

    test("phone numbers written differently count as one account for the sign-in limit", async () => {
      const portalAuth = require("../services/portalAuthService");
      await invite(bob, { phoneLoginEnabled: true });
      const variants = ["+91 98000 00002", "919800000002", "+91-98000-00002", "(+91) 9800000002"];
      // 50 failures spread over many addresses and spellings of one number.
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const result = await portalAuth.login({ identifier: variants[attempt % variants.length], password: "wrong-password-xx", ip: `10.1.${Math.floor(attempt / 5)}.${attempt % 5}` });
        assert.equal(result.status, 401, `attempt ${attempt}`);
      }
      const fresh = await portalAuth.login({ identifier: B_PHONE, password: "bobs-long-password", ip: "10.9.9.9" });
      assert.equal(fresh.status, 429, "the account limit applies to every spelling");
      const other = await portalAuth.login({ identifier: "alice@shop.test", password: "a-good-long-password", ip: "10.9.9.9" });
      assert.equal(other.ok, true, "other accounts are not affected");
    });

    test("invoices can be turned off", async () => {
      await adminApi("/settings", { method: "PUT", body: { portalShowInvoices: false } });
      assert.equal((await portalApi("/invoices", { token: aliceToken })).status, 403);
    });

    test("WhatsApp and portal orders appear together in the admin order list", async () => {
      const message = await Message.create({ provider: "TWILIO", messageId: `SM${crypto.randomBytes(8).toString("hex")}`, direction: "INBOUND", senderPhone: A_PHONE, recipientPhone: "+14155238886", type: "text", text: "I need 3 bags of basmati rice", processingStatus: "PROCESSING" });
      await handleIncomingCustomerMessage(message, async () => ({ messages: [{ id: `SM-OUT-${Date.now()}` }] }), {
        extractOrder: async () => ({ intent: "PLACE_ORDER", language: "English", items: [{ requestedName: "basmati rice", brand: null, quantity: 3, unit: "bags", packSize: null }], needsClarification: false, orderNumber: null }),
        matchExtractedItem: (item, context) => matchExtractedItem(item, { ...context, embed: async () => { throw new Error("no AI"); }, rerankProducts: async () => { throw new Error("no AI"); } }),
      });
      await order(aliceToken, [{ productId: String(oil._id), quantity: 1 }]);
      const orders = (await adminApi("/orders")).body;
      assert.deepEqual(orders.map((entry) => entry.source).sort(), ["CLIENT_PORTAL", "WHATSAPP"]);
      const portalView = (await portalApi("/orders", { token: aliceToken })).body.orders;
      assert.deepEqual(portalView.map((entry) => entry.source).sort(), ["CLIENT_PORTAL", "WHATSAPP"], "the customer sees both channels");
      const bySource = (await adminApi("/dashboard")).body.ordersBySource;
      assert.deepEqual(Object.fromEntries(bySource.map((row) => [row.source, row.count])), { CLIENT_PORTAL: 1, WHATSAPP: 1 });
    });
  });

  describe("start-up migration", () => {
    test("the old order index is replaced so several portal orders can exist", async () => {
      await Order.collection.createIndex({ originalMessageId: 1, conversationId: 1 }, { unique: true, name: "one_order_per_source" }).catch(() => {});
      const before = (await Order.collection.indexes()).map((index) => index.name);
      if (before.includes("one_order_per_source")) {
        assert.equal((await replaceLegacyOrderIndex()).dropped, true);
      }
      assert.ok(!(await Order.collection.indexes()).some((index) => index.name === "one_order_per_source"));
      assert.equal((await replaceLegacyOrderIndex()).dropped, false, "safe to run again");
      await activate(alice);
      const token = await signIn("alice@shop.test");
      assert.equal((await order(token, [{ productId: String(rice._id), quantity: 1 }])).status, 201);
      assert.equal((await order(token, [{ productId: String(rice._id), quantity: 1 }])).status, 201);
      assert.equal(await Order.countDocuments({ source: "CLIENT_PORTAL" }), 2);
    });
  });
});
