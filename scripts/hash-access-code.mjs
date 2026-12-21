#!/usr/bin/env node
// Prints the ACCESS_CODE_HASH for AUTH_MODE=code from an access code read on stdin:
//
//   printf '%s' '<code>' | pnpm -s hash-access-code
//
// One trailing "\n" or "\r\n" is stripped (so `echo` works); nothing else is trimmed. Codes shorter
// than 12 characters are refused. Output: pbkdf2-sha256$100000$<salt-b64>$<hash-b64>, with a random
// 16-byte salt (100000 is the Cloudflare Workers PBKDF2 iteration cap).

import { webcrypto } from "node:crypto";

const MIN_CHARS = 12;
const ITERATIONS = 100_000;

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const code = Buffer.concat(chunks)
  .toString("utf8")
  .replace(/\r?\n$/, "");

if ([...code].length < MIN_CHARS) {
  process.stderr.write(`hash-access-code: the code must be at least ${MIN_CHARS} characters\n`);
  process.exit(1);
}

const salt = webcrypto.getRandomValues(new Uint8Array(16));
const material = await webcrypto.subtle.importKey(
  "raw",
  new TextEncoder().encode(code),
  "PBKDF2",
  false,
  ["deriveBits"],
);
const hash = await webcrypto.subtle.deriveBits(
  { name: "PBKDF2", hash: "SHA-256", salt, iterations: ITERATIONS },
  material,
  256,
);
const b64 = (bytes) => Buffer.from(bytes).toString("base64");
process.stdout.write(`pbkdf2-sha256$${ITERATIONS}$${b64(salt)}$${b64(new Uint8Array(hash))}\n`);
