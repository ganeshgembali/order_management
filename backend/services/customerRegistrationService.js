const Customer = require("../models/Customer");
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const Order = require("../models/Order");
const { normalizeWhatsAppPhone } = require("./phoneNumberService");
const { sendWhatsAppText } = require("./whatsappService");
const {
  extractOrder,
  generateGroundedResponse,
  editOrder,
} = require("./aiServiceClient");
const { evaluateOrderCredit } = require("./creditService");
const {
  matchExtractedItem,
  matchesProductConstraints,
} = require("./productMatchingService");
const { getProductPrice, getProductStock } = require("./productService");
const { normalizeUnit, unitsMatch } = require("./unitService");
const {
  detectAccountIntent,
  resolveOrderStatusReply,
  buildCreditReply,
  buildPaymentDueReply,
} = require("./customerAccountService");
const {
  createValidatedOrder,
  updatePendingOrder,
} = require("./orderService");
const {
  withProcessingStage,
  getErrorLogDetails,
} = require("../utils/errorDiagnostics");

const CONVERSATION_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const NAME_PROMPT =
  "Welcome. Please reply with your name so we can register your WhatsApp account.";
const CANCELLATION_REPLY =
  "Your current conversation has been cancelled. Send a new message when you are ready.";
const EXPIRED_REPLY =
  "Your previous conversation expired. This message starts a new conversation.";

async function findOrCreateCustomer(phoneNumber) {
  const whatsappPhone = normalizeWhatsAppPhone(phoneNumber);
  let customer = await Customer.findOne({ whatsappPhone });
  if (customer) {
    return { customer, created: false };
  }

  try {
    customer = await Customer.create({ whatsappPhone });
    return { customer, created: true };
  } catch (error) {
    if (!error || error.code !== 11000) {
      throw error;
    }

    customer = await Customer.findOne({ whatsappPhone });
    if (!customer) {
      throw error;
    }
    return { customer, created: false };
  }
}

async function findOrCreateConversation(
  customer,
  message,
  conversationAlreadyExpired = false
) {
  let expired = conversationAlreadyExpired;
  let conversation = await Conversation.findOne({
    customerId: customer._id,
    status: "ACTIVE",
  });

  if (conversation) {
    if (!conversation.expiresAt || conversation.expiresAt > new Date()) {
      return { conversation, expired: false };
    }

    conversation.status = "EXPIRED";
    conversation.state = "COMPLETED";
    await conversation.save();
    expired = true;
  }

  const initialState =
    customer.registrationStatus === "PENDING" ? "ASK_NAME" : "EXTRACTING_ORDER";
  try {
    conversation = await Conversation.create({
      customerId: customer._id,
      state: initialState,
      status: "ACTIVE",
      messageIds: [message._id],
      originalMessageId: message._id,
      lastActivityAt: new Date(),
      expiresAt: new Date(Date.now() + CONVERSATION_TIMEOUT_MS),
    });
    return { conversation, expired };
  } catch (error) {
    if (!error || error.code !== 11000) {
      throw error;
    }

    conversation = await Conversation.findOne({
      customerId: customer._id,
      status: "ACTIVE",
    });
    if (!conversation) {
      throw error;
    }
    return { conversation, expired };
  }
}

async function attachMessageToConversation(message, customer, conversation) {
  message.customerId = customer._id;
  message.conversationId = conversation._id;
  await message.save();

  const alreadyLinked = conversation.messageIds.some(
    (messageId) => String(messageId) === String(message._id)
  );
  if (!alreadyLinked) {
    conversation.messageIds.push(message._id);
  }
  if (!conversation.originalMessageId) {
    conversation.originalMessageId = message._id;
  }
  conversation.lastActivityAt = new Date();
  conversation.expiresAt = new Date(Date.now() + CONVERSATION_TIMEOUT_MS);
  await conversation.save();
}

function stockResponseQuantity(text, availableStock) {
  const normalized = String(text || "").trim().toLowerCase();
  if (["yes", "ok", "okay", "accept", "confirm"].includes(normalized)) {
    return availableStock;
  }
  const match = /^(\d+(?:\.\d+)?)$/.exec(normalized);
  if (!match) return null;
  const quantity = Number(match[1]);
  return quantity > 0 && quantity <= availableStock ? quantity : null;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const YES_REPLY = /^(yes|y|ok|okay|haan|ha|han|ji|correct|right|that one|this one|avunu|sare)[.! ]*$/i;

function findCandidateReply(reply, candidates) {
  const normalized = String(reply || "").trim().toLowerCase();
  if (!normalized || !Array.isArray(candidates)) return null;
  // "Did you mean X?" with one suggestion: "yes" chooses it.
  if (candidates.length === 1 && YES_REPLY.test(normalized)) return candidates[0];

  // Only a bare option number ("2", "2.", "option 2") selects by position, so a
  // quantity inside a sentence ("2 bags of rice") is never read as a choice.
  const byNumber = /^(?:option\s*|number\s*|no\.?\s*)?(\d+)\s*[.)]?$/.exec(
    normalized
  );
  if (byNumber) {
    const index = Number(byNumber[1]) - 1;
    return candidates[index] || null;
  }

  const matches = candidates.filter((candidate) => {
    const name = String(candidate.productName || "").toLowerCase();
    const packSize =
      candidate.packSize === null || candidate.packSize === undefined
        ? ""
        : String(candidate.packSize).toLowerCase();
    return (
      name.includes(normalized) ||
      Boolean(
        packSize &&
          new RegExp(`(?:^|[^\\d.])${escapeRegExp(packSize)}(?![\\d.])`).test(
            normalized
          )
      )
    );
  });
  return matches.length === 1 ? matches[0] : null;
}

// A reply that is only a quantity, optionally followed by a unit word:
// "20", "20 bags", "12.5 kg". Anything longer is a sentence for the LLM.
function parseSimpleQuantityReply(text) {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([a-zA-Z]+)?\s*$/.exec(String(text || ""));
  if (!match) return null;
  const quantity = Number(match[1]);
  if (!(quantity > 0)) return null;
  return { quantity, unit: match[2] || null };
}

function draftItemFromExtraction(item) {
  return {
    requestedName: item.requestedName,
    brand: item.brand || null,
    quantity: item.quantity,
    unit: item.unit || null,
    candidateProductIds: [],
    selectedProductId: null,
    matchScore: null,
    candidates: [],
    packSize: item.packSize ?? null,
    sourceText: item.sourceText || null,
  };
}

const DIAGNOSTIC_FIELDS = ["matchStatus", "matchReason", "matchMethod", "searchIndexIssue", "matchCheckedAt", "sourceText", "resolvedBy"];

function copyDraftItem(item) {
  return {
    requestedName: item.requestedName,
    brand: item.brand || null,
    quantity: item.quantity,
    unit: item.unit || null,
    candidateProductIds: [...(item.candidateProductIds || [])],
    selectedProductId: item.selectedProductId || null,
    matchScore: item.matchScore ?? null,
    candidates: [...(item.candidates || [])],
    packSize: item.packSize ?? null,
    ...Object.fromEntries(DIAGNOSTIC_FIELDS.map((field) => [field, item[field] ?? null])),
  };
}

function formatChoices(candidates) {
  return (candidates || [])
    .map((candidate, index) => {
      const brand = candidate.brand && !String(candidate.productName).toLowerCase().includes(String(candidate.brand).toLowerCase())
        ? ` (${candidate.brand})`
        : "";
      return `${index + 1}. ${candidate.productName}${brand}`;
    })
    .join("\n");
}

