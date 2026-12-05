const express = require("express");
const {
  createTwilioWebhookHandler,
} = require("../controllers/twilioWebhookController");

const router = express.Router();

router.post(
  "/webhooks/twilio/whatsapp",
  express.urlencoded({ extended: false, limit: "64kb" }),
  createTwilioWebhookHandler()
);

module.exports = router;
