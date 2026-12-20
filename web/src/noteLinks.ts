// Pure resolver and rewriter for standard Markdown relative links between notes (ADR 0008).
// Shares path normalization, destination formatting, and Markdown scanning with attachmentResolver.

import {
  findMarkdownDestinations,
  formatDestination,
  isExternalRef,
  normalizeSegments,
  relativeReference,
  safePercentDecode,
  sameSegments,
  unwrapAngleBrackets,
} from "./attachmentResolver";
import { maskInlineCode, sourceLines, type VaultNote } from "./wikilinks";

export type NoteLinkMatchStep = "note_relative" | "vault_root" | "unique_name";

export type NoteLinkResolution<T extends VaultNote = VaultNote> =
  | {
      readonly status: "resolved";
      readonly note: T;
      readonly step: NoteLinkMatchStep;
      readonly heading?: string;
    }
  | { readonly status: "unresolved"; readonly reason: "not_found" | "outside_vault" }
  | { readonly status: "not_a_note_link" };

export interface RewriteNoteLinksResult {
  readonly text: string;
  readonly count: number;
}

export interface RewriteIncomingNoteLinksOptions {
  readonly targetId: string;
  readonly docDir: readonly string[];
  readonly notesBefore: readonly VaultNote[];
  readonly notesAfter: readonly VaultNote[];
}

export interface RewriteOutgoingNoteLinksOptions {
  readonly noteId: string;
  readonly fromDir: readonly string[];
  readonly toDir: readonly string[];
  readonly notes: readonly VaultNote[];
}

const MARKDOWN_EXT = /\.md$/i;

function pickById<T extends VaultNote>(matches: readonly T[]): T {
  let best = matches[0];
  for (let i = 1; i < matches.length; i += 1) {
    if (matches[i].id < best.id) {
      best = matches[i];
    }
  }
  return best;
}

function matchNotePath<T extends VaultNote>(
  notes: readonly T[],
  segments: readonly string[],
): T | undefined {
  const targetExact = segments.join("/");
  const targetLower = targetExact.toLowerCase();
  const exactHits: T[] = [];
  const lowerHits: T[] = [];
  for (const note of notes) {
    const full = [...note.path, note.name].join("/");
    if (full === targetExact) {
      exactHits.push(note);
    } else if (full.toLowerCase() === targetLower) {
      lowerHits.push(note);
    }
  }
  if (exactHits.length > 0) {
    return pickById(exactHits);
  }
  if (lowerHits.length > 0) {
    return pickById(lowerHits);
  }
  return undefined;
}

function parseNoteHref(href: string): {
  readonly unwrapped: string;
  readonly pathPart: string;
  readonly rawSegments: readonly string[];
  readonly heading?: string;
} | null {
  const unwrapped = unwrapAngleBrackets(href);
  if (unwrapped.length === 0 || isExternalRef(unwrapped)) {
    return null;
  }
  const hashIdx = unwrapped.indexOf("#");
  const beforeHash = hashIdx === -1 ? unwrapped : unwrapped.slice(0, hashIdx);
  const rawFragment = hashIdx === -1 ? undefined : unwrapped.slice(hashIdx + 1);
  const queryIdx = beforeHash.indexOf("?");
  const pathPart = queryIdx === -1 ? beforeHash : beforeHash.slice(0, queryIdx);
  if (pathPart.length === 0) {
    return null;
  }
  const rawSegments = pathPart.split("/").map(safePercentDecode);
  const last = rawSegments[rawSegments.length - 1];
  if (last === undefined || !MARKDOWN_EXT.test(last)) {
    return null;
  }
  const decodedHeading =
    rawFragment === undefined ? undefined : safePercentDecode(rawFragment).trim();
  const heading =
    decodedHeading !== undefined && decodedHeading.length > 0 ? decodedHeading : undefined;
  return { unwrapped, pathPart, rawSegments, heading };
}

/**
 * Resolves a Markdown link href to a vault note: note-relative first, then vault-root, then a
 * unique note name across the vault (exact case before case-insensitive). External URLs, anchor-
 * only links, and non-`.md` paths return `not_a_note_link`. `..` past the vault root is unresolved
 * with no fallback.
 */
