// Pure attachment reference resolver, formatter, and move rewriter (ADR 0008).
// No React or DOM dependencies; shared by Editor live previews, Preview rendering, and move rewrites.

import type { VaultImageEntry, VaultIndex } from "./api";
import { attachmentUrl } from "./attachmentRefs";
import { folderPathSegments } from "./folderPath";
import { parseFrontmatter } from "./frontmatter";
import { maskInlineCode, parseWikilinks, sourceLines } from "./wikilinks";

export type AttachmentUnresolvedReason =
  | "not_found"
  | "outside_vault"
  | "index_truncated"
  | "index_unavailable";

export type AttachmentResolution =
  | { readonly status: "resolved"; readonly id: string; readonly src: string }
  | { readonly status: "unresolved"; readonly reason: AttachmentUnresolvedReason }
  | { readonly status: "pending" }
  | { readonly status: "external" };

export type ImageResolver = (ref: string) => AttachmentResolution;

export interface ResolveAttachmentOptions {
  readonly ref: string;
  readonly noteDir: readonly string[] | null;
  readonly index: VaultIndex | undefined;
  readonly indexUnavailable?: boolean;
  readonly attachmentsFolder: string;
}

export interface RewriteAttachmentOptions {
  readonly fromDir: readonly string[];
  readonly toDir: readonly string[];
  readonly index: VaultIndex;
  readonly attachmentsFolder: string;
}

export interface RewriteAttachmentResult {
  readonly text: string;
  readonly count: number;
}

type MatchStep = "legacy" | "note_relative" | "vault_root" | "attachments_folder" | "unique_name";

type InternalResolution =
  | {
      readonly status: "resolved";
      readonly id: string;
      readonly src: string;
      readonly step: MatchStep;
      readonly targetSegments?: readonly string[];
    }
  | { readonly status: "unresolved"; readonly reason: AttachmentUnresolvedReason }
  | { readonly status: "pending" }
  | { readonly status: "external" };

interface IndexedImage {
  readonly entry: VaultImageEntry;
  readonly segments: readonly string[];
}

interface PreparedImageIndex {
  readonly byExactPath: ReadonlyMap<string, readonly IndexedImage[]>;
  readonly byLowerPath: ReadonlyMap<string, readonly IndexedImage[]>;
  readonly byExactName: ReadonlyMap<string, readonly IndexedImage[]>;
  readonly byLowerName: ReadonlyMap<string, readonly IndexedImage[]>;
  readonly folderSegmentsById: ReadonlyMap<string, readonly string[]>;
  readonly byId: ReadonlyMap<string, IndexedImage>;
}

const preparedCache = new WeakMap<VaultIndex, PreparedImageIndex>();

/** Builds folder-path chains and image lookup maps once per `VaultIndex` reference. */
function prepareIndex(index: VaultIndex): PreparedImageIndex {
  const cached = preparedCache.get(index);
  if (cached !== undefined) {
    return cached;
  }

  const folderById = new Map(index.folders.map((folder) => [folder.id, folder]));
  const folderSegmentsById = new Map<string, readonly string[]>([[index.rootId, []]]);

  const resolveFolder = (folderId: string): readonly string[] | null => {
    const existing = folderSegmentsById.get(folderId);
    if (existing !== undefined) {
      return existing;
    }
    const chain: string[] = [];
    const visiting = new Set<string>();
    let current = folderId;
    while (current !== index.rootId) {
      if (visiting.has(current)) {
        return null;
      }
      visiting.add(current);
      const cachedSegs = folderSegmentsById.get(current);
      if (cachedSegs !== undefined) {
        const full = [...cachedSegs, ...chain.reverse()];
        folderSegmentsById.set(folderId, full);
        return full;
      }
      const folder = folderById.get(current);
      if (folder === undefined) {
        return null;
      }
      chain.push(folder.name);
      current = folder.parentId;
    }
    const full = chain.reverse();
    folderSegmentsById.set(folderId, full);
    return full;
  };

  for (const folder of index.folders) {
    resolveFolder(folder.id);
  }

  const byExactPath = new Map<string, IndexedImage[]>();
  const byLowerPath = new Map<string, IndexedImage[]>();
  const byExactName = new Map<string, IndexedImage[]>();
  const byLowerName = new Map<string, IndexedImage[]>();
  const byId = new Map<string, IndexedImage>();

  const push = (map: Map<string, IndexedImage[]>, key: string, item: IndexedImage) => {
    const list = map.get(key);
    if (list === undefined) {
      map.set(key, [item]);
    } else {
      list.push(item);
    }
  };

  for (const entry of index.images ?? []) {
    const parentSegs = resolveFolder(entry.parentId);
    if (parentSegs === null) {
      continue;
    }
    const segments = [...parentSegs, entry.name];
    const item: IndexedImage = { entry, segments };
    const exactPath = segments.join("/");
    push(byExactPath, exactPath, item);
    push(byLowerPath, exactPath.toLowerCase(), item);
    push(byExactName, entry.name, item);
    push(byLowerName, entry.name.toLowerCase(), item);
    if (!byId.has(entry.id)) {
      byId.set(entry.id, item);
    }
  }

  const prepared: PreparedImageIndex = {
    byExactPath,
    byLowerPath,
    byExactName,
    byLowerName,
    folderSegmentsById,
    byId,
  };
  preparedCache.set(index, prepared);
  return prepared;
}

