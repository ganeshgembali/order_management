const Customer = require("../models/Customer");
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const Order = require("../models/Order");
const { normalizeWhatsAppPhone } = require("./phoneNumberService");
const { sendWhatsAppText } = require("./whatsappService");
const {
  extractOrder,
  generateGroundedResponse,
} = require("./aiServiceClient");
const {
  matchExtractedItem,
  matchesProductConstraints,
} = require("./productMatchingService");
const { getProductPrice, getProductStock } = require("./productService");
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

function findCandidateReply(reply, candidates) {
  const normalized = String(reply || "").toLowerCase();
  if (!normalized) return null;

  const byNumber = /^(\d+)[.)\s]/.exec(normalized);
  if (byNumber) {
    const index = Number(byNumber[1]) - 1;
    if (candidates[index]) return candidates[index];
  }

  const matches = candidates.filter((candidate) => {
    const name = String(candidate.productName || "").toLowerCase();
    const packSize =
      candidate.packSize === null || candidate.packSize === undefined
        ? ""
        : String(candidate.packSize).toLowerCase();
    return name.includes(normalized) || (packSize && normalized.includes(packSize));
  });
  return matches.length === 1 ? matches[0] : null;
}

function parseQuantityReply(text) {
  const match = /(\d+(?:\.\d+)?)/.exec(String(text || ""));
  if (!match) return null;
  const quantity = Number(match[1]);
  return quantity > 0 ? quantity : null;
}

function parseUnitReply(text) {
  const normalized = String(text || "").toLowerCase();
  const units = ["box", "tin", "bag", "bottle", "pack", "piece", "carton"];
  return units.find(
    (unit) => normalized.includes(unit) || normalized.includes(`${unit}s`)
  ) || null;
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
  };
}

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
  };
}

