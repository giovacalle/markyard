// Explicit, opt-in vault link maintenance actions (ADR 0008, #111):
// - Convert legacy `/api/files/<id>/(blob|thumb)` image links into note-relative paths
//   (renaming duplicate attachments first so every converted path is unambiguous).
// - Repair fallback relative image links (`vault_root`, `attachments_folder`, `unique_name`)
//   into direct `note_relative` paths.
// All saves go through `SyncQueue.saveAndSettle` (`If-Match` ETag compare-and-swap).

import type { QueryClient } from "@tanstack/react-query";
import {
  describeError,
  fetchContent,
  fetchVaultIndex,
  isConflict,
  isUnauthenticated,
  renameAttachment,
  type VaultImageEntry,
  type VaultIndex,
} from "./api";
import {
  collectLegacyAttachmentIds,
  convertLegacyAttachmentRefs,
  indexFolderSegmentsOfNote,
  pickOldest,
  repairAttachmentRefs,
} from "./attachmentResolver";
import { ATTACHMENTS_QUERY_KEY } from "./components/AttachmentDialogs";
import { updateCachedVaultIndex, writeCachedVaultIndex } from "./localCache";
import { getOpenDocument } from "./openDocument";
import type { SyncQueue } from "./syncQueue";
import { renamedInIndex, renameInVaultIndex, VAULT_INDEX_KEY } from "./treeCache";

const DEFAULT_READ_CONCURRENCY = 4;

export interface LinkMaintenanceProgress {
  readonly phase: "index" | "reading" | "renaming" | "saving" | "done";
  readonly completed: number;
  readonly total: number;
  readonly message: string;
}

export interface LinkMaintenanceContext {
  readonly queryClient: QueryClient;
  readonly syncQueue: SyncQueue;
  readonly attachmentsFolder: string;
  readonly concurrency?: number;
  readonly onProgress?: (progress: LinkMaintenanceProgress) => void;
}

export interface UnresolvedLinkReport {
  readonly note: string;
  readonly ref: string;
}

export interface LinkMaintenanceResult {
  readonly kind: "convert" | "repair";
  readonly status: "completed" | "aborted" | "error";
  readonly errorMessage?: string;
  readonly notesScanned: number;
  readonly notesUpdated: number;
  readonly linksUpdated: number;
  readonly attachmentsRenamed: number;
  readonly skippedPending: readonly string[];
  readonly skippedOpen: readonly string[];
  readonly skippedConflicts: readonly string[];
  readonly unresolvedLinks: readonly UnresolvedLinkReport[];
}

interface TargetNote {
  readonly id: string;
  readonly displayPath: string;
  readonly dir: readonly string[];
}

interface ReadNote extends TargetNote {
  readonly text: string;
  readonly revision: string;
}

interface PendingNoteSave {
  readonly id: string;
  readonly displayPath: string;
  readonly nextText: string;
  readonly revision: string;
  readonly baseText: string;
  readonly count: number;
}

function isOnline(): boolean {
  return typeof navigator === "undefined" ? true : navigator.onLine !== false;
}

function describeMaintenanceError(error: unknown): string {
  if (isUnauthenticated(error)) {
    return "Your session has ended. Sign in again and retry.";
  }
  if (error instanceof TypeError) {
    return "Network error — check your connection and try again.";
  }
  return describeError(error);
}

function displayPathOf(dir: readonly string[], name: string): string {
  return dir.length === 0 ? name : `${dir.join("/")}/${name}`;
}

function createdTimeOrder(entry: VaultImageEntry): number {
  if (entry.createdTime === undefined) {
    return Number.POSITIVE_INFINITY;
  }
  const ms = Date.parse(entry.createdTime);
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
}