/** Folder segments from just below the vault root to the folder holding `id`, or `null`. */
export function indexFolderSegmentsOfNote(
  index: VaultIndex | undefined,
  fileId: string,
): readonly string[] | null {
  if (index === undefined) {
    return null;
  }
  const file = index.files.find((entry) => entry.id === fileId);
  if (file === undefined) {
    return null;
  }
  return prepareIndex(index).folderSegmentsById.get(file.parentId) ?? null;
}

/** Folder segments from just below the vault root to `folderId` itself, or `null`. */
export function indexFolderSegmentsOfFolder(
  index: VaultIndex | undefined,
  folderId: string,
): readonly string[] | null {
  if (index === undefined) {
    return null;
  }
  return prepareIndex(index).folderSegmentsById.get(folderId) ?? null;
}

/** Finds a folder id by vault-relative path segments in `index` (exact case, then case-insensitive). */
export function findFolderIdInIndex(
  index: VaultIndex,
  segments: readonly string[],
): string | undefined {
  if (segments.length === 0) {
    return index.rootId;
  }
  let parentId = index.rootId;
  for (const segment of segments) {
    const children = index.folders.filter((folder) => folder.parentId === parentId);
    const exact = children.find((folder) => folder.name === segment);
    const hit =
      exact ?? children.find((folder) => folder.name.toLowerCase() === segment.toLowerCase());
    if (hit === undefined) {
      return undefined;
    }
    parentId = hit.id;
  }
  return parentId;
}

/** Decodes valid UTF-8 `%XX` sequences while leaving malformed escapes and literal `%` intact. */
export function safePercentDecode(raw: string): string {
  if (!raw.includes("%")) {
    return raw;
  }
  return raw.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
    try {
      return decodeURIComponent(seq);
    } catch {
      return seq;
    }
  });
}

