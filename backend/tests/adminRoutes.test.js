const assert = require("node:assert/strict");
const { test } = require("node:test");

const app = require("../server");
const Order = require("../models/Order");

test("admin orders require a valid Bearer token", async (t) => {
  const previousToken = process.env.ADMIN_API_TOKEN;
  const findDescriptor = Object.getOwnPropertyDescriptor(Order, "find");
  process.env.ADMIN_API_TOKEN = "admin-route-test-token";
  Order.find = () => ({
    populate() {
      return this;
    },
    sort() {
      return this;
    },
    async lean() {
      return [];
    },
  });

  const server = app.listen(0);
  t.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    if (findDescriptor) Object.defineProperty(Order, "find", findDescriptor);
    else delete Order.find;
    if (previousToken === undefined) delete process.env.ADMIN_API_TOKEN;
    else process.env.ADMIN_API_TOKEN = previousToken;
  });

  const address = server.address();
  const url = `http://127.0.0.1:${address.port}/api/admin/orders`;
  const invalidResponse = await fetch(url, {
    headers: { Authorization: "Bearer invalid-token" },
  });
  assert.equal(invalidResponse.status, 401);

  const validResponse = await fetch(url, {
    headers: { Authorization: "Bearer admin-route-test-token" },
  });
  assert.equal(validResponse.status, 200);
  assert.deepEqual(await validResponse.json(), []);
});
