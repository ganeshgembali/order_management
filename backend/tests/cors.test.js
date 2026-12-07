const assert = require("node:assert/strict");
const { test } = require("node:test");

const app = require("../server");

async function preflight(origin, allowed) {
  const previous = process.env.FRONTEND_ORIGIN;
  if (allowed === undefined) delete process.env.FRONTEND_ORIGIN;
  else process.env.FRONTEND_ORIGIN = allowed;
  const server = app.listen(0);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/session`, {
      method: "OPTIONS",
      headers: origin ? { Origin: origin } : {},
    });
    return response;
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.FRONTEND_ORIGIN;
    else process.env.FRONTEND_ORIGIN = previous;
  }
}

test("CORS allows each configured origin, including a Vercel domain", async () => {
  const list = "http://localhost:5173, https://tradeflow-ai.vercel.app/";
  for (const origin of ["http://localhost:5173", "https://tradeflow-ai.vercel.app"]) {
    const response = await preflight(origin, list);
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), origin);
    assert.match(response.headers.get("access-control-allow-headers"), /Authorization/);
    assert.match(response.headers.get("access-control-allow-headers"), /ngrok-skip-browser-warning/);
    assert.equal(response.headers.get("vary"), "Origin");
  }
});

test("CORS does not allow an unlisted origin", async () => {
  const response = await preflight("https://evil.example", "https://tradeflow-ai.vercel.app");
  assert.equal(response.headers.get("access-control-allow-origin"), null);
});

test("CORS defaults to the local Vite dev server", async () => {
  const response = await preflight("http://localhost:5173", undefined);
  assert.equal(response.headers.get("access-control-allow-origin"), "http://localhost:5173");
});
