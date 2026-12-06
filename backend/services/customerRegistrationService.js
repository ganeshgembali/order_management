const Customer = require("../models/Customer");
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const Order = require("../models/Order");
const { normalizeWhatsAppPhone } = require("./phoneNumberService");
const { sendWhatsAppText } = require("./whatsappService");
const { extractOrder } = require("./aiServiceClient");
const { matchExtractedItem } = require("./productMatchingService");
const { createValidatedOrder } = require("./orderService");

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
    ? await Message.findById(conversation.originalMessageId)
    : message;
  if (!originalMessage) {
    throw new Error("The original order message could not be found.");
  }

  const Product = require("../models/Product");
  for (let index = 0; index < conversation.draftItems.length; index += 1) {
    const item = conversation.draftItems[index];
    const product = await Product.findById(item.selectedProductId);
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
      await conversation.save();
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
  await conversation.save();
  const result = await createValidatedOrder({
    customer,
    conversation,
    originalMessage,
    matchedItems: conversation.draftItems.map((item) => ({
      selectedProductId: item.selectedProductId,
      quantity: item.quantity,
      unit: item.unit,
      brand: item.brand,
      packSize: item.packSize,
    })),
  });
  conversation.orderId = result.order._id;
  await conversation.save();
  await sendOrderReceipt(result.order, customer, conversation, sendText);
}

async function sendAndSaveText(
  phoneNumber,
  text,
  customer,
  conversation,
  sendText,
  afterSend
) {
  const response = await sendText(phoneNumber, text);
  const messageId =
    response &&
    Array.isArray(response.messages) &&
    response.messages[0] &&
    response.messages[0].id;

  if (typeof messageId !== "string" || !messageId) {
    throw new Error("WhatsApp API response did not contain a message ID.");
  }

  if (afterSend) {
    await afterSend(messageId);
  }

  await Message.create({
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
  });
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

  const { customer } = await findOrCreateCustomer(message.senderPhone);
  const isCancellation =
    hasOrderText(message) &&
    typeof message.text === "string" &&
    message.text.trim().toLowerCase() === "cancel";

  let activeConversationExpired = false;
  let activeConversation = await Conversation.findOne({
    customerId: customer._id,
    status: "ACTIVE",
  });
  if (
    activeConversation &&
    activeConversation.expiresAt &&
    activeConversation.expiresAt <= new Date()
  ) {
    activeConversation.status = "EXPIRED";
    activeConversation.state = "COMPLETED";
    await activeConversation.save();
    activeConversation = null;
    activeConversationExpired = true;
  }

  if (isCancellation) {
    if (!activeConversation) {
      message.customerId = customer._id;
      await message.save();
      return;
    }

    await attachMessageToConversation(
      message,
      customer,
      activeConversation
    );
    await sendAndSaveText(
      customer.whatsappPhone,
      CANCELLATION_REPLY,
      customer,
      activeConversation,
      sendText
    );
    activeConversation.state = "CANCELLED";
    activeConversation.status = "CANCELLED";
    await activeConversation.save();
    if (customer.registrationStatus === "PENDING") {
      customer.currentStep = "ASK_NAME";
      await customer.save();
    }
    return;
  }

  const { conversation, expired } = await findOrCreateConversation(
    customer,
    message,
    activeConversationExpired
  );
  if (message.provider === "TWILIO") {
    conversation.provider = "TWILIO";
    await conversation.save();
  }
  await attachMessageToConversation(message, customer, conversation);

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
          const match = await matchItem(draftItem);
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

        const match = await matchItem(draftItem);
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
        const extraction = await extract(message.text);
        if (
          extraction.intent !== "PLACE_ORDER" ||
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
        conversation.draftItems = extraction.items.map((item) => ({
          requestedName: item.requestedName,
          brand: item.brand || null,
          quantity: item.quantity,
          unit: item.unit,
          candidateProductIds: [],
          selectedProductId: null,
          matchScore: null,
          candidates: [],
          packSize: item.packSize ?? null,
        }));

        if (extraction.needsClarification) {
          const missing = extraction.items.find(
            (item) =>
              item.quantity === null ||
              item.quantity === undefined ||
              !item.requestedName
          );
          if (missing) {
            conversation.state = "PRODUCT_CLARIFICATION";
            conversation.pendingClarification = {
              kind: "QUANTITY",
              itemIndex: extraction.items.indexOf(missing),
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

        for (let index = 0; index < conversation.draftItems.length; index += 1) {
          const draftItem = conversation.draftItems[index];
          const match = await matchItem(draftItem);
          draftItem.candidates = match.candidates || [];
          draftItem.candidateProductIds = (
            match.candidates || []
          ).map((candidate) => candidate.productId);

          if (match.status === "NO_MATCH") {
            conversation.state = "PRODUCT_CLARIFICATION";
            conversation.pendingClarification = {
              kind: "PRODUCT_NAME",
              itemIndex: index,
              candidates: [],
            };
            await conversation.save();
            await sendAndSaveText(
              customer.whatsappPhone,
              `I could not find a catalogue product for "${draftItem.requestedName}". Please provide a more specific product name or brand.`,
              customer,
              conversation,
              sendText
            );
            return;
          }

          if (match.status === "AMBIGUOUS") {
            conversation.state = "PRODUCT_CLARIFICATION";
            conversation.pendingClarification = {
              kind: "PRODUCT_VARIANT",
              itemIndex: index,
              candidates: match.candidates,
            };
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
            match.candidates[0] ? match.candidates[0].score : null;
          if (!draftItem.unit && match.candidates[0]) {
            draftItem.unit = match.candidates[0].unit;
          }
          if (
            !match.candidates[0] ||
            match.candidates[0].productId.toString() !==
              match.selectedProductId.toString()
          ) {
            throw new Error("Matched product candidate is inconsistent.");
          }
        }

        await conversation.save();
        await processMatchedDraftItems({
          customer,
          conversation,
          message,
          sendText,
        });
      } catch (error) {
        console.error("WhatsApp order pipeline failed:", {
          messageId: message.messageId,
          error: error instanceof Error ? error.name : "UnknownError",
        });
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
