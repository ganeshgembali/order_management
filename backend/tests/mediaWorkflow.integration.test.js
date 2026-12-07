// End-to-end tests of image, voice-note and PDF ordering through the durable
// media worker and the shared order pipeline, against an isolated test
// MongoDB (same guards as orderWorkflow.integration.test.js).
//
// Twilio downloads, WhatsApp sending and all AI calls are test doubles. The
// webhook persistence, MediaJob queue, storage, retries, confirmation flow,
// catalogue matching, stock, credit and order creation are the real code.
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
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, before, beforeEach, describe, test } = require("node:test");
const mongoose = require("mongoose");

const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), "tradeflow-media-test-"));
process.env.MEDIA_STORAGE_DIR = mediaDir;
process.env.MEDIA_JOB_RETRY_BASE_MS = "10";

const Customer = require("../models/Customer");
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const Order = require("../models/Order");
const Product = require("../models/Product");
const Counter = require("../models/Counter");
const CreditTransaction = require("../models/CreditTransaction");
const MediaJob = require("../models/MediaJob");
const { handleIncomingCustomerMessage } = require("../services/customerRegistrationService");
const { matchExtractedItem } = require("../services/productMatchingService");
const media = require("../services/mediaJobService");
const { processTwilioIncomingMessage, parseTwilioForm } = require("../controllers/twilioWebhookController");
const AuditLog = require("../models/AuditLog");
const { installFerretCompatShim } = require("./helpers/ferretCompat");
const Setting = require("../models/Setting");
const { approveOrder } = require("../services/orderService");
const { recordPayment } = require("../services/creditService");
const { sendPaymentReminder, listReminderCandidates } = require("../services/reminderService");

const models = [Customer, Conversation, Message, Order, Product, Counter, CreditTransaction, MediaJob, AuditLog, Setting];
const ALICE = "+919900000001";
const BOB = "+919900000002";
const NEWBIE = "+919900000077";

// Minimal byte signatures; the AI service is a double, so only the type matters.
const JPEG = (seed) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`jpeg-${seed}`)]);
const OGG = (seed) => Buffer.concat([Buffer.from("OggS"), Buffer.from(`ogg-${seed}`)]);
const PDF = (seed) => Buffer.from(`%PDF-1.7 ${seed}`);

const item = (requestedName, quantity, unit = null, extra = {}) => ({ requestedName, brand: null, quantity, unit, packSize: null, ...extra });
const order = (items, extra = {}) => ({ intent: "PLACE_ORDER", language: "English", items, needsClarification: false, orderNumber: null, ...extra });
const ask = (intent) => ({ intent, language: "English", items: [], needsClarification: false, orderNumber: null });

const OCR_LIST = "Basmati Rice - 20 bags\nSunflower Oil - 5 tins\nToor Dal - 10 bags";
const EXTRACTIONS = new Map([
  [OCR_LIST, order([item("basmati rice", 20, "bags"), item("sunflower oil", 5, "tins"), item("toor dal", 10, "bags")])],
  ["Basmati Rice\nToor Dal - 10 bags", order([item("basmati rice", null), item("toor dal", 10, "bags")], { needsClarification: true })],
  ["Unobtainium powder - 4 bags", order([item("unobtainium powder", 4, "bags")])],
  ["Send me twenty bags of basmati rice and five tins of sunflower oil.", order([item("basmati rice", 20, "bags"), item("sunflower oil", 5, "tins")])],
  ["बीस बोरी बासमती चावल भेजो", order([item("basmati rice", 20, "bags")], { language: "Hindi" })],
  ["ఇరవై బస్తాల బాస్మతి బియ్యం పంపండి", order([item("basmati rice", 20, "bags")], { language: "Telugu" })],
  ["send some basmati rice", order([item("basmati rice", null)], { needsClarification: true })],
  ["--- Page 1 ---\n| Code | Description | Qty | Unit |\n| RICE-BAS-25 | Basmati Rice 25kg | 20 | bag |\n\n--- Page 2 ---\n| TOOR-10 | Toor Dal | 10 | bag |",
    order([item("RICE-BAS-25 Basmati Rice 25kg", 20, "bag"), item("toor dal", 10, "bag")])],
  ["Sunflower Oil - 2 tins", order([item("sunflower oil", 2, "tins")])],
  ["I need 20 bags of basmati rice", order([item("basmati rice", 20, "bags")])],
  ["What is my order status?", ask("CHECK_ORDER_STATUS")],
  ["I need 200 bags of basmati rice", order([item("basmati rice", 200, "bags")])],
]);