export function unwrapAngleBrackets(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("<") && trimmed.endsWith(">")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

const URL_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const LEGACY_ATTACHMENT = /^\/api\/files\/([^\s/?#)>"'\\]+)\/(blob|thumb)(?:[?#].*)?$/;

function matchLegacy(unwrapped: string): { id: string; src: string } | null {
  const match = LEGACY_ATTACHMENT.exec(unwrapped);
  if (match === null) {
    return null;
  }
  const rawId = match[1];
  if (rawId === "." || rawId === "..") {
    return null;
  }
  const id = safePercentDecode(rawId);
  if (id === "." || id === "..") {
    return null;
  }
  return { id, src: unwrapped };
}

export function isExternalRef(unwrapped: string): boolean {
  return unwrapped.startsWith("//") || unwrapped.startsWith("/\\") || URL_SCHEME.test(unwrapped);
}

export function normalizeSegments(
  base: readonly string[],
  relative: readonly string[],
): string[] | "outside_vault" {
  const stack = [...base];
  for (const segment of relative) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (stack.length === 0) {
        return "outside_vault";
      }
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack;
}

function createdTimeMs(entry: VaultImageEntry): number {
  if (entry.createdTime === undefined) {
    return Number.POSITIVE_INFINITY;
  }
  const ms = Date.parse(entry.createdTime);
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
}

function pickOldest(candidates: readonly IndexedImage[]): IndexedImage {
  let best = candidates[0];
  let bestMs = createdTimeMs(best.entry);
  for (let i = 1; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    const ms = createdTimeMs(candidate.entry);
    if (ms < bestMs || (ms === bestMs && candidate.entry.id < best.entry.id)) {
      best = candidate;
      bestMs = ms;
    }
  }
  return best;
}

function matchPath(
  prepared: PreparedImageIndex,
  segments: readonly string[],
): IndexedImage | undefined {
  const exact = segments.join("/");
  const exactHits = prepared.byExactPath.get(exact);
  if (exactHits !== undefined && exactHits.length > 0) {
    return pickOldest(exactHits);
  }
  const lowerHits = prepared.byLowerPath.get(exact.toLowerCase());
  if (lowerHits !== undefined && lowerHits.length > 0) {
    return pickOldest(lowerHits);
  }
  return undefined;
}

function lastFilename(rawSegments: readonly string[]): string | undefined {
  for (let i = rawSegments.length - 1; i >= 0; i -= 1) {
    const seg = rawSegments[i];
    if (seg === "" || seg === ".") {
      continue;
    }
    if (seg === "..") {
      return undefined;
    }
    return seg;
  }
  return undefined;
}

function resolveInternal({
  ref,
  noteDir,
  index,
  indexUnavailable,
  attachmentsFolder,
}: ResolveAttachmentOptions): InternalResolution {
  const unwrapped = unwrapAngleBrackets(ref);
  if (unwrapped.length === 0) {
    return { status: "unresolved", reason: "not_found" };
  }
  if (isExternalRef(unwrapped)) {
    return { status: "external" };
  }
  const legacy = matchLegacy(unwrapped);
  if (legacy !== null) {
    return { status: "resolved", id: legacy.id, src: legacy.src, step: "legacy" };
  }

  const cut = unwrapped.search(/[?#]/);
  const pathPart = cut === -1 ? unwrapped : unwrapped.slice(0, cut);
  if (pathPart.length === 0) {
    return { status: "unresolved", reason: "not_found" };
  }

  const isRooted = pathPart.startsWith("/");
  const rawSegments = pathPart.split("/").map(safePercentDecode);

  // Check `..` past vault root up front (even before the index arrives): no fallback is allowed.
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

  if (index === undefined) {
    return indexUnavailable
      ? { status: "unresolved", reason: "index_unavailable" }
      : { status: "pending" };
  }

  const prepared = prepareIndex(index);

  // Step 1: relative to the note's directory.
  if (noteRelNorm !== null && noteRelNorm.length > 0) {
    const hit = matchPath(prepared, noteRelNorm);
    if (hit !== undefined) {
      return {
        status: "resolved",
        id: hit.entry.id,
        src: attachmentUrl(hit.entry.id),
        step: "note_relative",
        targetSegments: hit.segments,
      };
    }
  }

  // Step 2: relative to the vault root.
  if (rootNorm !== "outside_vault" && rootNorm.length > 0) {
    const hit = matchPath(prepared, rootNorm);
    if (hit !== undefined) {
      return {
        status: "resolved",
        id: hit.entry.id,
        src: attachmentUrl(hit.entry.id),
        step: "vault_root",
        targetSegments: hit.segments,
      };
    }
  }

  const fileName =
    (noteRelNorm !== null && noteRelNorm.length > 0
      ? noteRelNorm[noteRelNorm.length - 1]
      : undefined) ??
    (rootNorm !== "outside_vault" && rootNorm.length > 0
      ? rootNorm[rootNorm.length - 1]
      : undefined) ??
    lastFilename(rawSegments);

  if (fileName !== undefined) {
    // Step 3: file name in the configured attachments folder.
    const attSegments = folderPathSegments(attachmentsFolder);
    if (attSegments.length > 0) {
      const hit = matchPath(prepared, [...attSegments, fileName]);
      if (hit !== undefined) {
        return {
          status: "resolved",
          id: hit.entry.id,
          src: attachmentUrl(hit.entry.id),
          step: "attachments_folder",
          targetSegments: hit.segments,
        };
      }
    }

    // Step 4: file name unique across the vault (exact case first, then case-insensitive).
    const exactNameHits = prepared.byExactName.get(fileName);
    if (exactNameHits !== undefined && exactNameHits.length > 0) {
      if (exactNameHits.length === 1) {
        const hit = exactNameHits[0];
        return {
          status: "resolved",
          id: hit.entry.id,
          src: attachmentUrl(hit.entry.id),
          step: "unique_name",
          targetSegments: hit.segments,
        };
      }
    } else {
      const lowerNameHits = prepared.byLowerName.get(fileName.toLowerCase());
      if (lowerNameHits !== undefined && lowerNameHits.length === 1) {
        const hit = lowerNameHits[0];
        return {
          status: "resolved",
          id: hit.entry.id,
          src: attachmentUrl(hit.entry.id),
          step: "unique_name",
          targetSegments: hit.segments,
        };
      }
    }
  }

  return {
    status: "unresolved",
    reason: index.truncated ? "index_truncated" : "not_found",
  };
}

/** Resolves an attachment reference from a note to its BFF blob/thumb URL or an unresolved state. */
export function resolveAttachmentRef(options: ResolveAttachmentOptions): AttachmentResolution {
  const result = resolveInternal(options);
  if (result.status === "resolved") {
    return { status: "resolved", id: result.id, src: result.src };
  }
  return result;
}

/** Escapes alt text for standard Markdown image syntax (`![alt](...)`). */
export function escapeAlt(text: string): string {
  return text.replace(/[\\[\]]/g, "\\$&").replace(/[\r\n]+/g, " ");
}

/** Formats a Markdown link destination, wrapping in `<...>` when it contains whitespace or parens. */
export function formatDestination(path: string): string {
  if (/[\s()<>]/.test(path)) {
    const safe = path.replace(/</g, "%3C").replace(/>/g, "%3E");
    return `<${safe}>`;
  }
  return path;
}

/** Formats a standard Markdown image reference (`![alt](path)` or `![alt](<path>)`). */
export function formatImageReference(alt: string, path: string): string {
  return `![${escapeAlt(alt)}](${formatDestination(path)})`;
}

/** Computes a relative path from `noteDir` to `targetSegments`, or a `/`-rooted path if `noteDir` is null. */
export function relativeReference(
  noteDir: readonly string[] | null,
  targetSegments: readonly string[],
): string {
  if (noteDir === null) {
    return `/${targetSegments.join("/")}`;
  }
  let common = 0;
  const maxCommon = Math.min(noteDir.length, Math.max(0, targetSegments.length - 1));
  while (common < maxCommon && noteDir[common] === targetSegments[common]) {
    common += 1;
  }
  const up = noteDir.length - common;
  const parts: string[] = [];
  for (let i = 0; i < up; i += 1) {
    parts.push("..");
  }
  for (let i = common; i < targetSegments.length; i += 1) {
    parts.push(targetSegments[i]);
  }
  return parts.join("/");
}

export interface ParsedMarkdownDestination {
  /** Index of the destination start inside the line. */
  readonly destStart: number;
  /** Index just past the destination end inside the line. */
  readonly destEnd: number;
  /** Raw destination text (including `<...>` if present). */
  readonly rawDest: string;
}

function isEscaped(line: string, index: number): boolean {
  let backslashes = 0;
  for (let k = index - 1; k >= 0 && line[k] === "\\"; k -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

/**
 * Finds every standard Markdown image (`![alt](dest)`) or non-image link (`[text](dest)`)
 * destination on one masked prose line.
 */
export function findMarkdownDestinations(
  maskedLine: string,
  rawLine: string,
  kind: "image" | "link",
): ParsedMarkdownDestination[] {
  const results: ParsedMarkdownDestination[] = [];
  let i = 0;
  while (i < maskedLine.length) {
    let bracket: number;
    if (kind === "image") {
      const bang = maskedLine.indexOf("![", i);
      if (bang === -1) {
        break;
      }
      if (isEscaped(maskedLine, bang)) {
        i = bang + 2;
        continue;
      }
      bracket = bang + 1;
    } else {
      bracket = maskedLine.indexOf("[", i);
      if (bracket === -1) {
        break;
      }
      if (
        isEscaped(maskedLine, bracket) ||
        (bracket > 0 && maskedLine[bracket - 1] === "!" && !isEscaped(maskedLine, bracket - 1))
      ) {
        i = bracket + 1;
        continue;
      }
    }

    // Scan label `[...]` honoring backslash escapes and balanced nested brackets.
    let j = bracket + 1;
    let bracketDepth = 1;
    while (j < maskedLine.length) {
      if (maskedLine[j] === "\\") {
        j += 2;
        continue;
      }
      if (maskedLine[j] === "[") {
        bracketDepth += 1;
      } else if (maskedLine[j] === "]") {
        bracketDepth -= 1;
        if (bracketDepth === 0) {
          break;
        }
      }
      j += 1;
    }
    if (j >= maskedLine.length || bracketDepth !== 0 || maskedLine[j + 1] !== "(") {
      i = bracket + 1;
      continue;
    }
    let pos = j + 2;
    while (pos < maskedLine.length && (maskedLine[pos] === " " || maskedLine[pos] === "\t")) {
      pos += 1;
    }
    if (pos >= maskedLine.length || maskedLine[pos] === ")") {
      i = pos + 1;
      continue;
    }

    const destStart = pos;
    let destEnd = pos;
    if (maskedLine[pos] === "<") {
      pos += 1;
      while (pos < maskedLine.length && maskedLine[pos] !== ">") {
        if (maskedLine[pos] === "\\") {
          pos += 2;
          continue;
        }
        pos += 1;
      }
      if (pos >= maskedLine.length || maskedLine[pos] !== ">") {
        i = destStart + 1;
        continue;
      }
      destEnd = pos + 1;
      pos = destEnd;
    } else {
      let depth = 0;
      while (pos < maskedLine.length) {
        const ch = maskedLine[pos];
        if (ch === "\\") {
          pos += 2;
          continue;
        }
        if (ch === "(") {
          depth += 1;
          pos += 1;
          continue;
        }
        if (ch === ")") {
          if (depth === 0) {
            break;
          }
          depth -= 1;
          pos += 1;
          continue;
        }
        if (ch === " " || ch === "\t") {
          break;
        }
        pos += 1;
      }
      destEnd = pos;
    }

    // Optional title after whitespace, then closing `)`.
    let tail = pos;
    while (tail < maskedLine.length && (maskedLine[tail] === " " || maskedLine[tail] === "\t")) {
      tail += 1;
    }
    if (tail < maskedLine.length && tail > destEnd) {
      const q = maskedLine[tail];
      if (q === '"' || q === "'" || q === "(") {
        const closeQuote = q === "(" ? ")" : q;
        tail += 1;
        while (tail < maskedLine.length && maskedLine[tail] !== closeQuote) {
          if (maskedLine[tail] === "\\") {
            tail += 2;
            continue;
          }
          tail += 1;
        }
        if (tail < maskedLine.length && maskedLine[tail] === closeQuote) {
          tail += 1;
        }
        while (
          tail < maskedLine.length &&
          (maskedLine[tail] === " " || maskedLine[tail] === "\t")
        ) {
          tail += 1;
        }
      }
    }

    if (tail < maskedLine.length && maskedLine[tail] === ")" && destEnd > destStart) {
      results.push({
        destStart,
        destEnd,
        rawDest: rawLine.slice(destStart, destEnd),
      });
      i = tail + 1;
    } else {
      i = destEnd + 1;
    }
  }
  return results;
}

/** Whether `text` contains at least one non-legacy, non-external image ref outside code. */
export function hasResolvableImageRef(text: string): boolean {
  if (!text.includes("![")) {
    return false;
  }
  for (const line of sourceLines(text)) {
    if (line.inFence || !line.text.includes("![")) {
      continue;
    }
    const masked = maskInlineCode(line.text);
    for (const dest of findMarkdownDestinations(masked, line.text, "image")) {
      const unwrapped = unwrapAngleBrackets(dest.rawDest);
      if (unwrapped.length === 0 || isExternalRef(unwrapped) || matchLegacy(unwrapped) !== null) {
        continue;
      }
      return true;
    }
  }
  return false;
}

const IMAGE_EMBED_EXT = /\.(?:png|jpe?g|webp|gif)$/i;
const EMBED_WIDTH = /^([1-9]\d*)(?:x[1-9]\d*)?$/i;

export interface ParsedImageEmbed {
  readonly ref: string;
  readonly alt: string;
  readonly width?: number;
}

/** Whether `target` (ignoring any `?query` or `#fragment`) ends with an allowlisted image extension. */
export function isImageEmbedTarget(target: string): boolean {
  const trimmed = target.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const cut = trimmed.search(/[?#]/);
  const pathPart = cut === -1 ? trimmed : trimmed.slice(0, cut);
  return IMAGE_EMBED_EXT.test(pathPart);
}

/**
 * Interprets the target and optional alias of an Obsidian image embed (`![[target|alias]]`).
 * Returns `null` when `target` does not name an allowlisted image extension.
 */
export function parseImageEmbed(target: string, alias?: string): ParsedImageEmbed | null {
  const ref = target.trim();
  if (!isImageEmbedTarget(ref)) {
    return null;
  }
  const cut = ref.search(/[?#]/);
  const pathPart = cut === -1 ? ref : ref.slice(0, cut);
  const fileName = pathPart.split("/").at(-1)?.trim() || ref;
  const trimmedAlias = alias?.trim() ?? "";
  if (trimmedAlias.length === 0) {
    return { ref, alt: fileName };
  }
  const widthMatch = EMBED_WIDTH.exec(trimmedAlias);
  if (widthMatch !== null) {
    return { ref, alt: fileName, width: Number(widthMatch[1]) };
  }
  return { ref, alt: trimmedAlias };
}

/** Whether `text` contains at least one non-external Obsidian image embed outside code and frontmatter. */
export function hasImageEmbed(text: string): boolean {
  if (!text.includes("![[")) {
    return false;
  }
  const fmEnd = parseFrontmatter(text)?.end ?? 0;
  for (const link of parseWikilinks(text)) {
    if (link.from === 0 || link.from - 1 < fmEnd || text[link.from - 1] !== "!") {
      continue;
    }
    const target = link.target.trim();
    if (isExternalRef(target) || matchLegacy(target) !== null) {
      continue;
    }
    if (isImageEmbedTarget(target)) {
      return true;
    }
  }
  return false;
}

export function sameSegments(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((seg, i) => seg === b[i]);
}

/**
 * Rewrites non-`/`, non-legacy image references inside a note after it moves from `fromDir` to
 * `toDir` so every resolved reference continues to resolve to the same attachment (and note-relative
 * references stay valid relative paths from `toDir`). Code blocks and inline code are skipped.
 */
export function rewriteAttachmentRefs(
  text: string,
  { fromDir, toDir, index, attachmentsFolder }: RewriteAttachmentOptions,
): RewriteAttachmentResult {
  if (sameSegments(fromDir, toDir) || !text.includes("![")) {
    return { text, count: 0 };
  }

  const replacements: Array<{ from: number; to: number; insert: string }> = [];
  for (const line of sourceLines(text)) {
    if (line.inFence || !line.text.includes("![")) {
      continue;
    }
    const masked = maskInlineCode(line.text);
    for (const dest of findMarkdownDestinations(masked, line.text, "image")) {
      const unwrapped = unwrapAngleBrackets(dest.rawDest);
      if (
        unwrapped.length === 0 ||
        unwrapped.startsWith("/") ||
        isExternalRef(unwrapped) ||
        matchLegacy(unwrapped) !== null
      ) {
        continue;
      }
      const before = resolveInternal({
        ref: dest.rawDest,
        noteDir: fromDir,
        index,
        attachmentsFolder,
      });
      if (before.status !== "resolved" || before.targetSegments === undefined) {
        continue;
      }
      const after = resolveInternal({
        ref: dest.rawDest,
        noteDir: toDir,
        index,
        attachmentsFolder,
      });
      const stillSameTarget = after.status === "resolved" && after.id === before.id;
      const brokeNoteRelative =
        before.step === "note_relative" &&
        !(after.status === "resolved" && after.step === "note_relative" && after.id === before.id);
      if (stillSameTarget && !brokeNoteRelative) {
        continue;
      }
      const cut = unwrapped.search(/[?#]/);
      const suffix = cut === -1 ? "" : unwrapped.slice(cut);
      const nextPath = relativeReference(toDir, before.targetSegments) + suffix;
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

/** Human-readable reason label for an unresolved attachment reference. */
export function unresolvedReasonLabel(reason: AttachmentUnresolvedReason): string {
  switch (reason) {
    case "not_found":
      return "Image not found";
    case "outside_vault":
      return "Image outside vault";
    case "index_truncated":
      return "Image index truncated";
    case "index_unavailable":
      return "Image index unavailable";
  }
}