async function processMatchedDraftItems({
  customer,
  conversation,
  message,
  sendText,
}) {
  const unresolved = conversation.draftItems.find(
    (item) =>
      !item.selectedProductId ||
      !Number.isFinite(Number(item.quantity)) ||
      Number(item.quantity) <= 0
  );
  if (unresolved) {
    await sendAndSaveText(
      customer.whatsappPhone,
      "Please provide the missing product, quantity, or unit.",
      customer,
      conversation,
      sendText
    );
    return;
  }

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
    const availableStock = product.stock ?? product.stockQuantity ?? 0;
    if (Number(item.quantity) > availableStock) {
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
        `Only ${availableStock} ${item.unit || product.unit} are currently available. Would you like to order ${availableStock}?`,
        customer,
        conversation,
        sendText
      );
      return;
    }
  }

  conversation.pendingClarification = null;
  await withProcessingStage("order_draft_persistence", () =>
    conversation.save()
  );
  const matchedItems = conversation.draftItems.map((item) => ({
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
    if (order.creditValidation?.status === "INSUFFICIENT") {
      lines.push(
        `Reason: Total ${money(order.totalAmount)} exceeds available credit ${money(order.creditValidation.availableCredit)}.`
      );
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

function hasOrderText(message) {
  return (
    message.type === "text" ||
    (message.provider === "TWILIO" &&
      typeof message.text === "string" &&
      Boolean(message.text.trim()))
  );
}

async function getConversationContext(conversation, currentMessage) {
  const history = await Message.find({
    conversationId: conversation._id,
    _id: { $ne: currentMessage._id },
    direction: { $in: ["INBOUND", "OUTBOUND"] },
    type: "text",
  })
    .sort({ createdAt: -1 })
    .limit(8)
    .select("direction text")
    .lean();
  return history
    .reverse()
    .map((entry) => ({
      role: entry.direction === "INBOUND" ? "customer" : "assistant",
      content: String(entry.text || "").slice(0, 2000),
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
  const { intent, language } = extraction;
  const facts = {};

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
      if (match.status === "AMBIGUOUS") {
        const choices = (match.candidates || [])
          .map(
            (candidate, index) =>
              `${index + 1}. ${candidate.productName}`
          )
          .join("\n");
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
  const question = message.text || "";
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

async function handleIncomingCustomerMessage(
  message,
  sendText = sendWhatsAppText,
  dependencies = {}
) {
  const extract = dependencies.extractOrder || extractOrder;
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

    if (
      conversation.pendingClarification &&
      hasOrderText(message) &&
      typeof message.text === "string"
    ) {
      const pending = conversation.pendingClarification;
      if (pending.kind === "QUANTITY") {
        const itemIndex =
          Number.isInteger(pending.itemIndex) ? pending.itemIndex : 0;
        const quantity = parseQuantityReply(message.text);
        const unit = parseUnitReply(message.text);
        if (quantity === null) {
          await sendAndSaveText(
            customer.whatsappPhone,
            "Please reply with the quantity, for example 10 boxes.",
            customer,
            conversation,
            sendText
          );
          return;
        }
        if (!conversation.draftItems[itemIndex].unit && !unit) {
          await sendAndSaveText(
            customer.whatsappPhone,
            "Please also specify the unit, for example box, tin, bag, or piece.",
            customer,
            conversation,
            sendText
          );
          return;
        }
        conversation.draftItems[itemIndex].quantity = quantity;
        if (unit) conversation.draftItems[itemIndex].unit = unit;
        conversation.pendingClarification = null;
        conversation.state = "EXTRACTING_ORDER";

        for (let index = 0; index < conversation.draftItems.length; index += 1) {
          const draftItem = conversation.draftItems[index];
          if (draftItem.selectedProductId) continue;
          const match = await withProcessingStage(
            "catalogue_retrieval_embedding_and_reranking",
            () => matchItem(draftItem, { messageId: message.messageId })
          );
          draftItem.candidates = match.candidates || [];
          draftItem.candidateProductIds = (
            match.candidates || []
          ).map((candidate) => candidate.productId);
          if (match.status === "AMBIGUOUS") {
            conversation.pendingClarification = {
              kind: "PRODUCT_VARIANT",
              itemIndex: index,
              candidates: match.candidates,
            };
            conversation.state = "PRODUCT_CLARIFICATION";
            await conversation.save();
            const choices = match.candidates
              .map(
                (candidate, candidateIndex) =>
                  `${candidateIndex + 1}. ${candidate.productName}`
              )
              .join("\n");
            await sendAndSaveText(
              customer.whatsappPhone,
              `Which ${draftItem.requestedName} do you need?\n${choices}`,
              customer,
              conversation,
              sendText
            );
            return;
          }
          if (match.status === "MATCHED") {
            draftItem.selectedProductId = match.selectedProductId;
            draftItem.matchScore =
              match.candidates[0] ? match.candidates[0].score : null;
          }
        }
        await conversation.save();
        await processMatchedDraftItems({
          customer,
          conversation,
          message,
          sendText,
        });
        return;
      }

      if (
        pending.kind === "PRODUCT_VARIANT" &&
        (!Array.isArray(pending.candidates) || pending.candidates.length === 0)
      ) {
        pending.kind = "PRODUCT_NAME";
        conversation.pendingClarification = pending;
      }

      if (pending.kind === "PRODUCT_VARIANT") {
        const candidate = findCandidateReply(
          message.text,
          pending.candidates || []
        );
        if (!candidate) {
          await sendAndSaveText(
            customer.whatsappPhone,
            "Please choose one of the listed product variants.",
            customer,
            conversation,
            sendText
          );
          return;
        }
        const itemIndex =
          Number.isInteger(pending.itemIndex) ? pending.itemIndex : 0;
        conversation.draftItems[itemIndex].selectedProductId =
          candidate.productId;
        conversation.pendingClarification = null;
        conversation.state = "EXTRACTING_ORDER";
        await conversation.save();
        await processMatchedDraftItems({
          customer,
          conversation,
          message,
          sendText,
        });
        return;
      }

      if (pending.kind === "PRODUCT_NAME") {
        const itemIndex =
          Number.isInteger(pending.itemIndex) ? pending.itemIndex : 0;
        const draftItem = conversation.draftItems[itemIndex];
        if (!draftItem) {
          throw new Error("The product clarification item could not be found.");
        }

        draftItem.requestedName = message.text.trim();
        draftItem.brand = null;
        draftItem.packSize = null;
        draftItem.unit = null;
        draftItem.selectedProductId = null;
        draftItem.candidates = [];
        draftItem.candidateProductIds = [];
        draftItem.matchScore = null;

        const match = await withProcessingStage(
          "catalogue_retrieval_embedding_and_reranking",
          () => matchItem(draftItem, { messageId: message.messageId })
        );
        draftItem.candidates = match.candidates || [];
        draftItem.candidateProductIds = draftItem.candidates.map(
          (candidate) => candidate.productId
        );

        if (match.status === "NO_MATCH") {
          conversation.pendingClarification = {
            kind: "PRODUCT_NAME",
            itemIndex,
            candidates: [],
          };
          conversation.state = "PRODUCT_CLARIFICATION";
          await conversation.save();
          await sendAndSaveText(
            customer.whatsappPhone,
            `I still could not find "${draftItem.requestedName}" in the catalogue. Please check the product name or provide its brand.`,
            customer,
            conversation,
            sendText
          );
          return;
        }

        if (match.status === "AMBIGUOUS") {
          conversation.pendingClarification = {
            kind: "PRODUCT_VARIANT",
            itemIndex,
            candidates: match.candidates,
          };
          conversation.state = "PRODUCT_CLARIFICATION";
          await conversation.save();
          const choices = match.candidates
            .map(
              (candidate, candidateIndex) =>
                `${candidateIndex + 1}. ${candidate.productName}`
            )
            .join("\n");
          await sendAndSaveText(
            customer.whatsappPhone,
            `Which ${draftItem.requestedName} do you need?\n${choices}`,
            customer,
            conversation,
            sendText
          );
          return;
        }

        draftItem.selectedProductId = match.selectedProductId;
        draftItem.matchScore =
          draftItem.candidates[0] ? draftItem.candidates[0].score : null;
        if (!draftItem.unit && draftItem.candidates[0]) {
          draftItem.unit = draftItem.candidates[0].unit;
        }
        conversation.pendingClarification = null;
        conversation.state = "EXTRACTING_ORDER";
        await conversation.save();
        await processMatchedDraftItems({
          customer,
          conversation,
          message,
          sendText,
        });
        return;
      }

      if (pending.kind === "STOCK") {
        const acceptedQuantity = stockResponseQuantity(
          message.text,
          pending.availableStock
        );
        if (acceptedQuantity === null) {
          await sendAndSaveText(
            customer.whatsappPhone,
            "Please reply yes to accept the available quantity or provide a smaller quantity.",
            customer,
            conversation,
            sendText
          );
          return;
        }
        const itemIndex =
          Number.isInteger(pending.itemIndex) ? pending.itemIndex : 0;
        conversation.draftItems[itemIndex].quantity = acceptedQuantity;
        conversation.pendingClarification = null;
        await conversation.save();
        await processMatchedDraftItems({
          customer,
          conversation,
          message,
          sendText,
        });
        return;
      }
    }

    if (hasOrderText(message) && typeof message.text === "string") {
      try {
        const getContext =
          dependencies.getConversationContext || getConversationContext;
        const context = await withProcessingStage("conversation_context", () =>
          getContext(conversation, message)
        );
        let extraction;
        try {
          extraction = await withProcessingStage("intent_extraction", () =>
            extract(message.text, context)
          );
        } catch (error) {
          console.warn(
            "WhatsApp intent extraction failed:",
            getErrorLogDetails(error, {
              stage: "intent_extraction",
              messageId: message.messageId,
              sensitiveValues: [
                message.text,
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
        if (extraction.intent !== "PLACE_ORDER") {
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
        if (
          extraction.items.length === 0
        ) {
          await sendAndSaveText(
            customer.whatsappPhone,
            "Please send the product names and quantities you would like to order.",
            customer,
            conversation,
            sendText
          );
          return;
        }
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
        const previousDrafts = pendingOrder
          ? (conversation.draftItems || []).map(copyDraftItem)
          : [];
        const incomingDrafts = extraction.items.map(draftItemFromExtraction);
        conversation.draftItems = previousDrafts;

        if (extraction.needsClarification) {
          const missing = extraction.items.find(
            (item) =>
              item.quantity === null ||
              item.quantity === undefined ||
              !item.requestedName
          );
          if (missing) {
            const missingIndex = extraction.items.indexOf(missing);
            conversation.draftItems.push(incomingDrafts[missingIndex]);
            const itemIndex = previousDrafts.length;
            conversation.state = "PRODUCT_CLARIFICATION";
            conversation.pendingClarification = {
              kind: "QUANTITY",
              itemIndex,
              candidates: [],
            };
            conversation.clarificationPrompt =
              "Please provide the missing product name, quantity, or unit.";
            await conversation.save();
            await sendAndSaveText(
              customer.whatsappPhone,
              "Please provide the missing product name, quantity, or unit.",
              customer,
              conversation,
              sendText
            );
            return;
          }
        }

        for (const incomingItem of incomingDrafts) {
          const match = await withProcessingStage(
            "catalogue_retrieval_embedding_and_reranking",
            () =>
              matchItem(
                {
                  requestedName: incomingItem.requestedName,
                  quantity: incomingItem.quantity,
                  unit: incomingItem.unit,
                  brand: incomingItem.brand,
                  packSize: incomingItem.packSize,
                  intent: extraction.intent,
                },
                { messageId: message.messageId }
              )
          );
          incomingItem.candidates = match.candidates || [];
          incomingItem.candidateProductIds = (
            match.candidates || []
          ).map((candidate) => candidate.productId);

          if (match.status === "NO_MATCH") {
            conversation.draftItems.push(incomingItem);
            const index = conversation.draftItems.length - 1;
            conversation.state = "PRODUCT_CLARIFICATION";
            conversation.pendingClarification = {
              kind: "PRODUCT_NAME",
              itemIndex: index,
              candidates: [],
            };
            await withProcessingStage("product_clarification_persistence", () =>
              conversation.save()
            );
            await sendAndSaveText(
              customer.whatsappPhone,
              `I could not find a catalogue product for "${incomingItem.requestedName}". Please provide a more specific product name or brand.`,
              customer,
              conversation,
              sendText
            );
            return;
          }

          if (match.status === "AMBIGUOUS") {
            conversation.draftItems.push(incomingItem);
            const index = conversation.draftItems.length - 1;
            conversation.state = "PRODUCT_CLARIFICATION";
            conversation.pendingClarification = {
              kind: "PRODUCT_VARIANT",
              itemIndex: index,
              candidates: match.candidates,
            };
            await withProcessingStage("product_clarification_persistence", () =>
              conversation.save()
            );
            const choices = match.candidates
              .map(
                (candidate, candidateIndex) =>
                  `${candidateIndex + 1}. ${candidate.productName}`
              )
              .join("\n");
            await sendAndSaveText(
              customer.whatsappPhone,
              `Which ${incomingItem.requestedName} do you need?\n${choices}`,
              customer,
              conversation,
              sendText
            );
            return;
          }

          incomingItem.selectedProductId = match.selectedProductId;
          incomingItem.matchScore =
            match.candidates[0] ? match.candidates[0].score : null;
          if (!incomingItem.unit && match.candidates[0]) {
            incomingItem.unit = match.candidates[0].unit;
          }
          if (
            !match.candidates[0] ||
            match.candidates[0].productId.toString() !==
              match.selectedProductId.toString()
          ) {
            throw new Error("Matched product candidate is inconsistent.");
          }

          const existingIndex = conversation.draftItems.findIndex(
            (draft) =>
              draft.selectedProductId &&
              String(draft.selectedProductId) ===
                String(incomingItem.selectedProductId)
          );
          if (existingIndex >= 0) {
            const existingDraft = conversation.draftItems[existingIndex];
            existingDraft.quantity = incomingItem.quantity;
            if (incomingItem.unit) existingDraft.unit = incomingItem.unit;
            if (incomingItem.brand) existingDraft.brand = incomingItem.brand;
            if (incomingItem.packSize !== null) {
              existingDraft.packSize = incomingItem.packSize;
            }
          } else {
            conversation.draftItems.push(incomingItem);
          }
        }

        await withProcessingStage("order_draft_persistence", () =>
          conversation.save()
        );
        await withProcessingStage("stock_credit_validation_and_order_persistence", () =>
          processMatchedDraftItems({
            customer,
            conversation,
            message,
            sendText,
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

module.exports = { handleIncomingCustomerMessage, hasOrderText };