function compareAttachmentsOldestFirst(a: VaultImageEntry, b: VaultImageEntry): number {
  const diff = createdTimeOrder(a) - createdTimeOrder(b);
  if (diff !== 0) {
    return diff;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function makeEmptyResult(
  kind: "convert" | "repair",
  overrides: Partial<LinkMaintenanceResult> = {},
): LinkMaintenanceResult {
  return {
    kind,
    status: "completed",
    notesScanned: 0,
    notesUpdated: 0,
    linksUpdated: 0,
    attachmentsRenamed: 0,
    skippedPending: [],
    skippedOpen: [],
    skippedConflicts: [],
    unresolvedLinks: [],
    ...overrides,
  };
}

/** Reads notes with bounded concurrency, preserving input order and failing fast on error. */
async function readNotesBounded(
  notes: readonly TargetNote[],
  concurrency: number,
  onRead: (completed: number, total: number) => void,
): Promise<ReadNote[]> {
  if (notes.length === 0) {
    return [];
  }
  const results = Array.from<ReadNote>({ length: notes.length });
  let nextIndex = 0;
  let completed = 0;
  let failed = false;

  const workerCount = Math.max(1, Math.min(concurrency, notes.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (!failed) {
      const idx = nextIndex;
      if (idx >= notes.length) {
        return;
      }
      nextIndex += 1;
      const note = notes[idx];
      try {
        const remote = await fetchContent(note.id);
        results[idx] = { ...note, text: remote.text, revision: remote.revision };
        completed += 1;
        onRead(completed, notes.length);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  });

  await Promise.all(workers);
  return results;
}

/**
 * Plans duplicate attachment renames across every folder holding at least one legacy target image.
 * Within each same-name group, the oldest attachment (per `pickOldest`) keeps its name and every
 * other member is queued for `PATCH /api/attachments/:id`.
 */
function planDuplicateRenames(
  index: VaultIndex,
  legacyTargetIds: ReadonlySet<string>,
): VaultImageEntry[] {
  const images = index.images ?? [];
  if (images.length === 0 || legacyTargetIds.size === 0) {
    return [];
  }
  const targetFolders = new Set<string>();
  for (const image of images) {
    if (legacyTargetIds.has(image.id)) {
      targetFolders.add(image.parentId);
    }
  }
  if (targetFolders.size === 0) {
    return [];
  }

  const byFolderAndName = new Map<string, VaultImageEntry[]>();
  for (const image of images) {
    if (!targetFolders.has(image.parentId)) {
      continue;
    }
    const key = `${image.parentId}\0${image.name}`;
    const list = byFolderAndName.get(key);
    if (list === undefined) {
      byFolderAndName.set(key, [image]);
    } else {
      list.push(image);
    }
  }

  const toRename: VaultImageEntry[] = [];
  for (const group of byFolderAndName.values()) {
    if (group.length <= 1) {
      continue;
    }
    const keeper = pickOldest(group);
    const others = group
      .filter((entry) => entry.id !== keeper.id)
      .sort(compareAttachmentsOldestFirst);
    toRename.push(...others);
  }
  return toRename;
}

async function loadFreshIndexAndNotes(
  kind: "convert" | "repair",
  ctx: LinkMaintenanceContext,
): Promise<
  | { readonly ok: false; readonly result: LinkMaintenanceResult }
  | {
      readonly ok: true;
      readonly index: VaultIndex;
      readonly notes: ReadNote[];
      readonly skippedPending: string[];
      readonly skippedOpen: string[];
    }
> {
  if (!isOnline()) {
    return {
      ok: false,
      result: makeEmptyResult(kind, {
        status: "aborted",
        errorMessage: "You are offline. Connect to the internet to run link maintenance.",
      }),
    };
  }

  ctx.onProgress?.({
    phase: "index",
    completed: 0,
    total: 0,
    message: "Loading vault index…",
  });

  let index: VaultIndex;
  try {
    index = await fetchVaultIndex();
  } catch (error) {
    return {
      ok: false,
      result: makeEmptyResult(kind, {
        status: "error",
        errorMessage: describeMaintenanceError(error),
      }),
    };
  }

  if (index.truncated) {
    return {
      ok: false,
      result: makeEmptyResult(kind, {
        status: "aborted",
        errorMessage:
          "Vault index is truncated (over 10,000 entries). Link maintenance requires the complete vault index.",
      }),
    };
  }

  // Keep both caches fresh with the server snapshot we are about to operate on.
  ctx.queryClient.setQueryData(VAULT_INDEX_KEY, index);
  await writeCachedVaultIndex(index);

  const skippedPending: string[] = [];
  const skippedOpen: string[] = [];
  const readable: TargetNote[] = [];

  for (const file of index.files) {
    const dir = indexFolderSegmentsOfNote(index, file.id) ?? [];
    const displayPath = displayPathOf(dir, file.name);
    if (ctx.syncQueue.hasPendingForFile(file.id)) {
      skippedPending.push(displayPath);
      continue;
    }
    if (getOpenDocument(file.id) !== undefined) {
      skippedOpen.push(displayPath);
      continue;
    }
    readable.push({ id: file.id, displayPath, dir });
  }

  ctx.onProgress?.({
    phase: "reading",
    completed: 0,
    total: readable.length,
    message: readable.length > 0 ? `Reading notes (0/${readable.length})…` : "No notes to read.",
  });

  let notes: ReadNote[];
  try {
    notes = await readNotesBounded(
      readable,
      ctx.concurrency ?? DEFAULT_READ_CONCURRENCY,
      (completed, total) => {
        ctx.onProgress?.({
          phase: "reading",
          completed,
          total,
          message: `Reading notes (${completed}/${total})…`,
        });
      },
    );
  } catch (error) {
    return {
      ok: false,
      result: makeEmptyResult(kind, {
        status: "error",
        errorMessage: describeMaintenanceError(error),
        skippedPending,
        skippedOpen,
      }),
    };
  }

  return { ok: true, index, notes, skippedPending, skippedOpen };
}

async function saveNotesThroughQueue(
  kind: "convert" | "repair",
  ctx: LinkMaintenanceContext,
  saves: readonly PendingNoteSave[],
  base: {
    readonly notesScanned: number;
    readonly attachmentsRenamed: number;
    readonly skippedPending: readonly string[];
    readonly skippedOpen: readonly string[];
    readonly unresolvedLinks: readonly UnresolvedLinkReport[];
  },
): Promise<LinkMaintenanceResult> {
  let notesUpdated = 0;
  let linksUpdated = 0;
  const skippedConflicts: string[] = [];

  for (let i = 0; i < saves.length; i += 1) {
    const item = saves[i];
    ctx.onProgress?.({
      phase: "saving",
      completed: i,
      total: saves.length,
      message: `Saving notes (${i + 1}/${saves.length})…`,
    });

    const state = await ctx.syncQueue.saveAndSettle(
      item.id,
      item.nextText,
      item.revision,
      item.baseText,
    );

    if (state.status === "synced") {
      notesUpdated += 1;
      linksUpdated += item.count;
      continue;
    }
    if (state.status === "error" && isConflict(state.error)) {
      await ctx.syncQueue.discardFile(item.id);
      skippedConflicts.push(item.displayPath);
      continue;
    }
    const errorMessage =
      state.status === "error"
        ? describeMaintenanceError(state.error)
        : "Connection lost while saving notes. Remaining edits stay queued to sync.";
    return makeEmptyResult(kind, {
      status: "error",
      errorMessage,
      notesScanned: base.notesScanned,
      notesUpdated,
      linksUpdated,
      attachmentsRenamed: base.attachmentsRenamed,
      skippedPending: base.skippedPending,
      skippedOpen: base.skippedOpen,
      skippedConflicts,
      unresolvedLinks: base.unresolvedLinks,
    });
  }

  ctx.onProgress?.({
    phase: "done",
    completed: saves.length,
    total: saves.length,
    message: "Done.",
  });

  return makeEmptyResult(kind, {
    status: "completed",
    notesScanned: base.notesScanned,
    notesUpdated,
    linksUpdated,
    attachmentsRenamed: base.attachmentsRenamed,
    skippedPending: base.skippedPending,
    skippedOpen: base.skippedOpen,
    skippedConflicts,
    unresolvedLinks: base.unresolvedLinks,
  });
}

/**
 * Converts legacy `/api/files/<id>/(blob|thumb)` image links across the vault into note-relative
 * paths. Renames duplicate attachments in affected folders first, then saves modified notes
 * through `SyncQueue.saveAndSettle`.
 */
export async function runConvertLegacyLinks(
  ctx: LinkMaintenanceContext,
): Promise<LinkMaintenanceResult> {
  const loaded = await loadFreshIndexAndNotes("convert", ctx);
  if (!loaded.ok) {
    return loaded.result;
  }

  const { notes, skippedPending, skippedOpen } = loaded;
  let workingIndex = loaded.index;

  const legacyTargetIds = new Set<string>();
  for (const note of notes) {
    for (const id of collectLegacyAttachmentIds(note.text)) {
      legacyTargetIds.add(id);
    }
  }

  const toRename = planDuplicateRenames(workingIndex, legacyTargetIds);
  let attachmentsRenamed = 0;

  for (let i = 0; i < toRename.length; i += 1) {
    const target = toRename[i];
    ctx.onProgress?.({
      phase: "renaming",
      completed: i,
      total: toRename.length,
      message: `Renaming duplicate attachments (${i + 1}/${toRename.length})…`,
    });
    try {
      const updated = await renameAttachment(target.id, target.name);
      workingIndex = renamedInIndex(workingIndex, target.id, updated.name, updated.modifiedTime);
      renameInVaultIndex(ctx.queryClient, target.id, updated.name, updated.modifiedTime);
      await updateCachedVaultIndex((idx) =>
        renamedInIndex(idx, target.id, updated.name, updated.modifiedTime),
      );
      if (updated.name !== target.name) {
        attachmentsRenamed += 1;
      }
    } catch (error) {
      return makeEmptyResult("convert", {
        status: "error",
        errorMessage: describeMaintenanceError(error),
        notesScanned: notes.length,
        attachmentsRenamed,
        skippedPending,
        skippedOpen,
      });
    }
  }

  if (attachmentsRenamed > 0) {
    void ctx.queryClient.invalidateQueries({ queryKey: ATTACHMENTS_QUERY_KEY });
  }

  const saves: PendingNoteSave[] = [];
  const unresolvedLinks: UnresolvedLinkReport[] = [];

  for (const note of notes) {
    if (ctx.syncQueue.hasPendingForFile(note.id)) {
      skippedPending.push(note.displayPath);
      continue;
    }
    if (getOpenDocument(note.id) !== undefined) {
      skippedOpen.push(note.displayPath);
      continue;
    }
    const rewritten = convertLegacyAttachmentRefs(note.text, {
      noteDir: note.dir,
      index: workingIndex,
      attachmentsFolder: ctx.attachmentsFolder,
    });
    for (const ref of rewritten.unresolved) {
      unresolvedLinks.push({ note: note.displayPath, ref });
    }
    if (rewritten.converted > 0) {
      saves.push({
        id: note.id,
        displayPath: note.displayPath,
        nextText: rewritten.text,
        revision: note.revision,
        baseText: note.text,
        count: rewritten.converted,
      });
    }
  }

  return saveNotesThroughQueue("convert", ctx, saves, {
    notesScanned: notes.length,
    attachmentsRenamed,
    skippedPending,
    skippedOpen,
    unresolvedLinks,
  });
}

/**
 * Repairs non-`/`, non-legacy image references that only resolve through a fallback
 * (`vault_root`, `attachments_folder`, or `unique_name`) into note-relative paths, saving through
 * `SyncQueue.saveAndSettle`.
 */
export async function runRepairLinks(ctx: LinkMaintenanceContext): Promise<LinkMaintenanceResult> {
  const loaded = await loadFreshIndexAndNotes("repair", ctx);
  if (!loaded.ok) {
    return loaded.result;
  }

  const { index, notes, skippedPending, skippedOpen } = loaded;
  const saves: PendingNoteSave[] = [];
  const unresolvedLinks: UnresolvedLinkReport[] = [];

  for (const note of notes) {
    if (ctx.syncQueue.hasPendingForFile(note.id)) {
      skippedPending.push(note.displayPath);
      continue;
    }
    if (getOpenDocument(note.id) !== undefined) {
      skippedOpen.push(note.displayPath);
      continue;
    }
    const rewritten = repairAttachmentRefs(note.text, {
      noteDir: note.dir,
      index,
      attachmentsFolder: ctx.attachmentsFolder,
    });
    for (const ref of rewritten.skipped) {
      unresolvedLinks.push({ note: note.displayPath, ref });
    }
    if (rewritten.repaired > 0) {
      saves.push({
        id: note.id,
        displayPath: note.displayPath,
        nextText: rewritten.text,
        revision: note.revision,
        baseText: note.text,
        count: rewritten.repaired,
      });
    }
  }

  return saveNotesThroughQueue("repair", ctx, saves, {
    notesScanned: notes.length,
    attachmentsRenamed: 0,
    skippedPending,
    skippedOpen,
    unresolvedLinks,
  });
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/** Formats a concise human-readable summary of a completed, aborted, or errored maintenance run. */
export function formatLinkMaintenanceSummary(result: LinkMaintenanceResult): string {
  const parts: string[] = [];

  if (result.status === "aborted") {
    return result.errorMessage ?? "Action cancelled.";
  }

  if (result.status === "error") {
    parts.push(`Stopped with an error: ${result.errorMessage ?? "Unknown error"}`);
  }

  if (result.kind === "convert") {
    if (result.linksUpdated === 0 && result.attachmentsRenamed === 0) {
      if (result.status === "completed") {
        parts.push("No legacy links needed conversion.");
      }
    } else {
      const lead = `Converted ${plural(result.linksUpdated, "link")} in ${plural(result.notesUpdated, "note")}`;
      parts.push(
        result.attachmentsRenamed > 0
          ? `${lead} (renamed ${plural(result.attachmentsRenamed, "duplicate attachment")}).`
          : `${lead}.`,
      );
    }
  } else if (result.linksUpdated === 0) {
    if (result.status === "completed") {
      parts.push("No fallback image links needed repair.");
    }
  } else {
    parts.push(
      `Repaired ${plural(result.linksUpdated, "link")} in ${plural(result.notesUpdated, "note")}.`,
    );
  }

  if (result.skippedConflicts.length > 0) {
    parts.push(`Skipped (changed elsewhere): ${result.skippedConflicts.join(", ")}.`);
  }
  if (result.skippedOpen.length > 0) {
    parts.push(`Skipped (open in editor): ${result.skippedOpen.join(", ")}.`);
  }
  if (result.skippedPending.length > 0) {
    parts.push(`Skipped (unsaved edits): ${result.skippedPending.join(", ")}.`);
  }
  if (result.unresolvedLinks.length > 0) {
    parts.push(
      `${plural(result.unresolvedLinks.length, "link")} left unchanged (target missing or ambiguous).`,
    );
  }

  return parts.join(" ");
}
