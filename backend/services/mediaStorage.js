// Private on-disk storage for downloaded customer media.
// Files are named by their SHA-256 hash, so a stored name never contains
// user input, and are readable only by the backend process user.
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");

const NAME_PATTERN = /^[a-f0-9]{64}\.[a-z0-9]{2,5}$/;

function storageDir() {
  return path.resolve(
    process.env.MEDIA_STORAGE_DIR || path.join(__dirname, "..", "storage", "media")
  );
}

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

async function saveMedia(buffer, extension) {
  const ext = String(extension || "bin").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 5) || "bin";
  const digest = sha256(buffer);
  const name = `${digest}.${ext}`;
  const dir = storageDir();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await fs.writeFile(path.join(dir, name), buffer, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (!error || error.code !== "EEXIST") throw error;
  }
  return { name, sha256: digest };
}

function resolveName(name) {
  if (!NAME_PATTERN.test(String(name || ""))) {
    throw new Error("Invalid stored media name.");
  }
  return path.join(storageDir(), name);
}

async function readMedia(name) {
  return fs.readFile(resolveName(name));
}

async function deleteMedia(name) {
  try {
    await fs.unlink(resolveName(name));
    return true;
  } catch (error) {
    if (error && error.code === "ENOENT") return false;
    throw error;
  }
}

module.exports = { storageDir, sha256, saveMedia, readMedia, deleteMedia };
