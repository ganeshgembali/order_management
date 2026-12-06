const assert = require("node:assert/strict");
const { afterEach, beforeEach, test } = require("node:test");

const Customer = require("../models/Customer");
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const {
  handleIncomingCustomerMessage,
} = require("../services/customerRegistrationService");

const originalMethods = {
  customerFindOne: Customer.findOne,
  conversationFindOne: Conversation.findOne,
  messageCreate: Message.create,
};

let customer;
let conversation;
let sentTexts;

function createInboundMessage(text) {
  return {
    _id: "incoming-message",
    messageId: "SM-INCOMING",
    provider: "TWILIO",
    senderPhone: "+15551234567",
    type: "text",
    text,
    async save() {},
  };
}

beforeEach(() => {
  customer = {
    _id: "customer-1",
    whatsappPhone: "+15551234567",
    registrationStatus: "COMPLETED",
    currentStep: "NORMAL",
  };
  conversation = {
    _id: "conversation-1",
    customerId: customer._id,
    provider: "TWILIO",
    status: "ACTIVE",
    state: "EXTRACTING_ORDER",
    originalMessageId: "original-message",
    messageIds: ["original-message"],
    expiresAt: new Date(Date.now() + 60_000),
    draftItems: [],
    pendingClarification: null,
    async save() {},
  };
  sentTexts = [];

  Customer.findOne = async () => customer;
  Conversation.findOne = async () => conversation;
  Message.create = async (document) => document;
});

afterEach(() => {
  Customer.findOne = originalMethods.customerFindOne;
  Conversation.findOne = originalMethods.conversationFindOne;
  Message.create = originalMethods.messageCreate;
});

function createSender() {
  return async (_phoneNumber, text) => {
    sentTexts.push(text);
    return { messages: [{ id: `SM-OUT-${sentTexts.length}` }] };
  };
}

test("an unmatched product asks for a product name instead of empty variant choices", async () => {
  conversation.draftItems = [];

  await handleIncomingCustomerMessage(
    createInboundMessage("I need 5 boxes of unknown cereal"),
    createSender(),
    {
      extractOrder: async () => ({
        intent: "PLACE_ORDER",
        items: [
          {
            requestedName: "unknown cereal",
            quantity: 5,
            unit: "box",
            brand: null,
            packSize: null,
          },
        ],
        needsClarification: false,
      }),
      matchExtractedItem: async () => ({
        status: "NO_MATCH",
        candidates: [],
      }),
    }
  );

  assert.equal(conversation.pendingClarification.kind, "PRODUCT_NAME");
  assert.match(sentTexts[0], /could not find a catalogue product/i);
  assert.match(sentTexts[0], /more specific product name or brand/i);
  assert.doesNotMatch(sentTexts[0], /choose one of the listed product variants/i);
});

test("a corrected product name is retried and does not ask for nonexistent variants", async () => {
  conversation.draftItems = [
    {
      requestedName: "unknown cereal",
      quantity: 5,
      unit: "piece",
      brand: null,
      packSize: null,
      selectedProductId: null,
      candidates: [],
      candidateProductIds: [],
      matchScore: null,
    },
  ];
  conversation.pendingClarification = {
    kind: "PRODUCT_VARIANT",
    itemIndex: 0,
    candidates: [],
  };

  let matchedName;
  let matchedUnit;
  await handleIncomingCustomerMessage(
    createInboundMessage("Maggi noodles"),
    createSender(),
    {
      matchExtractedItem: async (item) => {
        matchedName = item.requestedName;
        matchedUnit = item.unit;
        return { status: "NO_MATCH", candidates: [] };
      },
    }
  );

  assert.equal(matchedName, "Maggi noodles");
  assert.equal(matchedUnit, null);
  assert.equal(conversation.pendingClarification.kind, "PRODUCT_NAME");
  assert.match(sentTexts[0], /still could not find "Maggi noodles"/i);
  assert.doesNotMatch(sentTexts[0], /choose one of the listed product variants/i);
});