describe("isolated multimodal order workflow", { skip: !enabled }, () => {
  let sent;
  let aiCalls;
  let extractionSources;
  let edits;
  let files;
  let mediaResults;
  let seq = 0;

  const sendTwilio = async (to, body) => {
    seq += 1;
    sent.push({ to, body });
    return { sid: `SM-MEDIA-${seq}` };
  };
  const sendText = async (to, body) => ({ messages: [{ id: (await sendTwilio(to, body)).sid }] });

  const pipelineDeps = {
    extractOrder: async (text, _context, options = {}) => {
      extractionSources.push(options.source || "text");
      const extraction = EXTRACTIONS.get(text);
      if (!extraction) throw new Error(`No test extraction for: ${text}`);
      return structuredClone(extraction);
    },
    matchExtractedItem: (candidate, context) =>
      matchExtractedItem(candidate, {
        ...context,
        embed: async () => { throw new Error("embedding unavailable in tests"); },
        rerankProducts: async () => { throw new Error("reranking unavailable in tests"); },
      }),
    generateGroundedResponse: async () => { throw new Error("use verified fallback"); },
    editOrder: async (items, correction) => {
      edits.push(correction);
      const current = items.map((line, index) => ({ sourceIndex: index, requestedName: line.requestedName, quantity: line.quantity, unit: line.unit }));
      if (/rice quantity to 25/i.test(correction)) current[0].quantity = 25;
      else if (/remove sunflower oil/i.test(correction)) return { understood: true, items: current.filter((line) => !/sunflower/i.test(line.requestedName)) };
      else if (/replace basmati rice with sona masoori/i.test(correction)) current[0] = { sourceIndex: null, requestedName: "sona masoori", quantity: current[0].quantity, unit: "bag" };
      else if (/add 10 bags of toor dal/i.test(correction)) current.push({ sourceIndex: null, requestedName: "toor dal", quantity: 10, unit: "bags" });
      else if (/remove everything/i.test(correction)) return { understood: true, items: [] };
      else return { understood: false, items: current };
      return { understood: true, items: current };
    },
  };

  const workerDeps = () => ({
    sendTwilio,
    downloadMedia: async (url) => {
      const buffer = files.get(url);
      if (buffer instanceof Error) throw buffer;
      if (!buffer) throw new Error("unknown test media url");
      return { buffer, contentType: "application/octet-stream", fileSize: buffer.length };
    },
    extractMediaText: async (kind, buffer) => {
      aiCalls.push(kind);
      const key = buffer.toString("latin1");
      const result = mediaResults.get(key);
      if (result instanceof Error) throw result;
      if (!result) throw new Error(`No test media result for ${key}`);
      return structuredClone(result);
    },
    handleIncoming: (message, send) => handleIncomingCustomerMessage(message, send, pipelineDeps),
  });

  let sidCounter = 0;
  // Goes through the real Twilio webhook persistence and queueing.
  async function receive(phone, { type = "image/jpeg", buffer, caption = "", messageSid } = {}) {
    sidCounter += 1;
    const url = `https://api.twilio.com/2010-04-01/Accounts/AC1/Messages/SM${sidCounter}/Media/ME${sidCounter}`;
    files.set(url, buffer);
    const parsed = parseTwilioForm({
      MessageSid: messageSid || `SM${crypto.randomBytes(12).toString("hex")}`,
      From: `whatsapp:${phone}`,
      To: "whatsapp:+14155238886",
      Body: caption,
      NumMedia: "1",
      MediaUrl0: url,
      MediaContentType0: type,
    });
    return { parsed, result: await processTwilioIncomingMessage(parsed, { sendMessage: sendTwilio }) };
  }

  async function drain(deps = workerDeps()) {
    let job;
    const ran = [];
    while ((job = await media.runOnce(deps))) ran.push(job);
    return ran;
  }

  async function say(phone, text) {
    const message = await Message.create({
      provider: "TWILIO", messageId: `SM${crypto.randomBytes(12).toString("hex")}`, direction: "INBOUND",
      senderPhone: phone, recipientPhone: "+14155238886", type: "text", text, processingStatus: "PROCESSING",
    });
    const before = sent.length;
    await handleIncomingCustomerMessage(message, sendText, pipelineDeps);
    return sent.slice(before);
  }

  const customerOf = (phone) => Customer.findOne({ whatsappPhone: phone });
  const ordersOf = async (phone) => Order.find({ customerId: (await customerOf(phone))._id }).sort({ createdAt: 1 });
  const lastTo = (phone) => [...sent].reverse().find((entry) => entry.to === phone);

  before(async () => {
    if (process.env.TEST_MONGO_FERRETDB_COMPAT === "1") installFerretCompatShim();
    await mongoose.connect(mongoConfig.parsed.toString(), { serverSelectionTimeoutMS: 15000 });
    assertOwnedTestDatabase(mongoose.connection.name, mongoConfig.databaseName);
    for (const model of models) {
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
    fs.rmSync(mediaDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    assertOwnedTestDatabase(mongoose.connection.name, mongoConfig.databaseName);
    await Promise.all(models.map((model) => model.deleteMany({})));
    sent = [];
    aiCalls = [];
    extractionSources = [];
    edits = [];
    files = new Map();
    mediaResults = new Map();
    const rows = [
      ["RICE-BAS-25", "Basmati Rice 25kg Bag", ["basmati rice"], "bag", 1450, 40],
      ["RICE-SM-25", "Sona Masoori Rice 25kg Bag", ["sona masoori"], "bag", 1250, 55],
      ["OIL-SUN-15", "Sunflower Oil 15L Tin", ["sunflower oil"], "tin", 2100, 30],
      ["TOOR-10", "Toor Dal 10kg Bag", ["toor dal"], "bag", 1300, 25],
    ];
    for (const [productCode, name, aliases, unit, price, stock] of rows) {
      await Product.create({ productCode, name, aliases, unit, price, unitPrice: price, stock, stockQuantity: stock, isActive: true, reorderLevel: 2 });
    }
    for (const [phone, name] of [[ALICE, "Alice Traders"], [BOB, "Bob Stores"]]) {
      await Customer.create({ whatsappPhone: phone, name, registrationStatus: "COMPLETED", currentStep: "NORMAL", creditEnabled: true, creditLimit: 500000 });
    }
  });

  const ok = (text, extra = {}) => ({ ok: true, text, method: "ocr", language: null, pages: [], quality: {}, warnings: [], usage: [{ request_id: "req-test" }], ...extra });

  describe("image orders", () => {
    test("printed order list: webhook queues, worker reads it, customer confirms, then one pending order", async () => {
      mediaResults.set(JPEG("list").toString("latin1"), ok(OCR_LIST));
      const { result } = await receive(ALICE, { buffer: JPEG("list") });
      assert.equal(result.queued, true);
      assert.equal(sent.length, 0, "the webhook itself sends nothing");
      assert.equal((await MediaJob.findOne({})).status, "QUEUED");

      await drain();

      const job = await MediaJob.findOne({});
      assert.equal(job.status, "COMPLETED");
      assert.equal(job.attachments[0].status, "COMPLETED");
      assert.ok(fs.existsSync(path.join(mediaDir, job.attachments[0].storageName)));
      assert.match(sent[0].body, /received your photo/i);
      const summary = sent[1].body;
      assert.match(summary, /From your photo, I understood your order as:/);
      assert.match(summary, /1\. Basmati Rice 25kg Bag: 20 bag x INR 1450\.00 = INR 29000\.00/);
      assert.match(summary, /2\. Sunflower Oil 15L Tin: 5 tin/);
      assert.match(summary, /3\. Toor Dal 10kg Bag: 10 bag/);
      assert.match(summary, /Total: INR 52500\.00/);
      assert.match(summary, /Reply CONFIRM/);
      assert.deepEqual(extractionSources, ["image_ocr"]);
      assert.equal(await Order.countDocuments({}), 0, "no order before confirmation");
      const message = await Message.findById(job.messageId);
      assert.equal(message.extractionSource, "image_ocr");
      assert.equal(message.extractedText, OCR_LIST);

      const confirmed = await say(ALICE, "CONFIRM");
      assert.match(confirmed[0].body, /Order request ORD-\d{4}-0001 received/);
      const [created] = await ordersOf(ALICE);
      assert.equal(created.status, "PENDING_APPROVAL");
      assert.equal(created.items.length, 3);
      assert.equal(created.totalAmount, 52500);
      assert.equal(String(created.originalMessageId), String(job.messageId));
      assert.equal((await Conversation.findOne({})).confirmationRequired, false);
    });

    test("corrections: change quantity, replace, remove and add before confirming", async () => {
      mediaResults.set(JPEG("list").toString("latin1"), ok(OCR_LIST));
      await receive(ALICE, { buffer: JPEG("list") });
      await drain();

      const changed = await say(ALICE, "Change rice quantity to 25 bags");
      assert.match(changed[0].body, /Basmati Rice 25kg Bag: 25 bag/);
      const replaced = await say(ALICE, "Replace basmati rice with sona masoori rice");
      assert.match(replaced[0].body, /1\. Sona Masoori Rice 25kg Bag: 25 bag/);
      const removed = await say(ALICE, "Remove sunflower oil");
      assert.doesNotMatch(removed[0].body, /Sunflower/);
      const added = await say(ALICE, "Add 10 bags of Toor Dal");
      assert.match(added[0].body, /Toor Dal 10kg Bag: 10 bag/);
      const confusing = await say(ALICE, "tell me a joke");
      assert.match(confusing[0].body, /did not understand that as a change/);
      assert.equal(await Order.countDocuments({}), 0);

      await say(ALICE, "confirm");
      const [created] = await ordersOf(ALICE);
      const lines = Object.fromEntries(created.items.map((line) => [line.productName, line.quantity]));
      // "Add toor dal" while toor dal is already on the list updates that line.
      assert.deepEqual(lines, { "Sona Masoori Rice 25kg Bag": 25, "Toor Dal 10kg Bag": 10 });
    });

    test("EDIT asks what to change and removing everything clears the draft", async () => {
      mediaResults.set(JPEG("list").toString("latin1"), ok(OCR_LIST));
      await receive(ALICE, { buffer: JPEG("list") });
      await drain();
      const edit = await say(ALICE, "EDIT");
      assert.match(edit[0].body, /What should I change\?/);
      const cleared = await say(ALICE, "remove everything");
      assert.match(cleared[0].body, /removed all the items/);
      assert.equal((await Conversation.findOne({})).draftItems.length, 0);
      assert.equal(await Order.countDocuments({}), 0);
    });

    test("missing quantity is asked for before the summary; no order until CONFIRM", async () => {
      mediaResults.set(JPEG("partial").toString("latin1"), ok("Basmati Rice\nToor Dal - 10 bags"));
      await receive(ALICE, { buffer: JPEG("partial") });
      await drain();
      assert.match(lastTo(ALICE).body, /How many bag/i);
      const summary = await say(ALICE, "20");
      assert.match(summary[0].body, /understood your order as/);
      assert.equal(await Order.countDocuments({}), 0);
      await say(ALICE, "yes");
      assert.equal((await ordersOf(ALICE))[0].items.length, 2);
    });

    test("unknown product asks for a better name and creates nothing", async () => {
      mediaResults.set(JPEG("unknown").toString("latin1"), ok("Unobtainium powder - 4 bags"));
      await receive(ALICE, { buffer: JPEG("unknown") });
      await drain();
      assert.match(lastTo(ALICE).body, /could not find a catalogue product for "unobtainium powder"/);
      assert.equal(await Order.countDocuments({}), 0);
    });

    test("blurry or empty image: customer told once, no LLM extraction, admin-visible review state", async () => {
      mediaResults.set(JPEG("blurry").toString("latin1"), ok("", { quality: { blurry: true }, warnings: ["image_blurry"] }));
      await receive(ALICE, { buffer: JPEG("blurry") });
      await drain();
      const job = await MediaJob.findOne({});
      assert.equal(job.status, "NEEDS_REVIEW");
      assert.equal(job.lastErrorCode, "UNREADABLE_IMAGE");
      assert.match(lastTo(ALICE).body, /couldn't read the photo clearly/);
      assert.deepEqual(extractionSources, []);
      assert.equal(sent.filter((entry) => /couldn't read/.test(entry.body)).length, 1);
      const message = await Message.findById(job.messageId);
      assert.equal(String(message.customerId), String((await customerOf(ALICE))._id));
    });

    test("a file that is not really an image is rejected without calling the AI service", async () => {
      await receive(ALICE, { type: "image/jpeg", buffer: PDF("pretend") });
      await drain();
      assert.deepEqual(aiCalls, []);
      assert.equal((await MediaJob.findOne({})).attachments[0].errorCode, "UNSUPPORTED_TYPE");
      assert.match(lastTo(ALICE).body, /can't read this type of file/);
    });

    test("an image caption and the photo text are read together", async () => {
      mediaResults.set(JPEG("oil").toString("latin1"), ok("Sunflower Oil - 2 tins"));
      EXTRACTIONS.set("I need 20 bags of basmati rice\nSunflower Oil - 2 tins", order([item("basmati rice", 20, "bags"), item("sunflower oil", 2, "tins")]));
      await receive(ALICE, { buffer: JPEG("oil"), caption: "I need 20 bags of basmati rice" });
      await drain();
      assert.match(lastTo(ALICE).body, /Basmati Rice 25kg Bag: 20 bag[\s\S]*Sunflower Oil 15L Tin: 2 tin/);
    });
  });

  describe("voice orders", () => {
    test("English voice note: transcript, language and confirmation are stored", async () => {
      mediaResults.set(OGG("en").toString("latin1"), ok("Send me twenty bags of basmati rice and five tins of sunflower oil.", { method: "stt", language: "en" }));
      await receive(ALICE, { type: "audio/ogg", buffer: OGG("en") });
      await drain();
      const job = await MediaJob.findOne({});
      const message = await Message.findById(job.messageId);
      assert.equal(message.extractionSource, "voice_transcript");
      assert.equal(message.extractionLanguage, "en");
      assert.match(message.extractedText, /twenty bags/);
      assert.ok(job.attachments[0].storageName.endsWith(".ogg"));
      assert.deepEqual(extractionSources, ["voice_transcript"]);
      assert.match(lastTo(ALICE).body, /From your voice note, I understood your order as:[\s\S]*Basmati Rice 25kg Bag: 20 bag[\s\S]*Sunflower Oil 15L Tin: 5 tin/);
      assert.equal(await Order.countDocuments({}), 0);
    });

    test("Hindi and Telugu voice notes reach the same catalogue products", async () => {
      for (const [seed, text, language, phone] of [["hi", "बीस बोरी बासमती चावल भेजो", "hi", ALICE], ["te", "ఇరవై బస్తాల బాస్మతి బియ్యం పంపండి", "te", BOB]]) {
        mediaResults.set(OGG(seed).toString("latin1"), ok(text, { method: "stt", language }));
        await receive(phone, { type: "audio/ogg", buffer: OGG(seed) });
      }
      await drain();
      assert.match(lastTo(ALICE).body, /Basmati Rice 25kg Bag: 20 bag/);
      assert.match(lastTo(BOB).body, /Basmati Rice 25kg Bag: 20 bag/);
      const languages = (await Message.find({ extractionSource: "voice_transcript" })).map((m) => m.extractionLanguage).sort();
      assert.deepEqual(languages, ["hi", "te"]);
    });

    test("unclear quantity in a voice note asks for the quantity", async () => {
      mediaResults.set(OGG("vague").toString("latin1"), ok("send some basmati rice", { method: "stt", language: "en" }));
      await receive(ALICE, { type: "audio/ogg", buffer: OGG("vague") });
      await drain();
      assert.match(lastTo(ALICE).body, /How many/);
      assert.equal(await Order.countDocuments({}), 0);
    });

    test("silence or background noise is not turned into an order", async () => {
      mediaResults.set(OGG("noise").toString("latin1"), ok("", { method: "stt", warnings: ["no_speech"] }));
      await receive(ALICE, { type: "audio/ogg", buffer: OGG("noise") });
      await drain();
      assert.match(lastTo(ALICE).body, /couldn't hear an order/);
      assert.equal((await MediaJob.findOne({})).status, "NEEDS_REVIEW");
    });

    test("a truncated or corrupt voice note gets a clear reply and is not retried", async () => {
      for (const [seed, code, pattern] of [["cut", "INCOMPLETE_AUDIO", /cut off/], ["bad", "CORRUPT_AUDIO", /seems damaged/]]) {
        sent = [];
        await MediaJob.deleteMany({});
        mediaResults.set(OGG(seed).toString("latin1"), { ok: false, kind: "audio", errorCode: code, errorMessage: "x" });
        await receive(ALICE, { type: "audio/ogg", buffer: OGG(seed) });
        await drain();
        const job = await MediaJob.findOne({});
        assert.equal(job.status, "NEEDS_REVIEW", code);
        assert.equal(job.attempts, 1);
        assert.equal(job.attachments[0].errorCode, code);
        assert.match(lastTo(ALICE).body, pattern);
      }
      assert.equal(await Order.countDocuments({}), 0);
    });

    test("a permanent AI service failure fails the job at once with one customer notice", async () => {
      const permanent = Object.assign(new Error("AI service returned HTTP 502 (FFMPEG_UNAVAILABLE)."), {
        code: "FFMPEG_UNAVAILABLE",
        retryable: false,
      });
      mediaResults.set(OGG("noffmpeg").toString("latin1"), permanent);
      await receive(ALICE, { type: "audio/ogg", buffer: OGG("noffmpeg") });
      await drain();
      const job = await MediaJob.findOne({});
      assert.equal(job.status, "FAILED");
      assert.equal(job.attempts, 1);
      assert.equal(job.lastErrorCode, "FFMPEG_UNAVAILABLE");
      assert.equal(sent.filter((entry) => /couldn't process your file/.test(entry.body)).length, 1);
    });

    test("an incomplete download is retried and succeeds on the next attempt", async () => {
      mediaResults.set(OGG("retry").toString("latin1"), ok("Send me twenty bags of basmati rice and five tins of sunflower oil.", { method: "stt", language: "en" }));
      const { result } = await receive(ALICE, { type: "audio/ogg", buffer: OGG("retry") });
      assert.equal(result.queued, true);
      const url = [...files.keys()].pop();
      const full = files.get(url);
      files.set(url, Object.assign(new Error("Twilio media download was incomplete (10 of 900 bytes)."), {
        code: "MEDIA_DOWNLOAD_INCOMPLETE",
        retryable: true,
      }));
      await media.runOnce(workerDeps());
      let job = await MediaJob.findOne({});
      assert.equal(job.status, "QUEUED");
      assert.equal(job.lastErrorCode, "MEDIA_DOWNLOAD_INCOMPLETE");
      files.set(url, full);
      await new Promise((resolve) => setTimeout(resolve, 30));
      await media.runOnce(workerDeps());
      job = await MediaJob.findOne({});
      assert.equal(job.status, "COMPLETED");
      assert.match(lastTo(ALICE).body, /From your voice note/);
    });

    test("unsupported audio format is explained to the customer", async () => {
      const amr = Buffer.from("#!AMR\nxxxx");
      mediaResults.set(amr.toString("latin1"), { ok: false, kind: "audio", errorCode: "UNSUPPORTED_AUDIO", errorMessage: "not supported" });
      await receive(ALICE, { type: "audio/amr", buffer: amr });
      await drain();
      assert.match(lastTo(ALICE).body, /can't play this audio format/);
    });
  });

  describe("PDF orders", () => {
    test("product table across pages becomes a confirmed order with page-aware text", async () => {
      const text = EXTRACTIONS.keys().next().value && [...EXTRACTIONS.keys()].find((key) => key.startsWith("--- Page 1"));
      mediaResults.set(PDF("po").toString("latin1"), ok(text, { method: "text", pages: [{ page: 1, method: "text" }, { page: 2, method: "text" }] }));
      await receive(ALICE, { type: "application/pdf", buffer: PDF("po") });
      await drain();
      assert.deepEqual(extractionSources, ["pdf_text"]);
      assert.match(lastTo(ALICE).body, /From your PDF[\s\S]*Basmati Rice 25kg Bag: 20 bag[\s\S]*Toor Dal 10kg Bag: 10 bag/);
      await say(ALICE, "CONFIRM");
      assert.equal((await ordersOf(ALICE))[0].items.length, 2);
    });

    test("encrypted, malformed and oversized PDFs get a clear reply and no order", async () => {
      const cases = [
        ["enc", "ENCRYPTED_PDF", /password protected/],
        ["bad", "MALFORMED_PDF", /couldn't open this PDF/],
        ["big", "TOO_MANY_PAGES", /at most 10 pages[\s\S]*smaller file/],
      ];
      for (const [seed, code, pattern] of cases) {
        sent = [];
        await MediaJob.deleteMany({});
        mediaResults.set(PDF(seed).toString("latin1"), { ok: false, kind: "pdf", errorCode: code, errorMessage: code === "TOO_MANY_PAGES" ? "PDF orders can have at most 10 pages." : "x" });
        await receive(ALICE, { type: "application/pdf", buffer: PDF(seed) });
        await drain();
        assert.match(lastTo(ALICE).body, pattern, code);
      }
      assert.equal(await Order.countDocuments({}), 0);
    });
  });

  describe("durable processing", () => {
    test("a repeated Twilio webhook for the same MessageSid creates one job and one summary", async () => {
      mediaResults.set(JPEG("list").toString("latin1"), ok(OCR_LIST));
      const first = await receive(ALICE, { buffer: JPEG("list"), messageSid: "SMDUPLICATE0001" });
      const again = await processTwilioIncomingMessage(first.parsed, { sendMessage: sendTwilio });
      assert.equal(again.duplicate, true);
      await drain();
      await drain();
      assert.equal(await MediaJob.countDocuments({}), 1);
      assert.equal(aiCalls.length, 1);
      assert.equal(sent.filter((entry) => /understood your order/.test(entry.body)).length, 1);
    });

    test("the same photo sent again reuses the stored extraction instead of paying twice", async () => {
      mediaResults.set(JPEG("list").toString("latin1"), ok(OCR_LIST));
      await receive(ALICE, { buffer: JPEG("list") });
      await receive(BOB, { buffer: JPEG("list") });
      await drain();
      assert.equal(aiCalls.length, 1);
      const jobs = await MediaJob.find({}).sort({ createdAt: 1 });
      assert.equal(jobs[1].attachments[0].status, "REUSED");
      assert.match(lastTo(BOB).body, /understood your order/);
    });

    test("transient AI failures retry with backoff, then fail once with a single customer notice", async () => {
      mediaResults.set(JPEG("flaky").toString("latin1"), new Error("AI service request timed out."));
      await receive(ALICE, { buffer: JPEG("flaky") });
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        await media.runOnce(workerDeps());
      }
      const job = await MediaJob.findOne({});
      assert.equal(job.status, "FAILED");
      assert.equal(job.attempts, 3);
      assert.equal(sent.filter((entry) => /couldn't process your file/.test(entry.body)).length, 1);
      assert.equal(await media.runOnce(workerDeps()), null, "a failed job is not picked up again");
    });

    test("a retry after a transient failure succeeds without a second acknowledgement", async () => {
      mediaResults.set(JPEG("later").toString("latin1"), new Error("Unable to connect to the AI service."));
      await receive(ALICE, { buffer: JPEG("later") });
      await media.runOnce(workerDeps());
      mediaResults.set(JPEG("later").toString("latin1"), ok(OCR_LIST));
      await new Promise((resolve) => setTimeout(resolve, 30));
      await media.runOnce(workerDeps());
      assert.equal((await MediaJob.findOne({})).status, "COMPLETED");
      assert.equal(sent.filter((entry) => /received your photo/.test(entry.body)).length, 1);
    });

    test("a job interrupted mid-processing is recovered after restart; one interrupted after the pipeline goes to review", async () => {
      mediaResults.set(JPEG("list").toString("latin1"), ok(OCR_LIST));
      await receive(ALICE, { buffer: JPEG("list") });
      // Simulate a crash: job left PROCESSING with an old lock.
      await MediaJob.updateOne({}, { $set: { status: "PROCESSING", lockedAt: new Date(Date.now() - 10 * 60 * 1000) } });
      await drain();
      assert.equal((await MediaJob.findOne({})).status, "COMPLETED");

      await MediaJob.updateOne({}, {
        $set: { status: "PROCESSING", lockedAt: new Date(Date.now() - 10 * 60 * 1000), pipelineCompletedAt: null },
      });
      const before = sent.length;
      await drain();
      const job = await MediaJob.findOne({});
      assert.equal(job.status, "NEEDS_REVIEW");
      assert.equal(job.lastErrorCode, "PIPELINE_INTERRUPTED");
      assert.equal(sent.length, before, "no second summary is sent");
    });

    test("administrator retry requeues a review job", async () => {
      mediaResults.set(JPEG("blurry").toString("latin1"), ok(""));
      await receive(ALICE, { buffer: JPEG("blurry") });
      await drain();
      const job = await MediaJob.findOne({});
      const retried = await media.retryJob(job._id);
      assert.equal(retried.status, "QUEUED");
      await assert.rejects(media.retryJob(job._id), /can be retried/);
    });

    test("retention cleanup deletes old stored media but keeps the job record", async () => {
      mediaResults.set(JPEG("list").toString("latin1"), ok(OCR_LIST));
      await receive(ALICE, { buffer: JPEG("list") });
      await drain();
      const job = await MediaJob.findOne({});
      const file = path.join(mediaDir, job.attachments[0].storageName);
      assert.ok(fs.existsSync(file));
      const result = await media.purgeOldMedia({ now: new Date(Date.now() + 31 * 24 * 60 * 60 * 1000) });
      assert.equal(result.purged, 1);
      assert.equal(fs.existsSync(file), false);
      const purged = await MediaJob.findOne({});
      assert.equal(purged.attachments[0].storageName, null);
      assert.equal(purged.attachments[0].mediaUrl, null);
      assert.ok(purged.attachments[0].extraction.text);
    });
  });

  describe("confirmation and the rest of the workflow", () => {
    test("status and credit questions are answered while a confirmation is open, which stays open", async () => {
      mediaResults.set(JPEG("list").toString("latin1"), ok(OCR_LIST));
      await receive(ALICE, { buffer: JPEG("list") });
      await drain();
      const status = await say(ALICE, "What is my order status?");
      assert.match(status[0].body, /do not have any orders yet/);
      const credit = await say(ALICE, "How much credit is available?");
      assert.match(credit[0].body, /Available credit: INR 500000\.00/);
      assert.equal((await Conversation.findOne({})).pendingClarification.kind, "CONFIRM_ORDER");
      await say(ALICE, "CONFIRM");
      assert.equal(await Order.countDocuments({}), 1);
    });

    test("insufficient credit is shown in the summary and the confirmed order is held", async () => {
      await Customer.updateOne({ whatsappPhone: ALICE }, { $set: { creditLimit: 10000 } });
      mediaResults.set(JPEG("list").toString("latin1"), ok(OCR_LIST));
      await receive(ALICE, { buffer: JPEG("list") });
      await drain();
      assert.match(lastTo(ALICE).body, /more than your available credit \(INR 10000\.00\)/);
      await say(ALICE, "CONFIRM");
      assert.equal((await ordersOf(ALICE))[0].status, "ON_HOLD");
    });

    test("stock is re-checked on confirmation", async () => {
      mediaResults.set(JPEG("list").toString("latin1"), ok(OCR_LIST));
      await receive(ALICE, { buffer: JPEG("list") });
      await drain();
      await Product.updateOne({ productCode: "TOOR-10" }, { $set: { stock: 4, stockQuantity: 4 } });
      const reply = await say(ALICE, "CONFIRM");
      assert.match(reply[0].body, /Only 4 bags? of Toor Dal 10kg Bag/);
      assert.equal(await Order.countDocuments({}), 0);
      // Accepting the smaller quantity changes the order, so it is shown again.
      const revised = await say(ALICE, "yes");
      assert.match(revised[0].body, /Toor Dal 10kg Bag: 4 bag/);
      assert.equal(await Order.countDocuments({}), 0);
      await say(ALICE, "CONFIRM");
      const [created] = await ordersOf(ALICE);
      assert.equal(created.items.find((line) => /Toor/.test(line.productName)).quantity, 4);
    });

    test("a second photo while a confirmation is open adds its items to the same draft", async () => {
      mediaResults.set(JPEG("list").toString("latin1"), ok(OCR_LIST));
      mediaResults.set(JPEG("more").toString("latin1"), ok("Unobtainium powder - 4 bags"));
      EXTRACTIONS.set("Sona extra", order([item("sona masoori", 3, "bags")]));
      mediaResults.set(JPEG("sona").toString("latin1"), ok("Sona extra"));
      await receive(ALICE, { buffer: JPEG("list") });
      await drain();
      await receive(ALICE, { buffer: JPEG("sona") });
      await drain();
      const summary = lastTo(ALICE).body;
      assert.match(summary, /Basmati Rice[\s\S]*Toor Dal[\s\S]*Sona Masoori Rice 25kg Bag: 3 bag/);
    });

    test("a new customer's first photo waits for registration, then shows the summary", async () => {
      mediaResults.set(JPEG("list").toString("latin1"), ok(OCR_LIST));
      await receive(NEWBIE, { buffer: JPEG("list") });
      await drain();
      assert.match(lastTo(NEWBIE).body, /reply with your name/);
      await say(NEWBIE, "Ravi Kumar");
      assert.match(lastTo(NEWBIE).body, /From your photo, I understood your order as:/);
      assert.equal(await Order.countDocuments({}), 0);
    });

    test("typed text orders keep their existing direct behaviour", async () => {
      const reply = await say(BOB, "I need 20 bags of basmati rice");
      assert.match(reply[0].body, /Order request ORD-/);
    });

    test("customers' media and conversations never mix", async () => {
      mediaResults.set(JPEG("a").toString("latin1"), ok(OCR_LIST));
      mediaResults.set(OGG("b").toString("latin1"), ok("Send me twenty bags of basmati rice and five tins of sunflower oil.", { method: "stt", language: "en" }));
      await receive(ALICE, { buffer: JPEG("a") });
      await receive(BOB, { type: "audio/ogg", buffer: OGG("b") });
      await drain();
      await say(ALICE, "CONFIRM");
      assert.equal((await ordersOf(ALICE))[0].items.length, 3);
      assert.equal((await ordersOf(BOB)).length, 0, "Bob has not confirmed");
      assert.equal((await Conversation.findOne({ customerId: (await customerOf(BOB))._id })).pendingClarification.kind, "CONFIRM_ORDER");
      for (const entry of sent) assert.ok([ALICE, BOB].includes(entry.to));
      assert.ok(sent.filter((e) => e.to === BOB).every((e) => !/Toor Dal/.test(e.body)));
    });
  });
  describe("admin API for media, reports, invoices, reminders and audit", () => {
    const TOKEN = "media-test-admin-token";
    async function api(pathname, { method = "GET", body, raw = false, token = TOKEN } = {}) {
      const previous = process.env.ADMIN_API_TOKEN;
      process.env.ADMIN_API_TOKEN = TOKEN;
      const server = require("../server").listen(0);
      try {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin${pathname}`, {
          method,
          headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        const payload = raw ? Buffer.from(await response.arrayBuffer()) : await response.json();
        return { status: response.status, body: payload, headers: response.headers };
      } finally {
        await new Promise((resolve) => server.close(resolve));
        if (previous === undefined) delete process.env.ADMIN_API_TOKEN;
        else process.env.ADMIN_API_TOKEN = previous;
      }
    }
    const notify = { sendTwilioWhatsAppText: async (to, body) => ({ sid: (await sendTwilio(to, body)).sid }) };

    async function confirmedPhotoOrder() {
      mediaResults.set(JPEG("list").toString("latin1"), ok(OCR_LIST));
      await receive(ALICE, { buffer: JPEG("list") });
      await drain();
      await say(ALICE, "CONFIRM");
      return (await ordersOf(ALICE))[0];
    }

    test("media jobs, stored files and inbox data are available to the admin without provider URLs", async () => {
      mediaResults.set(JPEG("list").toString("latin1"), ok(OCR_LIST));
      await receive(ALICE, { buffer: JPEG("list") });
      await drain();
      const jobs = await api("/media-jobs");
      assert.equal(jobs.status, 200);
      assert.equal(jobs.body[0].status, "COMPLETED");
      assert.equal(jobs.body[0].customer.name, "Alice Traders");
      assert.doesNotMatch(JSON.stringify(jobs.body), /api\.twilio\.com|mediaUrl|storageName/);
      assert.equal(jobs.body[0].attachments[0].extraction.text, OCR_LIST);

      const file = await api(`/media-jobs/${jobs.body[0]._id}/attachments/0`, { raw: true });
      assert.equal(file.status, 200);
      assert.equal(file.headers.get("content-type"), "image/jpeg");
      assert.deepEqual(file.body, JPEG("list"));
      assert.equal((await api(`/media-jobs/${jobs.body[0]._id}/attachments/0`, { raw: true, token: null })).status, 401);

      const alice = await customerOf(ALICE);
      const messages = (await api(`/customers/${alice._id}/messages`)).body;
      const inbound = messages.find((m) => m.direction === "INBOUND");
      assert.equal(inbound.extractionSource, "image_ocr");
      assert.equal(inbound.mediaJob.status, "COMPLETED");
      const conversations = (await api("/conversations")).body;
      assert.equal(conversations[0].awaitingConfirmation, true);
      assert.equal(conversations[0].draftItems.length, 3);

      const dashboard = (await api("/dashboard")).body;
      assert.equal(dashboard.mediaInProgress, 0);
      assert.equal(dashboard.salesSeries.length, 14);
      assert.ok(dashboard.statusCounts.some((row) => row.status === "PENDING_APPROVAL"));
    });

    test("reports cover sales by period, products, customers, debt, payments and low stock", async () => {
      const created = await confirmedPhotoOrder();
      await approveOrder(created._id, "Report Admin", notify);
      await recordPayment({ customerId: created.customerId, amount: 2500, method: "CASH", recordedBy: "Report Admin" });
      const today = new Date().toISOString().slice(0, 10);

      const daily = (await api("/reports/sales?granularity=day")).body;
      assert.equal(daily.rows.find((row) => row.period === today).amount, 52500);
      assert.equal((await api("/reports/sales?granularity=week")).body.totals.amount, 52500);
      assert.equal((await api("/reports/sales?granularity=month")).body.rows[0].orders, 1);
      const products = (await api("/reports/product-sales")).body.rows;
      assert.equal(products[0].product, "Basmati Rice 25kg Bag");
      assert.equal((await api("/reports/customer-sales")).body.rows[0].creditSales, 52500);
      const debt = (await api("/reports/outstanding")).body;
      assert.equal(debt.totals.outstanding, 50000);
      assert.equal((await api("/reports/payments")).body.totals.collected, 2500);
      assert.ok((await api("/reports/low-stock")).body.rows.every((row) => row.stock <= row.reorderLevel));
      assert.equal((await api("/reports/sales?from=2026-12-10&to=2026-01-01")).status, 400);
      assert.equal((await api("/reports/unknown")).status, 404);
    });

    test("invoices are issued only for approved orders and keep one invoice number", async () => {
      const created = await confirmedPhotoOrder();
      assert.equal((await api(`/orders/${created._id}/invoice.pdf`)).status, 409);
      await api("/settings", { method: "PUT", body: { businessName: "Sri Lakshmi Wholesale", gstin: "36ABCDE1234F1Z5", invoicePrefix: "SLW" } });
      await approveOrder(created._id, "Invoice Admin", notify);

      const first = await api(`/orders/${created._id}/invoice.pdf`, { raw: true });
      assert.equal(first.status, 200);
      assert.equal(first.body.subarray(0, 5).toString(), "%PDF-");
      const number = (await Order.findById(created._id)).invoiceNumber;
      assert.match(number, /^SLW-\d{4}-00001$/);
      assert.match(first.headers.get("content-disposition"), new RegExp(number));
      await api(`/orders/${created._id}/invoice.pdf`, { raw: true });
      assert.equal((await Order.findById(created._id)).invoiceNumber, number);
    });

    test("admin actions are written to the audit log", async () => {
      const created = await confirmedPhotoOrder();
      await api(`/orders/${created._id}/approve`, { method: "POST", body: { approvedBy: "Audit Admin" } });
      const alice = await customerOf(ALICE);
      await api(`/customers/${alice._id}/payments`, { method: "POST", body: { amount: 1000, method: "UPI", reference: "UTR-AUD-1" } });
      await api(`/customers/${alice._id}/credit`, { method: "PUT", body: { creditLimit: 600000 } });
      await api("/settings", { method: "PUT", body: { businessName: "Audit Traders" } });
      const actions = (await api("/audit")).body.map((entry) => entry.action);
      for (const action of ["ORDER_APPROVED", "PAYMENT_RECORDED", "CREDIT_PROFILE_CHANGED", "SETTINGS_CHANGED"]) {
        assert.ok(actions.includes(action), action);
      }
      const limit = (await api(`/audit?action=CREDIT_PROFILE_CHANGED`)).body[0];
      assert.deepEqual(limit.details.creditLimit, { from: 500000, to: 600000 });
    });

    test("payment reminders respect the 24-hour window, need a template outside it, and are not repeated", async () => {
      const created = await confirmedPhotoOrder();
      await approveOrder(created._id, "Reminder Admin", notify);
      const alice = await customerOf(ALICE);
      const candidates = await listReminderCandidates();
      assert.equal(candidates[0].whatsappPhone, ALICE);
      assert.equal(candidates[0].withinServiceWindow, true);

      const texts = [];
      const result = await sendPaymentReminder(alice._id, { deps: { sendText: async (to, body) => { texts.push({ to, body }); return { sid: "SM-REM-1" }; } } });
      assert.equal(result.channel, "SESSION_MESSAGE");
      assert.equal(texts[0].to, ALICE);
      assert.match(texts[0].body, /outstanding balance is INR 52500\.00/);
      await assert.rejects(sendPaymentReminder(alice._id, { deps: { sendText: async () => ({ sid: "x" }) } }), /already sent/);

      const later = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
      await assert.rejects(sendPaymentReminder(alice._id, { now: later }), /approved template/);
      process.env.TWILIO_REMINDER_CONTENT_SID = "HX" + "a".repeat(32);
      try {
        const templated = await sendPaymentReminder(alice._id, {
          now: later,
          deps: { sendTemplate: async (to, sid, vars) => { texts.push({ to, sid, vars }); return { sid: "SM-REM-2" }; } },
        });
        assert.equal(templated.channel, "TEMPLATE");
        assert.equal(texts[1].vars[2], "INR 52500.00");
      } finally {
        delete process.env.TWILIO_REMINDER_CONTENT_SID;
      }
      assert.equal(await AuditLog.countDocuments({ action: "PAYMENT_REMINDER_SENT" }), 2);
    });

    test("system status reports configuration without secrets", async () => {
      process.env.TWILIO_AUTH_TOKEN = "super-secret-twilio-token";
      try {
        const status = await api("/system/status");
        assert.equal(status.status, 200);
        assert.equal(status.body.auth.rolesEnabled, false);
        assert.doesNotMatch(JSON.stringify(status.body), /super-secret-twilio-token/);
      } finally {
        delete process.env.TWILIO_AUTH_TOKEN;
      }
    });
  });
});
