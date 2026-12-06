// Idempotent: records existing outstanding balances as opening-balance ledger
// entries. Also runs automatically when the backend starts. Never resets or
// changes an existing balance.
require("dotenv").config({ path: require("node:path").resolve(__dirname, "..", ".env") });
const mongoose = require("mongoose");
const connectDatabase = require("../config/db");
const { migrateOpeningBalances } = require("../services/creditService");

(async () => {
  await connectDatabase();
  const result = await migrateOpeningBalances();
  console.log(`Customers checked: ${result.customers}; opening balances created: ${result.created}`);
  await mongoose.disconnect();
})().catch((error) => {
  console.error("Credit ledger migration failed:", error.message);
  process.exit(1);
});