function plural(unit, count = 2) {
  const word = String(unit || "unit");
  if (count === 1 || /s$/i.test(word)) return word;
  return /(x|ch|sh)$/i.test(word) ? `${word}es` : `${word}s`;
}

const CHOOSE_HINT = "Reply with the number to choose, or send a different product name.";

// Short, natural customer messages for each matching outcome.
function clarificationText(match, item) {
  const name = item.requestedName;
  const choices = formatChoices(match.candidates);
  const top = match.candidates[0] || {};
  if (match.status === "MISMATCH" && match.reason === "BRAND_MISMATCH") {
    return `We don't have ${item.brand} ${name}. We do have:\n${choices}\n${CHOOSE_HINT}`;
  }
  if (match.status === "MISMATCH" && match.reason === "PACK_SIZE_MISMATCH") {
    return `We don't have ${name} in ${item.packSize}. Available sizes:\n${choices}\n${CHOOSE_HINT}`;
  }
  if (match.status === "MISMATCH" && match.reason === "UNIT_MISMATCH") {
    return `Which of these do you need? They are sold per ${top.unit}.\n${choices}\n${CHOOSE_HINT}`;
  }
  if (match.candidates.length === 1) {
    return `Did you mean ${top.productName}? Reply yes to confirm, or send a different product name.`;
  }
  return `Which ${name} do you need?\n${choices}`;
}

async function requestClarification({
  customer,
  conversation,
  sendText,
  kind,
  itemIndex,
  candidates = [],
  reason = null,
  text,
}) {
  conversation.pendingClarification = { kind, itemIndex, candidates, reason };
  conversation.state = "PRODUCT_CLARIFICATION";
  conversation.clarificationPrompt = text;
  await withProcessingStage("clarification_persistence", () =>
    conversation.save()
  );
  await sendAndSaveText(
    customer.whatsappPhone,
    text,
    customer,
    conversation,
    sendText
  );
}

function hasValidQuantity(item) {
  return Number.isFinite(Number(item.quantity)) && Number(item.quantity) > 0;
}

// Walks every draft item and makes sure it has a catalogue product and a
// quantity. The first thing that is missing becomes a persisted clarification
// (so the customer's next reply resumes the same draft) and the walk stops.
// Returns true when a clarification was requested.
async function resolveDraftItems({
  customer,
  conversation,
  message,
  sendText,
  matchItem,
  retriedItemIndex = null,
}) {
  const items = conversation.draftItems;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];

    if (!item.selectedProductId) {
      const requestedName =
        typeof item.requestedName === "string" ? item.requestedName.trim() : "";
      if (!requestedName) {
        await requestClarification({
          customer,
          conversation,
          sendText,
          kind: "PRODUCT_NAME",
          itemIndex: index,
          text: "Which product would you like to order? Please send its name or brand.",
        });
        return true;
      }

      const match = await withProcessingStage(
        "catalogue_retrieval_embedding_and_reranking",
        () =>
          matchItem(
            {
              requestedName,
              quantity: item.quantity,
              unit: item.unit,
              brand: item.brand,
              packSize: item.packSize,
              intent: "PLACE_ORDER",
            },
            { messageId: message.messageId }
          )
      );
      item.candidates = match.candidates || [];
      item.candidateProductIds = (match.candidates || []).map(
        (candidate) => candidate.productId
      );
      item.matchStatus = match.status;
      item.matchReason = match.reason || null;
      item.matchMethod = match.method || null;
      item.searchIndexIssue = Boolean(match.searchIndexIssue);
      item.matchCheckedAt = new Date();

      if (match.status === "UNAVAILABLE") {
        // The product exists but cannot be ordered now: say so and carry on
        // with the rest of the order.
        const productName = (match.candidates[0] && match.candidates[0].productName) || requestedName;
        items.splice(index, 1);
        index -= 1;
        conversation.pendingClarification = null;
        await withProcessingStage("unavailable_product_persistence", () => conversation.save());
        await sendAndSaveText(
          customer.whatsappPhone,
          `Sorry, ${productName} is not available for ordering right now.${items.length ? " I'll continue with the other items." : ""}`,
          customer,
          conversation,
          sendText
        );
        if (!items.length) {
          conversation.state = "EXTRACTING_ORDER";
          await conversation.save();
          return true;
        }
        continue;
      }

      if (match.status === "MISMATCH" && match.reason === "UNIT_MISMATCH" && match.candidates.length === 1) {
        // The right product, asked for in a unit it is not sold in: keep the
        // product and ask for the quantity in its own unit.
        const candidate = match.candidates[0];
        // Already on the order as another line: keep one line and ask for
        // the total, so the same product is never ordered twice by mistake.
        const sameProduct = items.findIndex(
          (other, otherIndex) =>
            otherIndex !== index && other.selectedProductId && String(other.selectedProductId) === String(candidate.productId)
        );
        if (sameProduct >= 0) {
          items.splice(index, 1);
          const target = sameProduct > index ? sameProduct - 1 : sameProduct;
          items[target].quantity = null;
          items[target].unit = candidate.unit;
          await requestClarification({
            customer,
            conversation,
            sendText,
            kind: "QUANTITY",
            itemIndex: target,
            text: `${candidate.productName} is sold per ${candidate.unit} and is already in your order. How many ${plural(candidate.unit)} do you need in total?`,
          });
          return true;
        }
        item.selectedProductId = candidate.productId;
        item.unit = candidate.unit;
        item.quantity = null;
        await requestClarification({
          customer,
          conversation,
          sendText,
          kind: "QUANTITY",
          itemIndex: index,
          text: `${candidate.productName} is sold per ${candidate.unit}. How many ${plural(candidate.unit)} do you need?`,
        });
        return true;
      }

      if (match.status === "NO_MATCH") {
        await requestClarification({
          customer,
          conversation,
          sendText,
          kind: "PRODUCT_NAME",
          itemIndex: index,
          text:
            retriedItemIndex === index
              ? `I still could not find "${requestedName}" in the catalogue. Please check the product name or provide its brand.`
              : `I could not find a catalogue product for "${requestedName}". Please provide a more specific product name or brand.`,
        });
        return true;
      }
      if (match.status === "AMBIGUOUS" || match.status === "MISMATCH") {
        await requestClarification({
          customer,
          conversation,
          sendText,
          kind: "PRODUCT_VARIANT",
          itemIndex: index,
          candidates: match.candidates,
          reason: match.reason,
          text: clarificationText(match, { requestedName, brand: item.brand, packSize: item.packSize }),
        });
        return true;
      }
      if (match.status !== "MATCHED") {
        throw new Error(`Unexpected product match status ${match.status}.`);
      }

      if (
        !match.candidates[0] ||
        String(match.candidates[0].productId) !== String(match.selectedProductId)
      ) {
        throw new Error("Matched product candidate is inconsistent.");
      }
      item.selectedProductId = match.selectedProductId;
      item.matchScore = match.candidates[0].score ?? null;
      if (!item.unit) item.unit = match.candidates[0].unit;

      // The same product requested twice (or re-stated while an order is
      // pending) updates the existing line instead of adding a duplicate.
      const earlierIndex = items.findIndex(
        (other, otherIndex) =>
          otherIndex < index &&
          other.selectedProductId &&
          String(other.selectedProductId) === String(item.selectedProductId)
      );
      if (earlierIndex >= 0) {
        const earlier = items[earlierIndex];
        if (hasValidQuantity(item)) earlier.quantity = Number(item.quantity);
        if (item.unit) earlier.unit = item.unit;
        if (item.brand) earlier.brand = item.brand;
        if (item.packSize !== null && item.packSize !== undefined) {
          earlier.packSize = item.packSize;
        }
        items.splice(index, 1);
        index -= 1;
        continue;
      }
    }

    if (!hasValidQuantity(item)) {
      await requestClarification({
        customer,
        conversation,
        sendText,
        kind: "QUANTITY",
        itemIndex: index,
        text: `How many ${item.unit || "units"} of "${item.requestedName}" do you need? Please reply with the quantity, for example 10.`,
      });
      return true;
    }
  }
  return false;
}

