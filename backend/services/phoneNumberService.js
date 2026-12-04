function normalizeWhatsAppPhone(value) {
  if (typeof value !== "string") {
    return value;
  }

  const digits = value.replace(/\D/g, "");
  return digits ? `+${digits}` : value;
}

module.exports = { normalizeWhatsAppPhone };
