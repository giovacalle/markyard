// The attachments an open note shows, resolved like the preview renders them (ADR 0008).

import { findImageReferences, type ImageReference, type ImageResolver } from "./attachmentResolver";

/** One attachment an open note embeds as an image, deduplicated by file id. */
export interface AttachmentRef {
  id: string;
  /** Alt text of the first occurrence. */
  alt: string;
  /** How many times the note embeds it. */
  count: number;
}

/** A line left with only a list, task or quote marker. */
const EMPTY_BLOCK = /^[ \t]*(?:(?:[-*+]|\d+[.)])(?:[ \t]+\[[ xX]\])?|>)?[ \t]*$/;
/** Characters that attach to the previous word, so no space goes before them (not `![`). */
const CLOSING_PUNCTUATION = /^(?:[.,;:?)\]]|!(?!\[))/;

/** Image references in `markdown` that `resolve` maps to an attachment, with its id. */
function resolvedImages(
  markdown: string,
  resolve: ImageResolver,
): (ImageReference & { id: string })[] {
  return findImageReferences(markdown).flatMap((image) => {
    const resolution = resolve(image.ref);
    return resolution.status === "resolved" ? [{ ...image, id: resolution.id }] : [];
  });
}

/**
 * Attachments `markdown` embeds as images (Markdown images and `![[…]]` embeds, in any form
 * `resolve` understands), in first-occurrence order.
 */
export function extractAttachmentRefs(markdown: string, resolve: ImageResolver): AttachmentRef[] {
  const byId = new Map<string, AttachmentRef>();
  for (const { id, alt } of resolvedImages(markdown, resolve)) {
    const ref = byId.get(id);
    if (ref === undefined) {
      byId.set(id, { id, alt, count: 1 });
    } else {
      ref.count += 1;
    }
  }
  return [...byId.values()];
}

/** Splits `text` into lines that keep their own line ending. */
function splitLines(text: string): string[] {
  return text.length === 0 ? [] : text.split(/(?<=\n)/);
}

function lineBody(line: string): { body: string; ending: string } {
  const ending = /\r?\n$/.exec(line)?.[0] ?? "";
  return { body: line.slice(0, line.length - ending.length), ending };
}

/** Joins the text around a removed image, without leaving doubled or dangling spaces. */
function joinAround(left: string, right: string): string {
  const head = left.replace(/[ \t]+$/, "");
  const tail = right.replace(/^[ \t]+/, "");
  if (tail.length === 0) {
    return head;
  }
  if (head.trim().length === 0) {
    return left + tail;
  }
  return CLOSING_PUNCTUATION.test(tail) ? head + tail : `${head} ${tail}`;
}

/**
 * `markdown` without the image references `resolve` maps to attachment `id`. A line left empty is
 * dropped with the blank line it would leave doubled; other text, code and images stay as is.
 */
export function removeAttachmentRefs(markdown: string, id: string, resolve: ImageResolver): string {
  const targets = resolvedImages(markdown, resolve).filter((image) => image.id === id);
  if (targets.length === 0) {
    return markdown;
  }

  const lines = splitLines(markdown);
  const replaced = new Map<number, string | null>();
  let lineFrom = 0;
  for (const [index, line] of lines.entries()) {
    const { body, ending } = lineBody(line);
    const onLine = targets.filter(
      (image) => image.from >= lineFrom && image.from < lineFrom + body.length,
    );
    if (onLine.length > 0) {
      let next = body;
      for (const image of onLine.reverse()) {
        next = joinAround(next.slice(0, image.from - lineFrom), next.slice(image.to - lineFrom));
      }
      replaced.set(index, EMPTY_BLOCK.test(next) ? null : next + ending);
    }
    lineFrom += line.length;
  }

  const out: string[] = [];
  const isBlank = (line: string | undefined) => line !== undefined && line.trim().length === 0;
  let afterDrop = false;
  for (const [index, line] of lines.entries()) {
    const next = replaced.has(index) ? replaced.get(index) : line;
    if (next === null || next === undefined) {
      afterDrop = true;
      continue;
    }
    if (afterDrop && isBlank(next) && (out.length === 0 || isBlank(out.at(-1)))) {
      continue;
    }
    afterDrop = false;
    out.push(next);
  }
  if (afterDrop) {
    while (isBlank(out.at(-1))) {
      out.pop();
    }
    const last = out.at(-1);
    if (last !== undefined && !markdown.endsWith("\n")) {
      out[out.length - 1] = lineBody(last).body;
    }
  }
  return out.join("");
}
