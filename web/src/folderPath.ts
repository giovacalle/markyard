// Vault-relative folder path parsing, normalization, and validation.
// Rules match the spec for configurable folder settings (single-name or nested `A/B` paths).

/** Drive accepts longer titles, but common file systems stop at 255 UTF-8 bytes per segment. */
export const MAX_FOLDER_NAME_BYTES = 255;

const textEncoder = new TextEncoder();

export type FolderPathResult =
  | { ok: true; normalized: string; segments: string[] }
  | { ok: false; error: string };

export interface ParseFolderPathOptions {
  /** Allow an empty path (representing the vault root, e.g. the Daily notes folder). */
  allowEmpty?: boolean;
}

/**
 * Parses and validates a vault-relative folder path (such as `Templates` or `Meta/Templates`).
 *
 * Segments are split on `/` and individually trimmed; empty leading and trailing segments are
 * dropped. Invalid inputs (empty when not allowed, empty middle segments, `.` or `..` segments,
 * or any segment exceeding 255 UTF-8 bytes) return `{ ok: false, error }`.
 */
export function parseFolderPath(
  input: string,
  { allowEmpty = false }: ParseFolderPathOptions = {},
): FolderPathResult {
  const parts = input.split("/").map((part) => part.trim());
  let start = 0;
  let end = parts.length;
  while (start < end && parts[start] === "") {
    start += 1;
  }
  while (end > start && parts[end - 1] === "") {
    end -= 1;
  }

  const segments = parts.slice(start, end);
  if (segments.length === 0) {
    if (allowEmpty) {
      return { ok: true, normalized: "", segments: [] };
    }
    return { ok: false, error: "Enter a folder path." };
  }

  for (const segment of segments) {
    if (segment.length === 0) {
      return { ok: false, error: "A folder path cannot contain empty segments." };
    }
    if (segment === "." || segment === "..") {
      return { ok: false, error: "“.” and “..” are not valid folder names." };
    }
    if (textEncoder.encode(segment).length > MAX_FOLDER_NAME_BYTES) {
      return { ok: false, error: "A folder name can be at most 255 bytes long." };
    }
  }

  return { ok: true, normalized: segments.join("/"), segments };
}

/** Why `input` is not a valid vault-relative folder path, or `null` when it is. */
export function validateFolderPath(input: string, options?: ParseFolderPathOptions): string | null {
  const result = parseFolderPath(input, options);
  return result.ok ? null : result.error;
}

/** Normalized vault-relative folder path, or `null` when invalid. */
export function normalizeFolderPath(
  input: string,
  options?: ParseFolderPathOptions,
): string | null {
  const result = parseFolderPath(input, options);
  return result.ok ? result.normalized : null;
}

/** Splits a configured folder path into normalized segments, or `[]` when empty or invalid. */
export function folderPathSegments(input: string): string[] {
  const result = parseFolderPath(input, { allowEmpty: true });
  return result.ok ? result.segments : [];
}
