// Access-code hash: parse `pbkdf2-sha256$<iterations>$<salt-b64>$<hash-b64>` and verify a candidate.

import { describe, expect, it } from "vite-plus/test";

import { parseAccessCodeHash, verifyAccessCode } from "../src/domain/access-code.ts";
import { TEST_ACCESS_CODE, TEST_ACCESS_CODE_HASH } from "./support/harness.ts";

describe("access code hash", () => {
  it("parses the known vector", () => {
    const parsed = parseAccessCodeHash(TEST_ACCESS_CODE_HASH);
    expect(parsed?.iterations).toBe(1000);
    expect(parsed?.salt).toEqual(Uint8Array.from({ length: 16 }, (_, i) => i));
    expect(parsed?.hash.length).toBe(32);
  });

  it("verifies the right code and rejects a wrong one", async () => {
    const parsed = parseAccessCodeHash(TEST_ACCESS_CODE_HASH);
    if (parsed === undefined) throw new Error("vector did not parse");
    expect(await verifyAccessCode(parsed, TEST_ACCESS_CODE)).toBe(true);
    expect(await verifyAccessCode(parsed, "correct horse batterY")).toBe(false);
    expect(await verifyAccessCode(parsed, `${TEST_ACCESS_CODE} `)).toBe(false);
    expect(await verifyAccessCode(parsed, "")).toBe(false);
  });

  it("returns undefined for a malformed hash", () => {
    for (const bad of [
      "",
      "pbkdf2-sha256",
      "pbkdf2-sha256$1000$AAECAwQFBgcICQoLDA0ODw==",
      "pbkdf2-sha256$01x$AAECAwQFBgcICQoLDA0ODw==$AhaeZ02AwPxykuhhDI8XvhQN8GKvmqM+qF6qvs/98I0=",
      "pbkdf2-sha256$1000$AAECAwQFBgcICQoLDA0ODw$AhaeZ02AwPxykuhhDI8XvhQN8GKvmqM+qF6qvs/98I0=",
      "pbkdf2-sha256$1000$AAECAwQFBgcICQoLDA0ODw==$AhaeZ02AwPxykuhhDI8XvhQN8GKvmqM-qF6qvs_98I0=",
      ` ${TEST_ACCESS_CODE_HASH}`,
    ]) {
      expect(parseAccessCodeHash(bad), bad).toBeUndefined();
    }
  });
});
