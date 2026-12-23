// String rules shared by every request decoder (ports of what Rust `str` and serde_json did).

/** Rust `char::is_whitespace` (Unicode `White_Space`). JS `trim` differs on U+0085 and U+FEFF. */
const isRustWhitespace = (code: number): boolean =>
  (code >= 0x09 && code <= 0x0d) ||
  code === 0x20 ||
  code === 0x85 ||
  code === 0xa0 ||
  code === 0x1680 ||
  (code >= 0x2000 && code <= 0x200a) ||
  code === 0x2028 ||
  code === 0x2029 ||
  code === 0x202f ||
  code === 0x205f ||
  code === 0x3000;

/** Rust `str::trim`. */
export const rustTrim = (s: string): string => {
  let start = 0;
  let end = s.length;
  while (start < end && isRustWhitespace(s.charCodeAt(start))) start++;
  while (end > start && isRustWhitespace(s.charCodeAt(end - 1))) end--;
  return s.slice(start, end);
};

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** A string serde_json would decode: it rejects `\uD800`-style escapes that stay unpaired. */
export const isRustString = (value: unknown): value is string =>
  typeof value === "string" && !LONE_SURROGATE.test(value);
