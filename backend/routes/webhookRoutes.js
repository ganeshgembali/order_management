const express = require("express");
const {
  verifyWebhook,
  receiveWebhook,
} = require("../controllers/webhookController");

const router = express.Router();

router.get("/webhook", async (req, res, next) => {
  try {
    await verifyWebhook(req, res);
  } catch (error) {
    next(error);
  }
});

router.post(
  "/webhook",
  express.raw({ type: "application/json", limit: "1mb" }),
  async (req, res, next) => {
    try {
      await receiveWebhook(req, res);
    } catch (error) {
      next(error);
    }
  }
);

module.exports = router;