export function resolveNoteLink<T extends VaultNote>(
  href: string,
  notes: readonly T[],
  noteDir: readonly string[] | null = null,
): NoteLinkResolution<T> {
  const parsed = parseNoteHref(href);
  if (parsed === null) {
    return { status: "not_a_note_link" };
  }

  const { pathPart, rawSegments, heading } = parsed;
  const isRooted = pathPart.startsWith("/");

  let noteRelNorm: string[] | null = null;
  if (!isRooted && noteDir !== null) {
    const norm = normalizeSegments(noteDir, rawSegments);
    if (norm === "outside_vault") {
      return { status: "unresolved", reason: "outside_vault" };
    }
    noteRelNorm = norm;
  }
  const rootNorm = normalizeSegments([], rawSegments);
  if (isRooted && rootNorm === "outside_vault") {
    return { status: "unresolved", reason: "outside_vault" };
  }

  // Step 1: note-relative.
  if (noteRelNorm !== null && noteRelNorm.length > 0) {
    const hit = matchNotePath(notes, noteRelNorm);
    if (hit !== undefined) {
      return { status: "resolved", note: hit, step: "note_relative", heading };
    }
  }

  // Step 2: vault-root.
  if (rootNorm !== "outside_vault" && rootNorm.length > 0) {
    const hit = matchNotePath(notes, rootNorm);
    if (hit !== undefined) {
      return { status: "resolved", note: hit, step: "vault_root", heading };
    }
  }

  // Step 3: unique note name across the vault (exact case first, then case-insensitive).
  const fileName =
    (noteRelNorm !== null && noteRelNorm.length > 0
      ? noteRelNorm[noteRelNorm.length - 1]
      : undefined) ??
    (rootNorm !== "outside_vault" && rootNorm.length > 0
      ? rootNorm[rootNorm.length - 1]
      : undefined) ??
    rawSegments[rawSegments.length - 1];

  if (fileName !== undefined && fileName.length > 0) {
    const exactNameHits = notes.filter((note) => note.name === fileName);
    if (exactNameHits.length > 0) {
      if (exactNameHits.length === 1) {
        return { status: "resolved", note: exactNameHits[0], step: "unique_name", heading };
      }
    } else {
      const lower = fileName.toLowerCase();
      const lowerNameHits = notes.filter((note) => note.name.toLowerCase() === lower);
      if (lowerNameHits.length === 1) {
        return { status: "resolved", note: lowerNameHits[0], step: "unique_name", heading };
      }
    }
  }

  return { status: "unresolved", reason: "not_found" };
}

/** Whether `text` contains at least one non-`/`, non-external `.md` Markdown link outside code. */
export function hasRelativeNoteLink(text: string): boolean {
  if (!text.includes("](")) {
    return false;
  }
  for (const line of sourceLines(text)) {
    if (line.inFence || !line.text.includes("](")) {
      continue;
    }
    const masked = maskInlineCode(line.text);
    for (const dest of findMarkdownDestinations(masked, line.text, "link")) {
      const parsed = parseNoteHref(dest.rawDest);
      if (parsed !== null && !parsed.pathPart.startsWith("/")) {
        return true;
      }
    }
  }
  return false;
}

function applyReplacements(
  text: string,
  replacements: readonly { from: number; to: number; insert: string }[],
): RewriteNoteLinksResult {
  if (replacements.length === 0) {
    return { text, count: 0 };
  }
  let out = "";
  let cursor = 0;
  for (const edit of replacements) {
    out += text.slice(cursor, edit.from) + edit.insert;
    cursor = edit.to;
  }
  out += text.slice(cursor);
  return { text: out, count: replacements.length };
}

/**
 * Rewrites Markdown links inside another note (at `docDir`) that resolved to `targetId` under
 * `notesBefore`, pointing them at `targetId`'s location/name in `notesAfter`. Skips code blocks
 * and inline code, preserving link text, titles, query strings, fragments, and line endings.
 */
