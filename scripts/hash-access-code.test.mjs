import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { parseAccessCodeHash, verifyAccessCode } from "../bff/src/domain/access-code.ts";

const script = fileURLToPath(new URL("./hash-access-code.mjs", import.meta.url));

const run = (input) => spawnSync(process.execPath, [script], { input, encoding: "utf8" });

const HASH_LINE = /^pbkdf2-sha256\$100000\$([A-Za-z0-9+/]+={0,2})\$([A-Za-z0-9+/]+={0,2})\n$/;

test("refuses a code shorter than 12 characters", () => {
  const result = run("abcdefghijk");
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /12/);
});

test("counts characters by code point and strips only one trailing newline", () => {
  // 11 code points (each emoji is 2 UTF-16 units) plus a newline: still too short.
  assert.notEqual(run("\u{1F600}".repeat(11) + "\n").status, 0);
  assert.notEqual(run("abcdefghijk\r\n").status, 0);
  assert.equal(run("abcdefghijk \n").status, 0);
});

test("prints pbkdf2-sha256 with 100000 iterations, a 16-byte salt and a 32-byte hash", () => {
  const result = run("abcdefghijkl");
  assert.equal(result.status, 0, result.stderr);
  const match = HASH_LINE.exec(result.stdout);
  assert.ok(match, result.stdout);
  assert.equal(Buffer.from(match[1], "base64").length, 16);
  assert.equal(Buffer.from(match[2], "base64").length, 32);
});

test("two runs use different salts", () => {
  const a = HASH_LINE.exec(run("abcdefghijkl").stdout);
  const b = HASH_LINE.exec(run("abcdefghijkl").stdout);
  assert.ok(a && b);
  assert.notEqual(a[1], b[1]);
});

test("round-trips through the BFF verifier", async () => {
  const code = "correct horse battery staple";
  const result = run(`${code}\n`);
  assert.equal(result.status, 0, result.stderr);
  const parsed = parseAccessCodeHash(result.stdout.trimEnd());
  assert.ok(parsed);
  assert.equal(await verifyAccessCode(parsed, code), true);
  assert.equal(await verifyAccessCode(parsed, `${code}\n`), false);
  assert.equal(await verifyAccessCode(parsed, "correct horse battery stapler"), false);
});
