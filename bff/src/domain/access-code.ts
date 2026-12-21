// Access-code hash for `AUTH_MODE=code`: `pbkdf2-sha256$<iterations>$<salt-b64>$<hash-b64>`
// (as printed by `scripts/hash-access-code.mjs`), verified with WebCrypto PBKDF2-SHA-256.

import { decodeBase64, utf8 } from "./encoding.ts";

/** Workers cap PBKDF2 at 100000 iterations. */
export const MAX_ACCESS_CODE_ITERATIONS = 100_000;
const HASH_BYTES = 32;

export interface ParsedAccessCodeHash {
  readonly iterations: number;
  readonly salt: Uint8Array;
  readonly hash: Uint8Array;
}

/** The parsed hash, or `undefined` when `raw` is not exactly the expected format. */
export const parseAccessCodeHash = (raw: string): ParsedAccessCodeHash | undefined => {
  const parts = raw.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2-sha256") return undefined;
  const [, iterationsText = "", saltText = "", hashText = ""] = parts;
  if (!/^[1-9][0-9]{0,5}$/.test(iterationsText)) return undefined;
  const iterations = Number.parseInt(iterationsText, 10);
  if (iterations > MAX_ACCESS_CODE_ITERATIONS) return undefined;
  const salt = decodeBase64(saltText);
  const hash = decodeBase64(hashText);
  if (salt === undefined || salt.length === 0) return undefined;
  if (hash === undefined || hash.length !== HASH_BYTES) return undefined;
  return { iterations, salt, hash };
};

/** Whether `candidate` derives to the stored hash; the comparison does not return early. */
export const verifyAccessCode = async (
  parsed: ParsedAccessCodeHash,
  candidate: string,
): Promise<boolean> => {
  const material = await crypto.subtle.importKey(
    "raw",
    utf8(candidate) as BufferSource,
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const derived = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        hash: "SHA-256",
        salt: parsed.salt as BufferSource,
        iterations: parsed.iterations,
      },
      material,
      HASH_BYTES * 8,
    ),
  );
  let diff = derived.length ^ parsed.hash.length;
  for (let i = 0; i < HASH_BYTES; i++) diff |= (derived[i] ?? 0) ^ (parsed.hash[i] ?? 0);
  return diff === 0;
};