export function rewriteIncomingNoteLinks(
  text: string,
  { targetId, docDir, notesBefore, notesAfter }: RewriteIncomingNoteLinksOptions,
): RewriteNoteLinksResult {
  if (!text.includes("](")) {
    return { text, count: 0 };
  }
  const targetAfter = notesAfter.find((note) => note.id === targetId);
  if (targetAfter === undefined) {
    return { text, count: 0 };
  }
  const targetAfterSegments = [...targetAfter.path, targetAfter.name];
  const replacements: Array<{ from: number; to: number; insert: string }> = [];

  for (const line of sourceLines(text)) {
    if (line.inFence || !line.text.includes("](")) {
      continue;
    }
    const masked = maskInlineCode(line.text);
    for (const dest of findMarkdownDestinations(masked, line.text, "link")) {
      const before = resolveNoteLink(dest.rawDest, notesBefore, docDir);
      if (before.status !== "resolved" || before.note.id !== targetId) {
        continue;
      }
      const after = resolveNoteLink(dest.rawDest, notesAfter, docDir);
      const stillSameTarget = after.status === "resolved" && after.note.id === targetId;
      const brokeDirectPath =
        (before.step === "note_relative" || before.step === "vault_root") &&
        !(after.status === "resolved" && after.step === before.step && after.note.id === targetId);
      if (stillSameTarget && !brokeDirectPath) {
        continue;
      }

      const unwrapped = unwrapAngleBrackets(dest.rawDest);
      const cut = unwrapped.search(/[?#]/);
      const suffix = cut === -1 ? "" : unwrapped.slice(cut);
      const nextPath =
        (unwrapped.startsWith("/")
          ? `/${targetAfterSegments.join("/")}`
          : relativeReference(docDir, targetAfterSegments)) + suffix;
      const nextDest = formatDestination(nextPath);
      if (nextDest !== dest.rawDest) {
        replacements.push({
          from: line.from + dest.destStart,
          to: line.from + dest.destEnd,
          insert: nextDest,
        });
      }
    }
  }

  return applyReplacements(text, replacements);
}

/**
 * Rewrites non-`/` relative Markdown links inside `noteId` after it moves from `fromDir` to
 * `toDir` so every resolved link continues to resolve to the same note (and note-relative links
 * stay valid relative paths from `toDir`). Code blocks and inline code are skipped.
 */
export function rewriteOutgoingNoteLinks(
  text: string,
  { noteId, fromDir, toDir, notes }: RewriteOutgoingNoteLinksOptions,
): RewriteNoteLinksResult {
  if (sameSegments(fromDir, toDir) || !text.includes("](")) {
    return { text, count: 0 };
  }
  const notesBefore = notes.map((note) => (note.id === noteId ? { ...note, path: fromDir } : note));
  const notesAfter = notes.map((note) => (note.id === noteId ? { ...note, path: toDir } : note));
  const afterById = new Map(notesAfter.map((note) => [note.id, note]));

  const replacements: Array<{ from: number; to: number; insert: string }> = [];
  for (const line of sourceLines(text)) {
    if (line.inFence || !line.text.includes("](")) {
      continue;
    }
    const masked = maskInlineCode(line.text);
    for (const dest of findMarkdownDestinations(masked, line.text, "link")) {
      const unwrapped = unwrapAngleBrackets(dest.rawDest);
      if (unwrapped.length === 0 || unwrapped.startsWith("/") || isExternalRef(unwrapped)) {
        continue;
      }
      const before = resolveNoteLink(dest.rawDest, notesBefore, fromDir);
      if (before.status !== "resolved") {
        continue;
      }
      const after = resolveNoteLink(dest.rawDest, notesAfter, toDir);
      const stillSameTarget = after.status === "resolved" && after.note.id === before.note.id;
      const brokeNoteRelative =
        before.step === "note_relative" &&
        !(
          after.status === "resolved" &&
          after.step === "note_relative" &&
          after.note.id === before.note.id
        );
      if (stillSameTarget && !brokeNoteRelative) {
        continue;
      }
      const targetAfter = afterById.get(before.note.id);
      if (targetAfter === undefined) {
        continue;
      }
      const cut = unwrapped.search(/[?#]/);
      const suffix = cut === -1 ? "" : unwrapped.slice(cut);
      const nextPath = relativeReference(toDir, [...targetAfter.path, targetAfter.name]) + suffix;
      const nextDest = formatDestination(nextPath);
      if (nextDest !== dest.rawDest) {
        replacements.push({
          from: line.from + dest.destStart,
          to: line.from + dest.destEnd,
          insert: nextDest,
        });
      }
    }
  }

  return applyReplacements(text, replacements);
}
