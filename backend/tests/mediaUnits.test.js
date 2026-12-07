const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { sniffType, kindForContentType, customerMessageFor } = require("../services/mediaJobService");
const { bucketKey, parseRange } = require("../services/reportService");
const ai = require("../services/aiServiceClient");

test("media type is taken from the file bytes, not the declared type", () => {
  assert.deepEqual(sniffType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1])), ["image", "jpeg", "image/jpeg"]);
  assert.deepEqual(sniffType(Buffer.from("%PDF-1.7 ...")), ["pdf", "pdf", "application/pdf"]);
  assert.deepEqual(sniffType(Buffer.from("OggS\0\0")), ["audio", "ogg", "audio/ogg"]);
  assert.deepEqual(sniffType(Buffer.from("#!AMR\n")), ["audio", "amr", "audio/amr"]);
  assert.deepEqual(sniffType(Buffer.from("<html>")), [null, null, null]);
  assert.equal(kindForContentType("image/png"), "image");
  assert.equal(kindForContentType("audio/ogg; codecs=opus"), "audio");
  assert.equal(kindForContentType("application/pdf"), "pdf");
  assert.equal(kindForContentType("video/mp4"), "unsupported");
});

test("customer-facing media errors never leak internals", () => {
  assert.match(customerMessageFor("ENCRYPTED_PDF"), /password protected/);
  assert.match(customerMessageFor("TOO_MANY_PAGES", "PDF orders can have at most 10 pages."), /at most 10 pages\. Please send a smaller file/);
  assert.match(customerMessageFor("SOMETHING_ELSE"), /couldn't process your file/);
});

test("media storage only accepts hash-based names inside its folder", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-store-"));
  process.env.MEDIA_STORAGE_DIR = dir;
  delete require.cache[require.resolve("../services/mediaStorage")];
  const storage = require("../services/mediaStorage");
  const saved = await storage.saveMedia(Buffer.from("hello"), "JPG");
  assert.match(saved.name, /^[a-f0-9]{64}\.jpg$/);
  assert.equal((await storage.saveMedia(Buffer.from("hello"), "jpg")).name, saved.name, "same bytes, same file");
  assert.equal((await storage.readMedia(saved.name)).toString(), "hello");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(path.join(dir, saved.name)).mode & 0o777, 0o600);
  }
  for (const bad of ["../etc/passwd", "abc.jpg", `${"a".repeat(64)}.jpg/../x`]) {
    await assert.rejects(storage.readMedia(bad), /Invalid stored media name/);
  }
  assert.equal(await storage.deleteMedia(saved.name), true);
  assert.equal(await storage.deleteMedia(saved.name), false);
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.MEDIA_STORAGE_DIR;
});

test("report periods and ranges", () => {
  assert.equal(bucketKey("2026-12-09T10:00:00Z", "day"), "2026-12-09");
  assert.equal(bucketKey("2026-12-09T10:00:00Z", "week"), "2026-12-07");
  assert.equal(bucketKey("2026-12-09T10:00:00Z", "month"), "2026-12");
  assert.throws(() => parseRange({ from: "2026-12-10", to: "2026-12-01" }), /Invalid date range/);
  assert.throws(() => parseRange({ from: "2020-01-01", to: "2026-12-01" }), /limited to 400 days/);
});

test("AI client validates media and edit responses", async (t) => {
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  const respond = (payload) => { global.fetch = async () => ({ ok: true, json: async () => payload }); };

  await assert.rejects(ai.extractMediaText("video", Buffer.from("x")), /invalid/);
  respond({ ok: true, text: "Basmati 20 bags", method: "ocr" });
  assert.equal((await ai.extractMediaText("image", Buffer.from("x"))).text, "Basmati 20 bags");
  respond({ ok: true });
  await assert.rejects(ai.extractMediaText("image", Buffer.from("x")), /invalid media extraction/);

  const items = [{ requestedName: "Basmati", quantity: 20, unit: "bag" }];
  respond({ understood: true, items: [{ sourceIndex: 5, requestedName: "Basmati", quantity: 25 }] });
  await assert.rejects(ai.editOrder(items, "make it 25"), /invalid order edit/);
  respond({ understood: true, items: [{ sourceIndex: 0, requestedName: "Basmati", quantity: 25 }] });
  assert.equal((await ai.editOrder(items, "make it 25")).items[0].quantity, 25);
});

test("media download is rejected when fewer bytes arrive than Content-Length declares", async () => {
  const { downloadTwilioMedia } = require("../services/twilioMediaService");
  const url = "https://api.twilio.com/2010-04-01/Accounts/AC1/Messages/SM1/Media/ME1";
  const respond = (body, headers) => async () =>
    new Response(body, { status: 200, headers: { "content-type": "audio/ogg", ...headers } });
  const options = (fetchImpl) => ({ expectedContentType: "audio/ogg", fetchImpl, accountSid: "AC1", authToken: "token" });

  await assert.rejects(
    downloadTwilioMedia(url, options(respond(Buffer.from("OggS-partial"), { "content-length": "5000" }))),
    (error) => error.code === "MEDIA_DOWNLOAD_INCOMPLETE" && error.retryable === true && /12 of 5000 bytes/.test(error.message)
  );
  await assert.rejects(
    downloadTwilioMedia(url, options(respond(Buffer.alloc(0), {}))),
    (error) => error.code === "MEDIA_DOWNLOAD_INCOMPLETE"
  );
  const exact = await downloadTwilioMedia(url, options(respond(Buffer.from("OggS1234"), { "content-length": "8" })));
  assert.equal(exact.fileSize, 8);
  const noLength = await downloadTwilioMedia(url, options(respond(Buffer.from("OggS1234"), {})));
  assert.equal(noLength.fileSize, 8);
});

test("structured AI service errors keep their code and retryable flag", async (t) => {
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  const fail = (status, body) => { global.fetch = async () => ({ ok: false, status, json: async () => body }); };

  fail(502, { detail: { code: "FFMPEG_UNAVAILABLE", retryable: false, message: "install ffmpeg" } });
  await assert.rejects(ai.extractMediaText("audio", Buffer.from("OggS")), (error) =>
    error.code === "FFMPEG_UNAVAILABLE" && error.retryable === false && error.status === 502);

  fail(503, { detail: { code: "SIE_UNAVAILABLE", retryable: true } });
  await assert.rejects(ai.extractMediaText("audio", Buffer.from("OggS")), (error) => error.retryable === true);

  fail(502, { detail: "Media extraction failed at the model service." });
  await assert.rejects(ai.extractMediaText("audio", Buffer.from("OggS")), (error) =>
    error.code === "AI_HTTP_502" && error.retryable === true);

  assert.match(customerMessageFor("INCOMPLETE_AUDIO"), /cut off/);
  assert.match(customerMessageFor("CORRUPT_AUDIO"), /damaged/);
});
