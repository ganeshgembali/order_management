const assert = require("node:assert/strict");
const { test } = require("node:test");

const app = require("../server");
const Order = require("../models/Order");
const { useAdminSession } = require("./helpers/adminSession");
const { setStore, createMemoryStore } = require("../services/authStore");

test("admin orders require a valid signed-in session", async (t) => {
  setStore(createMemoryStore());
  const session = await useAdminSession();
  const findDescriptor = Object.getOwnPropertyDescriptor(Order, "find");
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
    session.restore();
    setStore(null);
  });

  const address = server.address();
  const url = `http://127.0.0.1:${address.port}/api/admin/orders`;
  const invalidResponse = await fetch(url, {
    headers: { Authorization: "Bearer invalid-token" },
  });
  assert.equal(invalidResponse.status, 401);

  const validResponse = await fetch(url, {
    headers: { Authorization: `Bearer ${session.token}` },
  });
  assert.equal(validResponse.status, 200);
  assert.deepEqual(await validResponse.json(), []);
});
