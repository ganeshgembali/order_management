const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { afterEach, beforeEach, test } = require("node:test");

const app = require("../server");
const auth = require("../services/authService");
const { setStore, createMemoryStore } = require("../services/authStore");
const { useAdminSession, testPasswordHash, TEST_EMAIL, TEST_PASSWORD, TEST_SECRET } = require("./helpers/adminSession");

let session;
let store;
beforeEach(async () => {
  store = createMemoryStore();
  setStore(store);
  session = await useAdminSession();
});
afterEach(() => {
  session.restore();
  setStore(null);
});

async function call(pathname, { method = "GET", token, body, headers = {} } = {}) {
  const server = app.listen(0);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${pathname}`, {
      method,
      headers: {
        ...(token !== undefined ? { Authorization: token } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: text ? JSON.parse(text) : null };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const login = (email, password, headers) =>
  call("/api/auth/login", { method: "POST", body: { email, password }, headers });

test("hashPassword produces a salted scrypt hash that verifies only the right password", async () => {
  const first = await auth.hashPassword("a-long-test-password");
  const second = await auth.hashPassword("a-long-test-password");
  assert.match(first, /^scrypt\$16384\$8\$1\$[\w-]+\$[\w-]+$/);
  assert.notEqual(first, second, "a random salt is used each time");
  assert.equal(await auth.verifyPassword("a-long-test-password", first), true);
  assert.equal(await auth.verifyPassword("a-long-test-passworD", first), false);
  assert.equal(await auth.verifyPassword("anything", "not-a-hash"), false);
});

test("correct email and password sign in, and the session is stored", async () => {
  const before = store.snapshot().sessions;
  const result = await login(TEST_EMAIL, TEST_PASSWORD);
  assert.equal(result.status, 200);
  assert.equal(result.body.email, TEST_EMAIL);
  assert.match(result.headers.get("cache-control"), /no-store/);
  const expiresIn = new Date(result.body.expiresAt).getTime() - Date.now();
  assert.ok(expiresIn > 11.9 * 3600 * 1000 && expiresIn <= 12 * 3600 * 1000, "12 hour session");
  assert.equal(store.snapshot().sessions, before + 1);
  const check = await call("/api/admin/session", { token: `Bearer ${result.body.token}` });
  assert.equal(check.status, 200);
  assert.equal(check.body.email, TEST_EMAIL);
  const payload = JSON.parse(Buffer.from(result.body.token.split(".")[0], "base64url").toString());
  assert.equal(payload.aud, "tradeflow-admin");
  assert.equal(payload.role, "admin");
});

test("email is matched without regard to case or surrounding spaces", async () => {
  assert.equal((await login(`  ${TEST_EMAIL.toUpperCase()} `, TEST_PASSWORD)).status, 200);
});

test("wrong password and wrong email get the same generic answer", async () => {
  const wrongPassword = await login(TEST_EMAIL, "not the password");
  const wrongEmail = await login("someone@example.test", TEST_PASSWORD);
  for (const result of [wrongPassword, wrongEmail]) {
    assert.equal(result.status, 401);
    assert.equal(result.body.error, "The email or password is incorrect.");
    assert.equal(result.body.token, undefined);
    assert.doesNotMatch(result.text, /not the password|correct horse|scrypt/);
  }
});

test("missing fields are rejected without checking credentials", async () => {
  assert.equal((await login("", TEST_PASSWORD)).status, 400);
  assert.equal((await login(TEST_EMAIL, "")).status, 400);
  assert.equal((await call("/api/auth/login", { method: "POST", body: { email: 5, password: [] } })).status, 400);
});

test("missing or invalid server configuration returns 503 for sign-in and the admin API", async () => {
  for (const overrides of [
    { ADMIN_EMAIL: undefined },
    { ADMIN_PASSWORD_HASH: undefined },
    { ADMIN_PASSWORD_HASH: "plain-text-password" },
    { ADMIN_SESSION_SECRET: undefined },
    { ADMIN_SESSION_SECRET: "too-short" },
  ]) {
    session.restore();
    session = await useAdminSession(overrides);
    const result = await login(TEST_EMAIL, TEST_PASSWORD);
    assert.equal(result.status, 503, JSON.stringify(overrides));
    assert.match(result.body.error, /not set up/);
    assert.doesNotMatch(result.text, /ADMIN_|SECRET|HASH/);
    assert.equal((await call("/api/admin/session", { token: "Bearer x.y" })).status, 503);
  }
});

test("an expired session is refused with a session-expired message", async () => {
  const old = await auth.createSessionToken(auth.authConfig(), Date.now() - 13 * 3600 * 1000);
  const result = await call("/api/admin/session", { token: `Bearer ${old.token}` });
  assert.equal(result.status, 401);
  assert.equal(result.body.code, "SESSION_EXPIRED");
  assert.match(result.body.error, /expired/);
});

test("tokens with a bad signature, edited payload, other secret or no stored session are refused", async () => {
  const { token } = session;
  const [body, signature] = token.split(".");
  const payload = JSON.parse(Buffer.from(body, "base64url").toString());
  const longer = Buffer.from(JSON.stringify({ ...payload, exp: payload.exp + 86400 })).toString("base64url");
  const otherSecret = (await auth.createSessionToken({ ...auth.authConfig(), secret: `${TEST_SECRET}-other` })).token;
  // A correctly signed token whose session was never stored (for example
  // minted with a leaked secret but no database access) is refused too.
  const unstoredBody = Buffer.from(JSON.stringify({ ...payload, jti: "never-stored-session" })).toString("base64url");
  const unstored = `${unstoredBody}.${require("node:crypto").createHmac("sha256", TEST_SECRET).update(unstoredBody).digest("base64url")}`;
  for (const bad of [`${body}.${signature.slice(0, -2)}AA`, `${longer}.${signature}`, otherSecret, "garbage", `${body}.`, "a.b.c", unstored]) {
    const result = await call("/api/admin/session", { token: `Bearer ${bad}` });
    assert.equal(result.status, 401, bad);
    assert.equal(result.body.code, "SIGN_IN_REQUIRED");
  }
});

test("a customer-portal token is never accepted by the admin API", async () => {
  const portal = await auth.issueSession({
    audience: "customer",
    secret: TEST_SECRET,
    subject: "some-account",
    customerId: "507f1f77bcf86cd799439011",
    passwordVersion: "x",
  });
  const result = await call("/api/admin/session", { token: `Bearer ${portal.token}` });
  assert.equal(result.status, 401, "same secret, wrong audience");
});

test("changing the admin password signs out existing sessions", async () => {
  const { token } = session;
  session.restore();
  session = await useAdminSession({ ADMIN_PASSWORD_HASH: await auth.hashPassword("a-brand-new-password") });
  assert.equal((await call("/api/admin/session", { token: `Bearer ${token}` })).status, 401);
});

test("protected admin routes refuse requests without a session", async () => {
  for (const pathname of ["/session", "/dashboard", "/customers", "/products", "/orders", "/credit/summary", "/conversations"]) {
    const result = await call(`/api/admin${pathname}`);
    assert.equal(result.status, 401, pathname);
    assert.equal(result.body.code, "SIGN_IN_REQUIRED");
  }
  for (const header of ["", "Basic abc", "Bearer ", session.token]) {
    assert.equal((await call("/api/admin/session", { token: header })).status, 401, header);
  }
});

test("the old ADMIN_API_TOKEN works only when the temporary flag is on", async () => {
  session.restore();
  session = await useAdminSession({ ADMIN_API_TOKEN: "legacy-token-value" });
  assert.equal((await call("/api/admin/session", { token: "Bearer legacy-token-value" })).status, 401);
  session.restore();
  session = await useAdminSession({ ADMIN_API_TOKEN: "legacy-token-value", ALLOW_LEGACY_ADMIN_TOKEN: "1" });
  assert.equal((await call("/api/admin/session", { token: "Bearer legacy-token-value" })).status, 200);
  assert.equal((await call("/api/admin/session", { token: "Bearer legacy-token-valuX" })).status, 401);
});

test("repeated failed sign-ins from one address are rate limited, including for the right password", async () => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.equal((await login(TEST_EMAIL, `wrong-${attempt}`)).status, 401);
  }
  const blocked = await login(TEST_EMAIL, TEST_PASSWORD);
  assert.equal(blocked.status, 429);
  assert.match(blocked.body.error, /Too many sign-in attempts/);
  assert.ok(Number(blocked.headers.get("retry-after")) > 0);
});

test("many sign-in attempts sent at the same moment still get only five password checks", async () => {
  const results = await Promise.all(Array.from({ length: 20 }, (_, index) => login(TEST_EMAIL, `wrong-${index}`)));
  const statuses = results.map((result) => result.status);
  assert.equal(statuses.filter((status) => status === 401).length, 5);
  assert.equal(statuses.filter((status) => status === 429).length, 15);
});

test("X-Forwarded-For is not trusted unless the backend is behind a known proxy", async () => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await login(TEST_EMAIL, "wrong", { "X-Forwarded-For": `203.0.113.${attempt + 1}` });
  }
  assert.equal((await login(TEST_EMAIL, TEST_PASSWORD, { "X-Forwarded-For": "203.0.113.99" })).status, 429);
});

test("an attacker on another address cannot lock the owner out; a spread-out attack is stopped per account", async () => {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await auth.login({ email: TEST_EMAIL, password: "wrong", ip: "198.51.100.7" });
  }
  assert.equal((await auth.login({ email: TEST_EMAIL, password: "wrong", ip: "198.51.100.7" })).status, 429);
  const owner = await auth.login({ email: TEST_EMAIL, password: TEST_PASSWORD, ip: "192.0.2.10" });
  assert.equal(owner.ok, true, "the owner on their own address still signs in");

  // 50 failures spread over many addresses stop further guesses for that account.
  for (let attempt = 0; attempt < 50; attempt += 1) {
    await auth.login({ email: TEST_EMAIL, password: "wrong", ip: `10.0.${Math.floor(attempt / 4)}.${attempt % 4}` });
  }
  const spread = await auth.login({ email: TEST_EMAIL, password: "wrong", ip: "10.9.9.9" });
  assert.equal(spread.status, 429);
});

test("failures from one address are answered progressively slower", async () => {
  process.env.AUTH_FAILURE_DELAY_MS = "40";
  const timings = [];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const started = Date.now();
    await auth.login({ email: TEST_EMAIL, password: "wrong", ip: "198.51.100.20" });
    timings.push(Date.now() - started);
  }
  process.env.AUTH_FAILURE_DELAY_MS = "0";
  assert.ok(timings[3] >= 150, `fourth failure waited ${timings[3]} ms`);
  assert.ok(timings[3] > timings[1], JSON.stringify(timings));
});

test("signing out ends the session for good and signing in again gives a new one", async () => {
  const first = await login(TEST_EMAIL, TEST_PASSWORD);
  const token = `Bearer ${first.body.token}`;
  assert.equal((await call("/api/auth/logout", { method: "POST", token })).status, 200);
  assert.equal((await call("/api/admin/session", { token })).status, 401);
  // A restarted backend reads the same store, so the session stays revoked.
  delete require.cache[require.resolve("../services/authService")];
  const reloaded = require("../services/authService");
  const after = await reloaded.verifySessionToken(first.body.token, reloaded.authConfig());
  assert.equal(after.valid, false);
  const second = await login(TEST_EMAIL, TEST_PASSWORD);
  assert.equal(second.status, 200);
  assert.notEqual(second.body.token, first.body.token);
  assert.equal((await call("/api/admin/session", { token: `Bearer ${second.body.token}` })).status, 200);
});

test("sign out everywhere ends every admin session", async () => {
  const a = await login(TEST_EMAIL, TEST_PASSWORD);
  const b = await login(TEST_EMAIL, TEST_PASSWORD);
  const result = await call("/api/auth/logout-all", { method: "POST", token: `Bearer ${a.body.token}` });
  assert.equal(result.status, 200);
  assert.ok(result.body.ended >= 2);
  for (const token of [a.body.token, b.body.token, session.token]) {
    assert.equal((await call("/api/admin/session", { token: `Bearer ${token}` })).status, 401);
  }
});

test("a password hash pasted with quotes still works", async () => {
  session.restore();
  session = await useAdminSession({ ADMIN_PASSWORD_HASH: `'${testPasswordHash()}'` });
  assert.equal((await login(TEST_EMAIL, TEST_PASSWORD)).status, 200);
});

test("when session storage is down, sign-in and the admin API answer 503, not 500", async () => {
  setStore(null); // MongoDB store, not connected in this test file
  assert.equal((await login(TEST_EMAIL, TEST_PASSWORD)).status, 503);
  const result = await call("/api/admin/session", { token: `Bearer ${session.token}` });
  assert.equal(result.status, 503);
  assert.doesNotMatch(result.text, /mongo/i);
});

test("hash-password script prints only the hash line and never the password", () => {
  const result = spawnSync(process.execPath, [path.join(__dirname, "../scripts/hashAdminPassword.js"), "--stdin"], {
    input: "a-very-secret-password\n",
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^ADMIN_PASSWORD_HASH=scrypt\$16384\$8\$1\$[\w-]+\$[\w-]+\n$/);
  assert.doesNotMatch(result.stdout + result.stderr, /a-very-secret-password/);
  const short = spawnSync(process.execPath, [path.join(__dirname, "../scripts/hashAdminPassword.js"), "--stdin"], {
    input: "short\n",
    encoding: "utf8",
  });
  assert.equal(short.status, 1);
  assert.equal(short.stdout, "");
});

test("signing in often from one address is never blocked", async () => {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    assert.equal((await login(TEST_EMAIL, TEST_PASSWORD)).status, 200, `sign-in ${attempt + 1}`);
  }
});

test("a successful sign-in does not erase earlier failures from the same address", async () => {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await auth.login({ email: "victim@example.test", password: "guess", ip: "198.51.100.50" });
  }
  // The attacker signs in to an account they control from the same address.
  assert.equal((await auth.login({ email: TEST_EMAIL, password: TEST_PASSWORD, ip: "198.51.100.50" })).ok, true);
  await auth.login({ email: "victim@example.test", password: "guess", ip: "198.51.100.50" });
  const next = await auth.login({ email: "victim@example.test", password: "guess", ip: "198.51.100.50" });
  assert.equal(next.status, 429, "the fifth failure still counts");
});
