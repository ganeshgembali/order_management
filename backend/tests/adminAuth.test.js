const assert = require("node:assert/strict");
const { test } = require("node:test");

const app = require("../server");

async function request(token, { header } = {}) {
  const previous = process.env.ADMIN_API_TOKEN;
  if (token === null) delete process.env.ADMIN_API_TOKEN;
  else process.env.ADMIN_API_TOKEN = token;
  const server = app.listen(0);
  try {
    const headers = header === undefined ? {} : { Authorization: header };
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/session`, { headers });
    return { status: response.status, body: await response.json() };
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.ADMIN_API_TOKEN;
    else process.env.ADMIN_API_TOKEN = previous;
  }
}

test("session check accepts the configured Bearer token", async () => {
  const result = await request("session-test-token", { header: "Bearer session-test-token" });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true });
});

test("session check rejects an invalid token with 401 and never echoes it", async () => {
  const result = await request("session-test-token", { header: "Bearer wrong-token-value" });
  assert.equal(result.status, 401);
  assert.doesNotMatch(JSON.stringify(result.body), /wrong-token-value|session-test-token/);
});

test("session check rejects missing, malformed and different-length credentials", async () => {
  for (const header of [undefined, "", "session-test-token", "Basic abc", "Bearer ", "Bearer session-test-token-extra"]) {
    const result = await request("session-test-token", { header });
    assert.equal(result.status, 401, String(header));
  }
});

test("session check reports 503 when admin authentication is not configured", async () => {
  const result = await request(null, { header: "Bearer anything" });
  assert.equal(result.status, 503);
  assert.match(result.body.error, /not configured/i);
});

test("other admin routes stay protected", async () => {
  const previous = process.env.ADMIN_API_TOKEN;
  process.env.ADMIN_API_TOKEN = "session-test-token";
  const server = app.listen(0);
  try {
    for (const path of ["/dashboard", "/customers", "/credit/summary", "/conversations"]) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin${path}`);
      assert.equal(response.status, 401, path);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.ADMIN_API_TOKEN;
    else process.env.ADMIN_API_TOKEN = previous;
  }
});