async function processMatchedDraftItems({
  customer,
  conversation,
  message,
  sendText,
  matchItem,
  retriedItemIndex = null,
  confirmed = false,
}) {
  const clarificationRequested = await resolveDraftItems({
    customer,
    conversation,
    message,
    sendText,
    matchItem,
    retriedItemIndex,
  });
  if (clarificationRequested) return;

  const originalMessage = conversation.originalMessageId
    ? await withProcessingStage("original_order_message_lookup", () =>
        Message.findById(conversation.originalMessageId)
      )
    : message;
  if (!originalMessage) {
    throw new Error("The original order message could not be found.");
  }

  const Product = require("../models/Product");
  for (let index = 0; index < conversation.draftItems.length; index += 1) {
    const item = conversation.draftItems[index];
    const product = await withProcessingStage("catalogue_product_validation", () =>
      Product.findById(item.selectedProductId)
    );
    if (!product || product.isActive !== true) {
      await sendAndSaveText(
        customer.whatsappPhone,
        "One of the selected products is no longer available. Please send the order again.",
        customer,
        conversation,
        sendText
      );
      return;
    }
    const availableStock = getProductStock(product);
    if (Number(item.quantity) > availableStock) {
      if (availableStock <= 0) {
        conversation.draftItems.splice(index, 1);
        conversation.pendingClarification = null;
        conversation.state = "EXTRACTING_ORDER";
        await withProcessingStage("stock_clarification_persistence", () =>
          conversation.save()
        );
        await sendAndSaveText(
          customer.whatsappPhone,
          `${product.name} is currently out of stock, so it was not added to your request.`,
          customer,
          conversation,
          sendText
        );
        if (conversation.draftItems.length > 0) {
          await processMatchedDraftItems({
            customer,
            conversation,
            message,
            sendText,
            matchItem,
            confirmed,
          });
        }
        return;
      }
      conversation.pendingClarification = {
        kind: "STOCK",
        itemIndex: index,
        requestedQuantity: Number(item.quantity),
        availableStock,
      };
      conversation.state = "STOCK_CHECK";
      await withProcessingStage("stock_clarification_persistence", () =>
        conversation.save()
      );
      await sendAndSaveText(
        customer.whatsappPhone,
        `Only ${availableStock} ${item.unit || product.unit} of ${product.name} are currently available. Would you like to order ${availableStock}? Reply yes, or send a smaller quantity.`,
        customer,
        conversation,
        sendText
      );
      return;
    }
  }

  if (conversation.confirmationRequired && !confirmed) {
    await withProcessingStage("order_confirmation_summary", () =>
      sendConfirmationSummary({ customer, conversation, sendText })
    );
    return;
  }

  conversation.pendingClarification = null;
  conversation.confirmationRequired = false;
  conversation.confirmationSource = null;
  await withProcessingStage("order_draft_persistence", () =>
    conversation.save()
  );
  const matchedItems = conversation.draftItems.map((item) => ({
    requestedName: item.requestedName,
    selectedProductId: item.selectedProductId,
    quantity: item.quantity,
    unit: item.unit,
    brand: item.brand,
    packSize: item.packSize,
  }));
  const pendingOrder = conversation.orderId
    ? await withProcessingStage("pending_order_lookup", () =>
        Order.findOne({
          _id: conversation.orderId,
          customerId: customer._id,
          status: {
            $in: ["PENDING_APPROVAL", "ON_HOLD", "NEEDS_CLARIFICATION"],
          },
        })
      )
    : null;
  const result = await withProcessingStage(
    pendingOrder ? "pending_order_update" : "stock_credit_validation_and_order_creation",
    () =>
      pendingOrder
        ? updatePendingOrder({
            orderId: pendingOrder._id,
            customer,
            conversation,
            matchedItems,
          }).then((order) => ({ order }))
        : createValidatedOrder({
            customer,
            conversation,
            originalMessage,
            matchedItems,
          })
  );
  conversation.orderId = result.order._id;
  await withProcessingStage("order_conversation_link_persistence", () =>
    conversation.save()
  );
  await withProcessingStage("customer_order_receipt", () =>
    sendOrderReceipt(result.order, customer, conversation, sendText)
  );
}

async function sendAndSaveText(
  phoneNumber,
  text,
  customer,
  conversation,
  sendText,
  afterSend
) {
  const response = await withProcessingStage("twilio_outbound", () =>
    sendText(phoneNumber, text)
  );
  const messageId =
    response &&
    Array.isArray(response.messages) &&
    response.messages[0] &&
    response.messages[0].id;

  if (typeof messageId !== "string" || !messageId) {
    throw new Error("WhatsApp API response did not contain a message ID.");
  }

  if (afterSend) {
    await withProcessingStage("outbound_status_persistence", () =>
      afterSend(messageId)
    );
  }

  await withProcessingStage("outbound_message_persistence", () =>
    Message.create({
      messageId,
      provider: conversation && conversation.provider ? conversation.provider : "META",
      direction: "OUTBOUND",
      recipientPhone: phoneNumber,
      type: "text",
      text,
      phoneNumberId:
        conversation && conversation.provider === "TWILIO"
          ? null
          : process.env.WHATSAPP_PHONE_NUMBER_ID || null,
      deliveryStatus: "accepted",
      processingStatus: "PROCESSED",
      customerId: customer._id,
      conversationId: conversation ? conversation._id : null,
    })
  );
  return messageId;
}

