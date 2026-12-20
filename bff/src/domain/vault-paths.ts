// Pure path and ID rules for path-based vault backends (such as S3).
// IDs are unpadded base64url encodings of strict UTF-8 paths relative to `<prefix>/<email>/`,
// with `"root"` as the alias for the account root.

import { asciiLower, isValidId } from "./drive.ts";
import { base64UrlNoPad, decodeBase64UrlNoPad, utf8 } from "./encoding.ts";

/** Alias for the account's own root prefix (matches `MY_DRIVE` in the folder picker). */
export const ACCOUNT_ROOT_ID = "root";

/** Internal directory reserved for BFF probes and metadata; hidden from user listings and access. */
export const HIDDEN_DIR_NAME = ".markyard";

/** Soft-delete directory at the vault root; hidden from user listings, index, and direct access. */
export const TRASH_DIR_NAME = ".trash";

/** Whether a single path segment is a reserved hidden directory (`.markyard` or `.trash`). */
export const isHiddenSegment = (segment: string): boolean =>
  segment === HIDDEN_DIR_NAME || segment === TRASH_DIR_NAME;

/** Whether `s` contains any ASCII/C1 control character (`<= 0x1f` or `0x7f..0x9f`). */
export const hasControlChar = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return true;
  }
  return false;
};

/** Validates a single path segment (no empty, `.`, `..`, `/`, or control characters). */
export const isValidPathSegment = (segment: string): boolean =>
  segment !== "" &&
  segment !== "." &&
  segment !== ".." &&
  !segment.includes("/") &&
  !hasControlChar(segment);

/**
 * Validates the lowercased account email used as a single S3 prefix segment.
 * Fails closed (`undefined`) if it contains `/`, `\`, control characters, or is empty / `.` / `..`.
 */
export const accountEmailSegment = (email: string): string | undefined => {
  const lower = asciiLower(email.trim());
  if (!isValidPathSegment(lower) || lower.includes("\\")) return undefined;
  return lower;
};

/** Computes `<s3Prefix>/<lowercased email>/` (always ending with `/`), or `undefined` if unsafe. */
export const accountPrefix = (s3Prefix: string, email: string): string | undefined => {
  const segment = accountEmailSegment(email);
  if (segment === undefined) return undefined;
  return s3Prefix === "" ? `${segment}/` : `${s3Prefix}/${segment}/`;
};

/** Validates a relative path (no leading/trailing `/`, no empty/`.`/`..` segments, no control chars). */
export const isValidRelativePath = (relPath: string): boolean => {
  if (
    relPath === "" ||
    relPath.startsWith("/") ||
    relPath.endsWith("/") ||
    hasControlChar(relPath)
  ) {
    return false;
  }
  return relPath.split("/").every(isValidPathSegment);
};

/** Whether any path segment is an internal hidden directory (`.markyard` or `.trash`). */
export const isHiddenPath = (relPath: string): boolean => relPath.split("/").some(isHiddenSegment);

/**
 * Computes the destination path inside `.trash/` for `itemRelPath`, placed under `rootRelPath`
 * when the item lives inside it, or under the account root (`""`) otherwise.
 */
export const trashRelPath = (itemRelPath: string, rootRelPath: string): string => {
  if (rootRelPath !== "" && itemRelPath.startsWith(`${rootRelPath}/`)) {
    return `${rootRelPath}/${TRASH_DIR_NAME}/${itemRelPath.slice(rootRelPath.length + 1)}`;
  }
  return `${TRASH_DIR_NAME}/${itemRelPath}`;
};

const FNV1A_64_OFFSET = 0xcbf29ce484222325n;
const FNV1A_64_PRIME = 0x100000001b3n;

/**
 * Formats a derived `.trash/` collision slot `<baseName> <n>` from a hash, mapping the low 48 bits
 * to `n in [1, 2^48]` so `n` is a positive safe integer with no leading zero.
 */
export const trashSlotNameFromHash = (baseName: string, hash: bigint): string => {
  const n = BigInt.asUintN(48, hash) + 1n;
  return `${baseName} ${n}`;
};

/**
 * Deterministically derives a `.trash/` collision slot `<baseName> <n>` from the full folder
 * claim using 64-bit FNV-1a over UTF-8 bytes.
 */
export const claimedTrashFolderName = (baseName: string, claim: string): string => {
  let hash = FNV1A_64_OFFSET;
  for (const byte of utf8(claim)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * FNV1A_64_PRIME);
  }
  return trashSlotNameFromHash(baseName, hash);
};

