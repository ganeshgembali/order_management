#!/usr/bin/env node
// Creates the ADMIN_PASSWORD_HASH value for the admin sign-in.
//
//   npm run hash-password
//
// The password is typed twice without being shown and is never printed or
// saved. Only the hash is printed. Copy the printed line into backend/.env
// locally, or into the Render environment settings.
//
// For automation, the password can be piped on stdin instead:
//   echo my-password | node scripts/hashAdminPassword.js --stdin
const readline = require("node:readline");
const { hashPassword } = require("../services/authService");

function askHidden(question) {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    const output = process.stderr;
    output.write(question);
    let value = "";
    input.setRawMode(true);
    input.resume();
    input.setEncoding("utf8");
    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === "\u0003") {
          cleanup();
          output.write("\n");
          reject(new Error("Cancelled."));
          return;
        }
        if (char === "\r" || char === "\n" || char === "\u0004") {
          cleanup();
          output.write("\n");
          resolve(value);
          return;
        }
        if (char === "\u0008" || char === "\u007f") {
          value = value.slice(0, -1);
        } else {
          value += char;
        }
      }
    };
    function cleanup() {
      input.removeListener("data", onData);
      input.setRawMode(false);
      input.pause();
    }
    input.on("data", onData);
  });
}

async function readStdin() {
  const lines = [];
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  for await (const line of rl) lines.push(line);
  return (lines[0] || "").replace(/\r$/, "");
}

async function main() {
  let password;
  if (process.argv.includes("--stdin") || !process.stdin.isTTY) {
    password = await readStdin();
  } else {
    password = await askHidden("New admin password: ");
    const again = await askHidden("Type it again: ");
    if (password !== again) throw new Error("The two passwords do not match. Nothing was created.");
  }
  if (password.length < 12) {
    throw new Error("Use at least 12 characters for the admin password.");
  }
  const hash = await hashPassword(password);
  process.stderr.write("\nAdd this line to the backend environment (it is not the password):\n\n");
  process.stdout.write(`ADMIN_PASSWORD_HASH=${hash}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});
