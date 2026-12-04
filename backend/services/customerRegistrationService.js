const Customer = require("../models/Customer");
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const { normalizeWhatsAppPhone } = require("./phoneNumberService");
const { sendWhatsAppText } = require("./whatsappService");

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

async function sendAndSaveText(
  phoneNumber,
  text,
  customer,
  conversation,
  sendText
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

  await Message.create({
    messageId,
    direction: "OUTBOUND",
    recipientPhone: phoneNumber,
    type: "text",
    text,
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || null,
    deliveryStatus: "accepted",
    processingStatus: "PROCESSED",
    customerId: customer._id,
    conversationId: conversation ? conversation._id : null,
  });
}

function getCustomerName(message) {
  if (message.type !== "text" || typeof message.text !== "string") {
    return null;
  }

  const name = message.text.trim().replace(/\s+/g, " ");
  return name.length > 0 && name.length <= 100 ? name : null;
}

async function handleIncomingCustomerMessage(
  message,
  sendText = sendWhatsAppText
) {
  if (!message.senderPhone) {
    console.warn("Cannot identify a WhatsApp customer without a sender number.");
    return;
  }

  const { customer, created } = await findOrCreateCustomer(message.senderPhone);
  const isCancellation =
    message.type === "text" &&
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
  await attachMessageToConversation(message, customer, conversation);

  if (customer.registrationStatus === "REGISTERED") {
    if (expired) {
      await sendAndSaveText(
        customer.whatsappPhone,
        EXPIRED_REPLY,
        customer,
        conversation,
        sendText
      );
    }
    return;
  }

  const isOriginalRequest =
    String(conversation.originalMessageId) === String(message._id);
  if (
    !created &&
    customer.currentStep === "WAITING_FOR_NAME" &&
    !isOriginalRequest
  ) {
    const customerName = getCustomerName(message);
    if (customerName) {
      await sendAndSaveText(
        customer.whatsappPhone,
        `Thank you, ${customerName}. Your details are saved; we will continue with your earlier request shortly.`,
        customer,
        conversation,
        sendText
      );

      customer.name = customerName;
      customer.registrationStatus = "REGISTERED";
      customer.currentStep = "READY";
      await customer.save();
      conversation.state = "EXTRACTING_ORDER";
      await conversation.save();
      return;
    }
  }

  if (isOriginalRequest && customer.currentStep === "WAITING_FOR_NAME") {
    const promptAlreadySent = await Message.exists({
      conversationId: conversation._id,
      direction: "OUTBOUND",
      text: NAME_PROMPT,
    });
    if (promptAlreadySent) {
      return;
    }
  }

  customer.currentStep = "WAITING_FOR_NAME";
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

module.exports = { handleIncomingCustomerMessage };
