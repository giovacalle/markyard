// Rules of `POST /api/folders/{id}/files` that need no I/O (port of Rust `core/src/create.rs`):
// the serde-equivalent decoding of the request body.

import { isRustString } from "./text.ts";

export interface CreateBody {
  readonly name: string;
  readonly content: string;
}

const utf8Strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Rust `serde_json::from_slice::<CreateBody>`: a JSON object with a string `name` and an optional
 * string `content` (unknown keys ignored), or the sequence form `[name]` / `[name, content]`.
 */
export const decodeCreateBody = (bytes: Uint8Array): CreateBody | undefined => {
  let value: unknown;
  try {
    value = JSON.parse(utf8Strict.decode(bytes));
  } catch {
    return undefined;
  }
  if (Array.isArray(value)) {
    if (value.length < 1 || value.length > 2) return undefined;
    const [name, content = ""] = value as Array<unknown>;
    return isRustString(name) && isRustString(content) ? { name, content } : undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const fields = value as Record<string, unknown>;
  const name = fields["name"];
  const content = Object.hasOwn(fields, "content") ? fields["content"] : "";
  return isRustString(name) && isRustString(content) ? { name, content } : undefined;
};