/** Whether `candidate` is `baseName` or `<baseName> <positive integer>`. */
export const isValidTrashFolderName = (candidate: string, baseName: string): boolean => {
  if (candidate === baseName) return true;
  const prefix = `${baseName} `;
  return candidate.startsWith(prefix) && /^[1-9][0-9]*$/.test(candidate.slice(prefix.length));
};

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
const FOLDER_CLAIM_RE = /^([A-Za-z0-9_-]{8,64})\.([0-9a-f]{32})$/;

/** Validates a per-operation `Idempotency-Key` header. */
export const isValidIdempotencyKey = (value: string): boolean => IDEMPOTENCY_KEY_RE.test(value);

/** Parses a source-bound folder claim `<key>.<32-hex-source-hash>`, or returns `undefined`. */
const parseFolderClaim = (
  value: string,
): { readonly key: string; readonly sourceHash: string } | undefined => {
  const match = FOLDER_CLAIM_RE.exec(value);
  if (match === null) return undefined;
  return { key: match[1]!, sourceHash: match[2]! };
};

export interface FolderBatchCursor {
  readonly destRel: string;
  readonly processed: number;
  readonly claim: string;
  readonly key: string;
}

/** Encodes an opaque continuation cursor for a batched S3 folder operation. */
export const encodeFolderCursor = (destRel: string, processed: number, claim: string): string =>
  base64UrlNoPad(utf8(JSON.stringify({ d: destRel, p: processed, c: claim })));

/** Decodes and structurally validates a batched S3 folder continuation cursor. */
export const decodeFolderCursor = (raw: string): FolderBatchCursor | undefined => {
  if (raw === "" || raw.length > 4096) return undefined;
  const bytes = decodeBase64UrlNoPad(raw);
  if (bytes === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Fatal.decode(bytes));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const d = record["d"];
  const p = record["p"];
  const c = record["c"];
  if (typeof d !== "string" || !isValidRelativePath(d)) return undefined;
  if (typeof p !== "number" || !Number.isInteger(p) || p < 0) return undefined;
  if (typeof c !== "string") return undefined;
  const parsedClaim = parseFolderClaim(c);
  if (parsedClaim === undefined) return undefined;
  return { destRel: d, processed: p, claim: c, key: parsedClaim.key };
};

/** Encodes a validated relative path into its opaque base64url ID. */
export const encodeVaultPath = (relPath: string): string => base64UrlNoPad(utf8(relPath));

export type DecodedVaultId =
  | { readonly kind: "root" }
  | { readonly kind: "path"; readonly relPath: string };

const utf8Fatal = new TextDecoder("utf-8", { fatal: true });

/**
 * Decodes an opaque vault ID to either `{ kind: "root" }` or a validated relative path.
 * Any malformed, non-canonical, non-UTF-8, traversal, or control-character ID returns `undefined`.
 */
export const decodeVaultId = (id: string): DecodedVaultId | undefined => {
  if (id === ACCOUNT_ROOT_ID) return { kind: "root" };
  if (!isValidId(id)) return undefined;
  const bytes = decodeBase64UrlNoPad(id);
  if (bytes === undefined) return undefined;
  let relPath: string;
  try {
    relPath = utf8Fatal.decode(bytes);
  } catch {
    return undefined;
  }
  if (!isValidRelativePath(relPath)) return undefined;
  if (encodeVaultPath(relPath) !== id) return undefined;
  return { kind: "path", relPath };
};

/** Returns the parent relative path (`""` for top-level items directly under account root). */
export const parentRelPath = (relPath: string): string => {
  const slash = relPath.lastIndexOf("/");
  return slash === -1 ? "" : relPath.slice(0, slash);
};

/** Returns the parent ID (`"root"` for top-level items). */
export const parentIdOfRelPath = (relPath: string): string => {
  const parent = parentRelPath(relPath);
  return parent === "" ? ACCOUNT_ROOT_ID : encodeVaultPath(parent);
};

/** Returns the final segment of a relative path. */
export const baseNameOfRelPath = (relPath: string): string => {
  const slash = relPath.lastIndexOf("/");
  return slash === -1 ? relPath : relPath.slice(slash + 1);
};

/** Joins a parent relative path (`""` for account root) and a single child name. */
export const joinRelPath = (parentPath: string, name: string): string | undefined => {
  if (!isValidPathSegment(name)) return undefined;
  return parentPath === "" ? name : `${parentPath}/${name}`;
};
