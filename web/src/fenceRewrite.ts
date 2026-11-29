/** A fence as seen when it was rendered: raw-text offsets (opening to closing line) and its bytes. */
export interface FenceSnapshot {
  start: number;
  end: number;
  text: string;
}

const OPENING = /^(`{3,}|~{3,})[^\r\n]*\r?\n/;

/**
 * Offsets of the body (the bytes between the opening and closing fence lines) of the fence spanning
 * `text.slice(start, end)`, or `null` when it cannot be spliced byte-exactly: indented or nested in
 * a blockquote or list (its lines carry container prefixes), or unclosed.
 */
export function fenceBodyRange(
  text: string,
  start: number,
  end: number,
): { start: number; end: number } | null {
  if (start < 0 || end > text.length || start >= end) return null;
  const lineStart =
    start === 0 || text[start - 1] === "\n" || (start === 1 && text[0] === "\uFEFF");
  if (!lineStart) return null;
  const fence = text.slice(start, end);
  const opening = OPENING.exec(fence);
  if (opening === null) return null;
  const marker = opening[1];
  const closingStart = fence.lastIndexOf("\n") + 1;
  if (closingStart < opening[0].length) return null;
  const closing = /^(`+|~+)[ \t]*$/.exec(fence.slice(closingStart));
  if (closing === null || closing[1][0] !== marker[0] || closing[1].length < marker.length) {
    return null;
  }
  return { start: start + opening[0].length, end: start + closingStart };
}

/**
 * Replaces the body of `fence` in `text` with `nextSource` and returns the whole note, or `null`
 * when the fence changed since `fence` was taken (stale), cannot be spliced byte-exactly, or
 * `nextSource` would leave the closing fence line joined to the last body line.
 */
export function spliceFence(text: string, fence: FenceSnapshot, nextSource: string): string | null {
  if (text.slice(fence.start, fence.end) !== fence.text) return null;
  if (nextSource !== "" && !nextSource.endsWith("\n")) return null;
  const body = fenceBodyRange(text, fence.start, fence.end);
  if (body === null) return null;
  return text.slice(0, body.start) + nextSource + text.slice(body.end);
}