function getCustomerName(message) {
  if (message.type !== "text" || typeof message.text !== "string") {
    return null;
  }

  const name = message.text.trim().replace(/\s+/g, " ");
  const normalized = name.toLowerCase();
  if (
    ["hi", "hello", "hey", "ok", "okay", "yes", "no", "thanks"].includes(
      normalized
    ) ||
    /\b(i need|i want|please order|buy|order)\b/i.test(name)
  ) {
    return null;
  }
  return /^[\p{L}\p{M}][\p{L}\p{M}\s.'’-]{1,99}$/u.test(name)
    ? name
    : null;
}

function isRegistered(customer) {
  return ["REGISTERED", "COMPLETED"].includes(customer.registrationStatus);
}

async function ensureRegistrationConfirmation(
  customer,
  conversation,
  sendText
) {
  const text = `Thank you, ${customer.name}. Your details are saved; we will continue with your earlier request shortly.`;
  const alreadySent = await Message.exists({
    conversationId: conversation._id,
    direction: "OUTBOUND",
    text,
  });
  if (!alreadySent) {
    await sendAndSaveText(
      customer.whatsappPhone,
      text,
      customer,
      conversation,
      sendText
    );
  }
}

function formatOrderReceipt(order) {
  const currency = order.currency || "INR";
  const money = (amount) => `${currency} ${Number(amount).toFixed(2)}`;
  const lines = [
    `Order request ${order.orderNumber} received:`,
    ...order.items.map(
      (item) =>
        `- ${item.productName}: ${item.quantity} ${item.unit} x ${money(item.unitPrice)} = ${money(item.subtotal)}`
    ),
    `Total: ${money(order.totalAmount)}`,
  ];

  if (order.status === "ON_HOLD") {
    const creditStatus = order.creditValidation?.status;
    if (creditStatus === "INSUFFICIENT") {
      lines.push(
        `Reason: Total ${money(order.totalAmount)} exceeds available credit ${money(order.creditValidation.availableCredit)}.`
      );
    } else if (creditStatus === "NOT_ENABLED") {
      lines.push("Reason: Credit is not enabled for your account, so this order needs an administrator's review for payment.");
    } else if (creditStatus === "ACCOUNT_RESTRICTED") {
      lines.push("Reason: Your account is currently restricted, so this order needs an administrator's review.");
    }
    lines.push(
      `Status: On hold for review${order.approval?.heldReason ? ` (${order.approval.heldReason})` : ""}. This request is not approved or confirmed.`
    );
  } else if (order.status === "NEEDS_CLARIFICATION") {
    lines.push(
      "Status: Awaiting stock clarification. This request is not approved or confirmed."
    );
  } else {
    lines.push(
      "Status: Pending admin approval. This is an order request, not a confirmed order."
    );
  }
  return lines.join("\n");
}

async function sendOrderReceipt(order, customer, conversation, sendText) {
  const claimed = await Order.findOneAndUpdate(
    {
      _id: order._id,
      customerReceiptStatus: { $in: ["PENDING", "FAILED"] },
    },
    { $set: { customerReceiptStatus: "SENDING" } },
    { new: true }
  );
  if (!claimed) return false;

  let providerAccepted = false;
  try {
    await sendAndSaveText(
      customer.whatsappPhone,
      formatOrderReceipt(claimed),
      customer,
      conversation,
      sendText,
      async (messageId) => {
        providerAccepted = true;
        const markedSent = await Order.findOneAndUpdate(
          { _id: claimed._id, customerReceiptStatus: "SENDING" },
          {
            $set: {
              customerReceiptStatus: "SENT",
              customerReceiptMessageId: messageId,
            },
          },
          { new: true }
        );
        if (!markedSent) {
          throw new Error("Unable to record the order receipt notification.");
        }
      }
    );
    return true;
  } catch (error) {
    if (!providerAccepted) {
      await Order.updateOne(
        { _id: claimed._id, customerReceiptStatus: "SENDING" },
        { $set: { customerReceiptStatus: "FAILED" } }
      );
    }
    throw error;
  }
}

// Text the order pipeline reads: the typed text or caption plus any text
// read from attached media (OCR, voice transcript, PDF).
function messageInputText(message) {
  return [message.text, message.extractedText]
    .filter((part) => typeof part === "string" && part.trim())
    .join("\n")
    .trim();
}

function hasOrderText(message) {
  return (
    message.type === "text" ||
    (message.provider === "TWILIO" && Boolean(messageInputText(message)))
  );
}

async function getConversationContext(conversation, currentMessage) {
  const history = await Message.find({
    conversationId: conversation._id,
    _id: { $ne: currentMessage._id },
    direction: { $in: ["INBOUND", "OUTBOUND"] },
  })
    .sort({ createdAt: -1 })
    .limit(8)
    .select("direction text extractedText")
    .lean();
  return history
    .reverse()
    .map((entry) => ({
      role: entry.direction === "INBOUND" ? "customer" : "assistant",
      content: messageInputText(entry).slice(0, 2000),
    }))
    .filter((entry) => entry.content.trim());
}

function collectNumbers(value) {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  return new Set(
    (serialized.match(/\b\d[\d,]*(?:\.\d+)?\b/g) || []).map((number) =>
      number.replace(/,/g, "")
    )
  );
}

function usesOnlyVerifiedNumbers(reply, facts) {
  const verifiedNumbers = collectNumbers(facts);
  return [...collectNumbers(reply)].every((number) =>
    verifiedNumbers.has(number)
  );
}

function containsUnsupportedBusinessClaims(reply, intent, facts) {
  const normalized = String(reply || "").toLowerCase();
  if (facts.order) {
    const status = String(facts.order.status || "").toUpperCase();
    if (
      intent === "CANCEL" &&
      status !== "CANCELLED" &&
      /\b(cancelled|canceled|cancellation complete|successfully cancelled)\b/.test(
        normalized
      )
    ) {
      return true;
    }
    if (
      !["APPROVED", "FULFILLED"].includes(status) &&
      /\b(approved|confirmed)\b/.test(normalized)
    ) {
      return true;
    }
    if (status !== "REJECTED" && /\brejected\b/.test(normalized)) {
      return true;
    }
  }

  for (const product of facts.products || []) {
    const hasStock = Object.prototype.hasOwnProperty.call(product, "stock");
    const mentionsStock =
      /\b(stock|in stock|out of stock|available|availability)\b/.test(
        normalized
      );
    if (
      mentionsStock &&
      (!hasStock ||
        (product.stock <= 0 &&
          /\b(in stock|available)\b/.test(normalized)) ||
        (product.stock > 0 && /\bout of stock\b/.test(normalized)))
    ) {
      return true;
    }
    if (
      product.price === null &&
      /\b(price|cost)\b|\b(inr|rs\.?)\b|₹/.test(normalized)
    ) {
      return true;
    }
  }
  return false;
}

function fallbackGroundedReply(intent, facts) {
  if (intent === "CHECK_CREDIT" && facts.credit) {
    const { creditLimit, outstandingBalance, availableCredit } = facts.credit;
    return `Your credit limit is ${creditLimit}. Your outstanding balance is ${outstandingBalance}, leaving ${availableCredit} available credit.`;
  }
  if (facts.order) {
    if (intent === "CANCEL") {
      return `Cancellation for order ${facts.order.orderNumber} requires admin review. Its current status is ${facts.order.status}; it has not been cancelled.`;
    }
    return `Order ${facts.order.orderNumber} is currently ${facts.order.status}.`;
  }
  if (facts.orderLookup === "NOT_FOUND") {
    return "I could not find that order in your account. Please check the order number and send it again.";
  }
  if (Array.isArray(facts.products) && facts.products.length) {
    const lines = facts.products.map((product) => {
      const details = [product.name, product.productCode]
        .filter(Boolean)
        .join(" (")
        .concat(product.productCode ? ")" : "");
      const attributes = [];
      if (intent === "CHECK_STOCK") {
        attributes.push(`stock ${product.stock} ${product.unit}`);
      }
      if (intent === "INQUIRE") {
        attributes.push(`unit ${product.unit}`);
        if (product.price !== null) attributes.push(`price ${product.price}`);
        if (product.brand) attributes.push(`brand ${product.brand}`);
        if (product.packSize !== null) {
          attributes.push(`pack size ${product.packSize}`);
        }
      }
      return `${details}: ${attributes.join(", ")}.`;
    });
    return lines.join("\n");
  }
  if (intent === "CANCEL") {
    return "I cannot change an order's status automatically. Please provide the order number so an authorized admin can review your cancellation request.";
  }
  if (intent === "CHECK_CREDIT") {
    return "I could not verify your credit information right now. Please contact an administrator.";
  }
  return "Which catalogue product would you like me to check? Please include its name or brand.";
}

async function sendGroundedIntentReply({
  intent,
  language,
  question,
  facts,
  messageId,
  customer,
  conversation,
  sendText,
  dependencies,
}) {
  let reply = fallbackGroundedReply(intent, facts);
  const hasVerifiedFacts =
    Boolean(facts.credit || facts.order) ||
    (Array.isArray(facts.products) && facts.products.length > 0);
  if (hasVerifiedFacts) {
    try {
      const generate =
        dependencies.generateGroundedResponse || generateGroundedResponse;
      const generated = await generate({ intent, language, question, facts });
      if (
        !usesOnlyVerifiedNumbers(generated, facts) ||
        containsUnsupportedBusinessClaims(generated, intent, facts)
      ) {
        throw new Error("Generated response contained unverified claims.");
      }
      reply = generated;
    } catch (error) {
      console.warn(
        "Grounded response generation failed; using verified facts.",
        getErrorLogDetails(error, {
          stage: "grounded_response_generation",
          messageId,
          sensitiveValues: [question, customer.whatsappPhone],
        })
      );
    }
  }
  await sendAndSaveText(
    customer.whatsappPhone,
    reply,
    customer,
    conversation,
    sendText
  );
}

async function handleNonOrderIntent({
  extraction,
  message,
  customer,
  conversation,
  sendText,
  matchItem,
  dependencies,
}) {
  const { language } = extraction;
  let { intent } = extraction;
  const facts = {};

  // Account questions are answered from the sender's own records only; the
  // customer is the authenticated WhatsApp sender, never a model-supplied name.
  const hasProducts = (extraction.items || []).some((item) => item.requestedName);
  if (
    intent === "CHECK_ORDER_STATUS" ||
    (extraction.orderNumber && intent !== "CANCEL" && !hasProducts)
  ) {
    intent = "CHECK_ORDER_STATUS";
  }
  if (["CHECK_ORDER_STATUS", "CHECK_CREDIT", "CHECK_PAYMENT_DUE"].includes(intent)) {
    const accountDeps = dependencies.accountDeps || {};
    const reply =
      intent === "CHECK_ORDER_STATUS"
        ? await withProcessingStage("order_status_lookup", () =>
            resolveOrderStatusReply(
              {
                customer,
                orderNumber: extraction.orderNumber,
                text: messageInputText(message),
              },
              accountDeps
            )
          )
        : intent === "CHECK_CREDIT"
          ? await withProcessingStage("credit_account_lookup", () =>
              buildCreditReply(customer, accountDeps)
            )
          : await withProcessingStage("payment_due_lookup", () =>
              buildPaymentDueReply(customer, accountDeps)
            );
    await sendAndSaveText(
      customer.whatsappPhone,
      reply,
      customer,
      conversation,
      sendText
    );
    return;
  }

  if (intent === "CHECK_CREDIT") {
    const creditLimit = Number(customer.creditLimit || 0);
    const outstandingBalance = Number(customer.outstandingAmount || 0);
    facts.credit = {
      creditLimit,
      outstandingBalance,
      availableCredit: Math.max(0, creditLimit - outstandingBalance),
    };
  } else if (
    extraction.orderNumber ||
    (intent === "CANCEL" && conversation.orderId)
  ) {
    const orderFilter = {
      customerId: customer._id,
      ...(extraction.orderNumber
        ? { orderNumber: extraction.orderNumber }
        : { _id: conversation.orderId, conversationId: conversation._id }),
    };
    const order = await Order.findOne(orderFilter).lean();
    if (order) {
      facts.order = {
        orderNumber: order.orderNumber,
        status: order.status,
      };
    } else {
      facts.orderLookup = "NOT_FOUND";
    }
  } else if (intent === "INQUIRE" || intent === "CHECK_STOCK") {
    const Product = require("../models/Product");
    const products = [];
    for (const item of (extraction.items || []).slice(0, 3)) {
      const match = await withProcessingStage(
        "catalogue_retrieval_embedding_and_reranking",
        () =>
          matchItem(
            { ...item, intent },
            { messageId: message.messageId }
          )
      );
      if (match.status === "UNAVAILABLE") {
        await sendAndSaveText(
          customer.whatsappPhone,
          `Sorry, ${(match.candidates[0] && match.candidates[0].productName) || item.requestedName} is not available for ordering right now.`,
          customer,
          conversation,
          sendText
        );
        return;
      }
      if ((match.status === "AMBIGUOUS" || match.status === "MISMATCH") && (match.candidates || []).length) {
        const choices = formatChoices(match.candidates);
        await sendAndSaveText(
          customer.whatsappPhone,
          `Which product do you mean?\n${choices}`,
          customer,
          conversation,
          sendText
        );
        return;
      }
      if (match.status !== "MATCHED") continue;

      const product = await Product.findOne({
        _id: match.selectedProductId,
        isActive: true,
      }).select("+embedding +searchableText");
      if (!product || !matchesProductConstraints(item, product)) continue;
      const productFact = {
        name: product.name,
        productCode: product.productCode || product.sku || null,
        unit: product.unit,
      };
      if (intent === "CHECK_STOCK") {
        productFact.stock = getProductStock(product);
      } else {
        productFact.brand = product.brand || null;
        productFact.packSize = product.packSize ?? null;
        productFact.price = getProductPrice(product);
      }
      products.push(productFact);
    }
    if (products.length) facts.products = products;
  }

  if (
    (intent === "INQUIRE" || intent === "CHECK_STOCK") &&
    !facts.products &&
    extraction.items.length
  ) {
    facts.lookup = "No active catalogue product matched the supplied name and constraints.";
  }
  const question = messageInputText(message);
  await sendGroundedIntentReply({
    intent,
    language: language || customer.preferredLanguage || "English",
    question,
    facts,
    messageId: message.messageId,
    customer,
    conversation,
    sendText,
    dependencies,
  });
}

const KNOWN_UNIT_WORDS = new Set(
  [
    "box", "bag", "sack", "tin", "bottle", "pack", "packet", "piece", "pc",
    "carton", "can", "jar", "pouch", "roll", "kg", "case", "dozen",
  ].map(normalizeUnit)
);

const PASS_THROUGH_INTENTS = [
  "INQUIRE",
  "CHECK_STOCK",
  "CHECK_CREDIT",
  "CHECK_ORDER_STATUS",
  "CHECK_PAYMENT_DUE",
  "CANCEL",
];

function isOrderRequest(extraction) {
  return Boolean(
    extraction &&
      extraction.intent === "PLACE_ORDER" &&
      Array.isArray(extraction.items) &&
      extraction.items.length > 0
  );
}

async function tryExtractReply({ message, conversation, dependencies }) {
  try {
    const context = await (
      dependencies.getConversationContext || getConversationContext
    )(conversation, message);
    return await withProcessingStage("intent_extraction", () =>
      (dependencies.extractOrder || extractOrder)(messageInputText(message), context, {
        source: message.extractionSource || "text",
      })
    );
  } catch (error) {
    console.warn(
      "Clarification reply extraction failed; using the reply text as sent.",
      getErrorLogDetails(error, {
        stage: "clarification_reply_extraction",
        messageId: message.messageId,
        sensitiveValues: [message.text, message.extractedText, message.senderPhone],
      })
    );
    return null;
  }
}

const CONFIRM_WORDS = /^(confirm(ed)?|yes|ok(ay)?|proceed|place (the )?order|haan|ha|ji|avunu|sare|sari)[.! ]*$/i;
const SOURCE_LABEL = {
  image_ocr: "photo",
  image_vision: "photo",
  voice_transcript: "voice note",
  pdf_text: "PDF",
};
const CONFIRM_INSTRUCTIONS =
  'Reply CONFIRM to place this order request, or tell me what to change, for example "change rice to 25 bags", "remove sunflower oil" or "add 10 bags of toor dal".';

// Shows the matched catalogue products, current prices and a credit note,
// and waits for CONFIRM. Prices, stock and credit come only from MongoDB.
async function sendConfirmationSummary({ customer, conversation, sendText }) {
  const Product = require("../models/Product");
  const lines = [];
  let total = 0;
  for (const [index, item] of conversation.draftItems.entries()) {
    const product = await Product.findById(item.selectedProductId);
    const price = product ? getProductPrice(product) : null;
    const subtotal = price === null ? 0 : price * Number(item.quantity);
    total += subtotal;
    const unit = product ? product.unit : item.unit;
    lines.push(
      `${index + 1}. ${product ? product.name : item.requestedName}: ${item.quantity} ${unit}` +
        (price === null ? "" : ` x INR ${price.toFixed(2)} = INR ${subtotal.toFixed(2)}`)
    );
  }
  const label = SOURCE_LABEL[conversation.confirmationSource];
  const credit = evaluateOrderCredit(customer, total);
  const text = [
    label ? `From your ${label}, I understood your order as:` : "Please check your order:",
    ...lines,
    `Total: INR ${total.toFixed(2)}`,
    credit.status === "INSUFFICIENT"
      ? `Note: this is more than your available credit (INR ${credit.availableCredit.toFixed(2)}), so the order will be held for review.`
      : credit.status === "NOT_ENABLED"
        ? "Note: credit is not enabled for your account, so an administrator will arrange payment."
        : null,
    CONFIRM_INSTRUCTIONS,
  ]
    .filter(Boolean)
    .join("\n");
  conversation.pendingClarification = { kind: "CONFIRM_ORDER", itemIndex: null, candidates: [] };
  conversation.state = "AWAITING_CONFIRMATION";
  conversation.confirmationSummarySentAt = new Date();
  await conversation.save();
  await sendAndSaveText(customer.whatsappPhone, text, customer, conversation, sendText);
}

function normalizedName(value) {
  return String(value || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

async function handleConfirmationReply({
  text,
  message,
  customer,
  conversation,
  sendText,
  matchItem,
  dependencies,
}) {
  const reply = (replyText) =>
    sendAndSaveText(customer.whatsappPhone, replyText, customer, conversation, sendText);

  if (!conversation.draftItems.length) {
    conversation.pendingClarification = null;
    conversation.confirmationRequired = false;
    await conversation.save();
    return { handled: false };
  }
  if (CONFIRM_WORDS.test(text)) {
    conversation.pendingClarification = null;
    await conversation.save();
    await processMatchedDraftItems({
      customer,
      conversation,
      message,
      sendText,
      matchItem,
      confirmed: true,
    });
    return { handled: true };
  }
  if (/^(edit|change|no|wrong)[.! ]*$/i.test(text)) {
    await reply(`What should I change? ${CONFIRM_INSTRUCTIONS}`);
    return { handled: true };
  }

  let edit;
  try {
    edit = await withProcessingStage("order_edit", () =>
      (dependencies.editOrder || editOrder)(conversation.draftItems, text)
    );
  } catch (error) {
    console.warn(
      "Order edit failed:",
      getErrorLogDetails(error, {
        stage: "order_edit",
        messageId: message.messageId,
        sensitiveValues: [text, customer.whatsappPhone],
      })
    );
    await reply(`Sorry, I could not apply that change. ${CONFIRM_INSTRUCTIONS}`);
    return { handled: true };
  }
  if (!edit.understood) {
    await reply(`I did not understand that as a change to this order. ${CONFIRM_INSTRUCTIONS}`);
    return { handled: true };
  }

  const previous = conversation.draftItems.map(copyDraftItem);
  conversation.draftItems = edit.items.map((line) => {
    const source = Number.isInteger(line.sourceIndex) ? previous[line.sourceIndex] : null;
    const sameProduct =
      source && normalizedName(source.requestedName) === normalizedName(line.requestedName);
    if (sameProduct) {
      return {
        ...source,
        quantity: line.quantity ?? source.quantity,
        unit: line.unit || source.unit,
      };
    }
    return draftItemFromExtraction(line);
  });
  if (!conversation.draftItems.length) {
    conversation.pendingClarification = null;
    conversation.confirmationRequired = false;
    conversation.state = "EXTRACTING_ORDER";
    await conversation.save();
    await reply("I removed all the items. Send a new order whenever you are ready.");
    return { handled: true };
  }
  conversation.pendingClarification = null;
  await conversation.save();
  await processMatchedDraftItems({ customer, conversation, message, sendText, matchItem });
  return { handled: true };
}

// Applies a customer's reply to the clarification the bot asked for.
// Returns { handled: true } when the reply was consumed, or
// { handled: false, extraction? } when the message is really a new request
// (a complete order, an inquiry...) that the normal pipeline must process.
async function handlePendingClarification({
  message,
  customer,
  conversation,
  sendText,
  matchItem,
  dependencies,
}) {
  const pending = conversation.pendingClarification;
  const text = messageInputText(message);

  // Order-status and account questions always take priority over a stale
  // product clarification; the clarification itself stays open.
  if (detectAccountIntent(text)) return { handled: false };
  // A new photo, voice note or PDF is a new request; its items are merged
  // into the draft by the main pipeline.
  if (message.extractionSource) return { handled: false };

  if (pending.kind === "CONFIRM_ORDER") {
    return handleConfirmationReply({
      text,
      message,
      customer,
      conversation,
      sendText,
      matchItem,
      dependencies,
    });
  }
  const itemIndex = Number.isInteger(pending.itemIndex) ? pending.itemIndex : 0;
  const draftItem = conversation.draftItems[itemIndex];

  if (!draftItem && pending.kind !== "CONFIRM_ORDER") {
    // The draft this clarification referred to no longer exists.
    conversation.pendingClarification = null;
    await conversation.save();
    return { handled: false };
  }

  const reply = (replyText) =>
    sendAndSaveText(
      customer.whatsappPhone,
      replyText,
      customer,
      conversation,
      sendText
    );
  const proceed = async (options = {}) => {
    conversation.pendingClarification = null;
    conversation.state = "EXTRACTING_ORDER";
    await withProcessingStage("clarification_reply_persistence", () =>
      conversation.save()
    );
    await processMatchedDraftItems({
      customer,
      conversation,
      message,
      sendText,
      matchItem,
      ...options,
    });
    return { handled: true };
  };
  // The reply did not answer the question. It is either a new request or noise.
  const newRequestOrReprompt = async (promptText) => {
    const extraction = await tryExtractReply({
      message,
      conversation,
      dependencies,
    });
    if (
      extraction &&
      (isOrderRequest(extraction) ||
        PASS_THROUGH_INTENTS.includes(extraction.intent))
    ) {
      return { handled: false, extraction };
    }
    await reply(promptText);
    return { handled: true };
  };

  if (
    pending.kind === "PRODUCT_VARIANT" &&
    (!Array.isArray(pending.candidates) || pending.candidates.length === 0)
  ) {
    pending.kind = "PRODUCT_NAME";
  }

  if (pending.kind === "QUANTITY") {
    const simple = parseSimpleQuantityReply(text);
    if (!simple) {
      return newRequestOrReprompt(
        "Please reply with the quantity, for example 10."
      );
    }
    const unitWord =
      simple.unit && KNOWN_UNIT_WORDS.has(normalizeUnit(simple.unit))
        ? simple.unit
        : null;
    if (unitWord && draftItem.unit && !unitsMatch(unitWord, draftItem.unit)) {
      await reply(
        `"${draftItem.requestedName}" is sold per ${draftItem.unit}. Please reply with the quantity in ${draftItem.unit}, for example 10.`
      );
      return { handled: true };
    }
    draftItem.quantity = simple.quantity;
    if (!draftItem.unit && unitWord) draftItem.unit = unitWord;
    return proceed();
  }

  if (pending.kind === "PRODUCT_VARIANT") {
    const candidate = findCandidateReply(text, pending.candidates);
    if (!candidate) {
      return newRequestOrReprompt(
        "Please choose one of the listed product variants by replying with its number."
      );
    }
    // The customer chose this exact product, so attributes extracted earlier
    // (brand, pack size) no longer apply. A different unit means the
    // quantity must be asked again in the product's own unit.
    draftItem.selectedProductId = candidate.productId;
    draftItem.brand = null;
    draftItem.packSize = null;
    draftItem.matchStatus = "MATCHED";
    draftItem.matchReason = "CHOSEN_BY_CUSTOMER";
    draftItem.resolvedBy = "customer";
    if (candidate.unit && draftItem.unit && !unitsMatch(draftItem.unit, candidate.unit)) {
      draftItem.quantity = null;
    }
    if (candidate.unit) draftItem.unit = candidate.unit;
    return proceed();
  }

  if (pending.kind === "PRODUCT_NAME") {
    const extraction = await tryExtractReply({
      message,
      conversation,
      dependencies,
    });
    if (
      extraction &&
      extraction.intent === "PLACE_ORDER" &&
      extraction.items.length > 1
    ) {
      return { handled: false, extraction };
    }
    const refined =
      extraction &&
      extraction.intent === "PLACE_ORDER" &&
      extraction.items.length === 1
        ? extraction.items[0]
        : null;
    // Use the extracted product name when the reply is a sentence such as
    // "I need 20 bags of basmati rice"; otherwise use the text as typed.
    draftItem.requestedName = refined ? refined.requestedName : text;
    draftItem.brand = refined ? refined.brand || null : null;
    draftItem.packSize = refined ? refined.packSize ?? null : null;
    draftItem.unit = refined ? refined.unit || null : null;
    if (refined && Number(refined.quantity) > 0) {
      draftItem.quantity = Number(refined.quantity);
    }
    draftItem.selectedProductId = null;
    draftItem.candidates = [];
    draftItem.candidateProductIds = [];
    draftItem.matchScore = null;
    return proceed({ retriedItemIndex: itemIndex });
  }

  if (pending.kind === "STOCK") {
    const acceptedQuantity = stockResponseQuantity(
      text,
      pending.availableStock
    );
    if (acceptedQuantity === null) {
      return newRequestOrReprompt(
        "Please reply yes to accept the available quantity or send a smaller quantity."
      );
    }
    draftItem.quantity = acceptedQuantity;
    return proceed();
  }

  // Unknown clarification kind: do not trap the customer in it.
  conversation.pendingClarification = null;
  await conversation.save();
  return { handled: false };
}

async function handleIncomingCustomerMessage(
  message,
  sendText = sendWhatsAppText,
  dependencies = {}
) {
  const matchItem = dependencies.matchExtractedItem || matchExtractedItem;

  if (!message.senderPhone) {
    console.warn("Cannot identify a WhatsApp customer without a sender number.");
    return;
  }

  const { customer } = await withProcessingStage("customer_identification", () =>
    findOrCreateCustomer(message.senderPhone)
  );
  const isCancellation =
    hasOrderText(message) &&
    typeof message.text === "string" &&
    message.text.trim().toLowerCase() === "cancel";

  let activeConversationExpired = false;
  let activeConversation = await withProcessingStage(
    "conversation_retrieval",
    () =>
      Conversation.findOne({
        customerId: customer._id,
        status: "ACTIVE",
      })
  );
  if (
    activeConversation &&
    activeConversation.expiresAt &&
    activeConversation.expiresAt <= new Date()
  ) {
    activeConversation.status = "EXPIRED";
    activeConversation.state = "COMPLETED";
    await withProcessingStage("expired_conversation_update", () =>
      activeConversation.save()
    );
    activeConversation = null;
    activeConversationExpired = true;
  }

  if (isCancellation) {
    if (!activeConversation) {
      message.customerId = customer._id;
      await withProcessingStage("inbound_message_persistence", () =>
        message.save()
      );
      return;
    }

    await withProcessingStage("inbound_message_conversation_link", () =>
      attachMessageToConversation(
        message,
        customer,
        activeConversation
      )
    );
    if (activeConversation.orderId) {
      const order = await withProcessingStage("cancellation_order_lookup", () =>
        Order.findById(activeConversation.orderId)
      );
      if (!order) throw new Error("The conversation order could not be found.");
      await sendAndSaveText(
        customer.whatsappPhone,
        `Your cancellation request for order ${order.orderNumber} needs review by an authorized admin. Its current status is ${order.status}; it has not been cancelled.`,
        customer,
        activeConversation,
        sendText
      );
      return;
    }
    await sendAndSaveText(
      customer.whatsappPhone,
      CANCELLATION_REPLY,
      customer,
      activeConversation,
      sendText
    );
    activeConversation.state = "CANCELLED";
    activeConversation.status = "CANCELLED";
    await withProcessingStage("cancellation_conversation_persistence", () =>
      activeConversation.save()
    );
    if (customer.registrationStatus === "PENDING") {
      customer.currentStep = "ASK_NAME";
      await withProcessingStage("customer_registration_persistence", () =>
        customer.save()
      );
    }
    return;
  }

  const { conversation, expired } = await withProcessingStage(
    "conversation_retrieval_or_creation",
    () =>
      findOrCreateConversation(
        customer,
        message,
        activeConversationExpired
      )
  );
  if (message.provider === "TWILIO") {
    conversation.provider = "TWILIO";
    await withProcessingStage("conversation_provider_persistence", () =>
      conversation.save()
    );
  }
  await withProcessingStage("inbound_message_conversation_link", () =>
    attachMessageToConversation(message, customer, conversation)
  );

  if (isRegistered(customer)) {
    if (
      conversation.registrationCompletionMessageId &&
      String(conversation.registrationCompletionMessageId) ===
        String(message._id)
    ) {
      await ensureRegistrationConfirmation(
        customer,
        conversation,
        sendText
      );
      const originalMessage = conversation.originalMessageId
        ? await Message.findById(conversation.originalMessageId)
        : null;
      if (!originalMessage) {
        throw new Error("The original order message could not be found.");
      }
      await handleIncomingCustomerMessage(originalMessage, sendText, dependencies);
      return;
    }

    if (expired) {
      await sendAndSaveText(
        customer.whatsappPhone,
        EXPIRED_REPLY,
        customer,
        conversation,
        sendText
      );
    }

    if (
      conversation.originalMessageId &&
      String(conversation.originalMessageId) === String(message._id)
    ) {
      const existingOrder = await Order.findOne({
        conversationId: conversation._id,
        originalMessageId: message._id,
      });
      if (existingOrder) {
        await sendOrderReceipt(
          existingOrder,
          customer,
          conversation,
          sendText
        );
        return;
      }
    }

    if (hasOrderText(message)) {
      const inputText = messageInputText(message);
      try {
        let extraction = null;
        if (
          conversation.pendingClarification &&
          conversation.pendingClarification.kind
        ) {
          const outcome = await withProcessingStage(
            "pending_clarification_reply",
            () =>
              handlePendingClarification({
                message,
                customer,
                conversation,
                sendText,
                matchItem,
                dependencies,
              })
          );
          if (outcome.handled) return;
          extraction = outcome.extraction || null;
        }

        if (!extraction) {
          const context = await withProcessingStage("conversation_context", () =>
            (dependencies.getConversationContext || getConversationContext)(
              conversation,
              message
            )
          );
          let extractionError = null;
          try {
            extraction = await withProcessingStage("intent_extraction", () =>
              (dependencies.extractOrder || extractOrder)(inputText, context, {
                source: message.extractionSource || "text",
              })
            );
          } catch (error) {
            extractionError = error;
            // Account questions do not need the model: answer them from the
            // sender's own records using the deterministic classifier.
            const accountIntent = detectAccountIntent(inputText);
            if (accountIntent) {
              const numberMatch = /ORD-\d{4}-\d{3,}/i.exec(inputText);
              extraction = {
                intent: accountIntent,
                language: "English",
                items: [],
                needsClarification: false,
                orderNumber: numberMatch ? numberMatch[0].toUpperCase() : null,
              };
            }
          }
          if (!extraction) {
            console.warn(
              "WhatsApp intent extraction failed:",
              getErrorLogDetails(extractionError, {
                stage: "intent_extraction",
                messageId: message.messageId,
                sensitiveValues: [
                  message.text,
                  message.extractedText,
                  message.caption,
                  message.senderPhone,
                  message.recipientPhone,
                ],
              })
            );
            await sendAndSaveText(
              customer.whatsappPhone,
              "Sorry, I could not understand that request right now. Please rephrase it or try again shortly.",
              customer,
              conversation,
              sendText
            );
            return;
          }
        }

        if (extraction.intent !== "PLACE_ORDER") {
          const accountIntent = detectAccountIntent(inputText);
          if (
            accountIntent &&
            !["CHECK_ORDER_STATUS", "CHECK_CREDIT", "CHECK_PAYMENT_DUE"].includes(
              extraction.intent
            )
          ) {
            extraction = { ...extraction, intent: accountIntent };
          }
          await withProcessingStage(
            "grounded_response_and_catalogue_lookup",
            () =>
              handleNonOrderIntent({
                extraction,
                message,
                customer,
                conversation,
                sendText,
                matchItem,
                dependencies,
              })
          );
          return;
        }
        if (extraction.items.length === 0) {
          await sendAndSaveText(
            customer.whatsappPhone,
            "Please send the product names and quantities you would like to order.",
            customer,
            conversation,
            sendText
          );
          return;
        }

        // A pending order can be changed by later messages, so its resolved
        // lines carry over. Unresolved leftovers from an abandoned
        // clarification must not, or they would block the new request.
        const pendingOrder = conversation.orderId
          ? await withProcessingStage("pending_order_lookup", () =>
              Order.findOne({
                _id: conversation.orderId,
                customerId: customer._id,
                status: {
                  $in: [
                    "PENDING_APPROVAL",
                    "ON_HOLD",
                    "NEEDS_CLARIFICATION",
                  ],
                },
              }).lean()
            )
          : null;
        const keepDrafts = Boolean(pendingOrder) || conversation.confirmationRequired;
        const previousDrafts = keepDrafts
          ? (conversation.draftItems || [])
              .filter(
                (item) => item.selectedProductId && hasValidQuantity(item)
              )
              .map(copyDraftItem)
          : [];
        conversation.draftItems = [
          ...previousDrafts,
          ...extraction.items.map((extracted) =>
            draftItemFromExtraction({ ...extracted, sourceText: inputText.slice(0, 300) })
          ),
        ];
        conversation.pendingClarification = null;
        // Orders read from media always need the customer's confirmation.
        if (message.extractionSource || process.env.REQUIRE_TEXT_ORDER_CONFIRMATION === "1") {
          conversation.confirmationRequired = true;
          if (message.extractionSource) conversation.confirmationSource = message.extractionSource;
        }
        await withProcessingStage("order_draft_persistence", () =>
          conversation.save()
        );
        await withProcessingStage(
          "stock_credit_validation_and_order_persistence",
          () =>
            processMatchedDraftItems({
              customer,
              conversation,
              message,
              sendText,
              matchItem,
            })
        );
      } catch (error) {
        console.error(
          "WhatsApp order pipeline failed:",
          getErrorLogDetails(error, {
            stage: "order_pipeline",
            messageId: message.messageId,
            sensitiveValues: [
              message.text,
              message.extractedText,
              message.caption,
              message.senderPhone,
              message.recipientPhone,
              customer.whatsappPhone,
            ],
          })
        );
        throw error;
      }
    }
    return;
  }

  const isOriginalRequest =
    String(conversation.originalMessageId) === String(message._id);
  if (
    ["ASK_NAME", "WAITING_FOR_NAME"].includes(customer.currentStep) &&
    !isOriginalRequest
  ) {
    const customerName = getCustomerName(message);
    if (!customerName) {
      await sendAndSaveText(
        customer.whatsappPhone,
        "Please reply with a valid name using letters, spaces, apostrophes, or hyphens.",
        customer,
        conversation,
        sendText
      );
      return;
    }

    customer.name = customerName;
    customer.registrationStatus = "COMPLETED";
    customer.currentStep = "NORMAL";
    await customer.save();
    conversation.registrationCompletionMessageId = message._id;
    conversation.state = "EXTRACTING_ORDER";
    await conversation.save();
    await ensureRegistrationConfirmation(
      customer,
      conversation,
      sendText
    );

    const originalMessage = conversation.originalMessageId
      ? await Message.findById(conversation.originalMessageId)
      : null;
    if (!originalMessage || String(originalMessage._id) === String(message._id)) {
      throw new Error("The original order message could not be found.");
    }
    await handleIncomingCustomerMessage(originalMessage, sendText, dependencies);
    return;
  }

  if (
    isOriginalRequest &&
    ["ASK_NAME", "WAITING_FOR_NAME"].includes(customer.currentStep)
  ) {
    const promptAlreadySent = await Message.exists({
      conversationId: conversation._id,
      direction: "OUTBOUND",
      text: NAME_PROMPT,
    });
    if (promptAlreadySent) {
      return;
    }
  }

  customer.currentStep = "ASK_NAME";
  await customer.save();
  conversation.state = "WAITING_FOR_NAME";
  await conversation.save();
  await sendAndSaveText(
    customer.whatsappPhone,
    NAME_PROMPT,
    customer,
    conversation,
    sendText
  );
}

module.exports = { handleIncomingCustomerMessage, hasOrderText, messageInputText, processMatchedDraftItems };
