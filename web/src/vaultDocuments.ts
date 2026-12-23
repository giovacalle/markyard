import type { QueryClient } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { type DriveNode, fetchContent } from "./api";
import {
  type CachedFile,
  type PendingWrite,
  readAllCachedFiles,
  readAllPendingWrites,
  readCachedFilesByIds,
  readPendingWritesByIds,
  writeCachedRemoteFile,
} from "./localCache";
import { isLocalId } from "./localIds";
import type { OpsQueue } from "./opsQueue";
import type { SyncQueue } from "./syncQueue";
import type { TemplateNote } from "./templates";
import { childrenKey, collectIndexedTree, isDataUpdate } from "./treeCache";
import {
  isListingStale,
  loadFolderChildren,
  resolveVaultFolder,
  type VaultFolderResolution,
} from "./vaultFolders";
import type { VaultNote } from "./wikilinks";

/** A note known from the tree cache, with the folder that lists it. */
export interface VaultNoteRef extends VaultNote {
  folderId: string;
  modifiedTime?: string;
}

/** A note whose text is available locally (memory or IndexedDB). */
export interface VaultDocument extends VaultNoteRef {
  text: string;
  /** Drive revision the local text is based on. */
  revision: string;
  /** Drive text `revision` names, when known. */
  baseText?: string;
}

/** Every Markdown note listed in the cached tree, with its folder path. */
export function vaultNotes(queryClient: QueryClient): VaultNoteRef[] {
  return collectIndexedTree(queryClient).notes.map((note) => ({
    id: note.node.id,
    name: note.node.name,
    path: note.path,
    folderId: note.folderId,
    modifiedTime: note.node.modifiedTime,
  }));
}

function sameNote(a: VaultNoteRef, b: VaultNoteRef): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.folderId === b.folderId &&
    a.modifiedTime === b.modifiedTime &&
    a.path.length === b.path.length &&
    a.path.every((name, index) => name === b.path[index])
  );
}

/** Reactive `vaultNotes`: the same list until a cached folder listing changes it. */
export function useVaultNotes(): VaultNoteRef[] {
  const queryClient = useQueryClient();
  const [notes, setNotes] = useState(() => vaultNotes(queryClient));
  const shownRef = useRef(notes);
  useEffect(() => {
    const update = () => {
      const next = vaultNotes(queryClient);
      const shown = shownRef.current;
      if (next.length !== shown.length || next.some((note, i) => !sameNote(note, shown[i]))) {
        shownRef.current = next;
        setNotes(next);
      }
    };
    update();
    let scheduled = false;
    return queryClient.getQueryCache().subscribe((event) => {
      const key = event.query.queryKey;
      const isListing = key[0] === "root" || (key[0] === "folders" && key[2] === "children");
      if (!isListing || !isDataUpdate(event) || scheduled) {
        return;
      }
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        update();
      });
    });
  }, [queryClient]);
  return notes;
}

interface ContentData {
  text: string;
  revision: string;
}

/** Note text held in memory, updated synchronously by `SyncQueue.enqueueSave`. */
export function liveNote(
  queryClient: QueryClient | undefined,
  id: string,
): ContentData | undefined {
  return queryClient?.getQueryData<ContentData>(["files", id, "content"]);
}

/** `doc` with the in-memory text and the revision that text is based on, when there is one. */
export function freshNote(queryClient: QueryClient | undefined, doc: VaultDocument): VaultDocument {
  const live = liveNote(queryClient, doc.id);
  if (live === undefined) {
    return doc;
  }
  return live.revision === doc.revision
    ? { ...doc, text: live.text }
    : { ...doc, text: live.text, revision: live.revision, baseText: live.text };
}

/** Notes and pending edits stored on this device, by note id. */
export interface StoredNotes {
  files: Map<string, CachedFile>;
  pending: Map<string, PendingWrite>;
}

/** Reads the stored notes `ids`, or all of them. */
export async function readStoredNotes(ids?: readonly string[]): Promise<StoredNotes> {
  const [files, pending] = await Promise.all(
    ids === undefined
      ? [readAllCachedFiles(), readAllPendingWrites()]
      : [readCachedFilesByIds(ids), readPendingWritesByIds(ids)],
  );
  return {
    files: new Map(files.map((file) => [file.fileId, file])),
    pending: new Map(pending.map((write) => [write.fileId, write])),
  };
}

/** Every listed note with a local copy, read from the device now. */
export async function readVaultDocuments(queryClient: QueryClient): Promise<VaultDocument[]> {
  return buildVaultDocuments(queryClient, await readStoredNotes());
}

/**
 * Every listed note with a local copy, freshest text first: the in-memory query, then an edit
 * waiting to sync, then the stored note. A document equal to its `previous` one is that same object.
 */
export function buildVaultDocuments(
  queryClient: QueryClient,
  stored: StoredNotes,
  previous: readonly VaultDocument[] = [],
): VaultDocument[] {
  const previousById = new Map(previous.map((doc) => [doc.id, doc]));
  const out: VaultDocument[] = [];
  const push = (doc: VaultDocument) => {
    const before = previousById.get(doc.id);
    const same =
      before !== undefined &&
      sameNote(before, doc) &&
      before.revision === doc.revision &&
      before.text === doc.text &&
      before.baseText === doc.baseText;
    out.push(same ? before : doc);
  };
  for (const note of vaultNotes(queryClient)) {
    const live = liveNote(queryClient, note.id);
    const write = stored.pending.get(note.id);
    const cached = stored.files.get(note.id);
    const text = live?.text ?? write?.text ?? cached?.text;
    if (text === undefined) {
      continue;
    }
    if (write !== undefined) {
      push({ ...note, text, revision: write.baseRevision, baseText: write.baseText });
    } else if (live !== undefined) {
      // A stored copy of another version is not what this text is based on: naming it as the base
      // would let a save overwrite that version without a conflict.
      const baseText = cached?.revision === live.revision ? cached.text : undefined;
      push({ ...note, text, revision: live.revision, baseText });
    } else if (cached !== undefined) {
      push({ ...note, text, revision: cached.revision, baseText: cached.text });
    }
  }
  return out;
}

/** Saves a changed note locally right away and syncs it to Drive through the queue. */
export function saveVaultDocument(syncQueue: SyncQueue, doc: VaultDocument, text: string): void {
  syncQueue.enqueueSave(doc.id, text, doc.revision, doc.baseText);
}

export interface FolderNotesResult {
  state: "known" | "unknown";
  notes: TemplateNote[];
  resolution: VaultFolderResolution;
}

export interface ReadFolderNotesOptions {
  signal?: AbortSignal;
  /** File ids to fetch fresh from Drive even when a local copy exists (unless a write is pending). */
  forceIds?: ReadonlySet<string>;
  /** Wraps synchronous `queryClient.setQueryData` writes made while reading notes. */
  onCacheWrite?: (write: () => void) => void;
  /** When provided, newly fetched listings are overlaid with pending offline ops. */
  opsQueue?: OpsQueue;
  /**
   * When true, defer fetching the vault root's listing while it has not been loaded yet or is
   * actively observed, while still refetching an already-loaded inactive stale/invalidated root.
   */
  requireRootListing?: boolean;
  /** See `ResolveVaultFolderOptions.wrapSharedRootFetch`. */
  wrapSharedRootFetch?: (fetch: () => Promise<DriveNode[]>) => Promise<DriveNode[]>;
}

/**
 * Reads every `.md` note in the vault-relative folder `folderPath` (case-insensitive per segment,
 * exact case preferred).
 *
 * `state` is `"known"` only when either (a) the path resolved to `"missing"`, or (b) the folder is
 * listed and every `.md` note's text was obtained. Any unlisted folder offline, failed listing
 * fetch, offline uncached note, or failed content fetch answers `"unknown"` so callers like
 * custom CSS keep their cached output instead of wiping it.
 */
export async function readFolderNotes(
  queryClient: QueryClient,
  folderPath: string,
  options?: ReadFolderNotesOptions,
): Promise<FolderNotesResult> {
  const signal = options?.signal;
  const forceIds = options?.forceIds;
  const writeCache = options?.onCacheWrite ?? ((write: () => void) => write());
  const online = typeof navigator === "undefined" || navigator.onLine !== false;

  const resolution = await resolveVaultFolder(queryClient, folderPath, {
    signal,
    opsQueue: options?.opsQueue,
    onCacheWrite: options?.onCacheWrite,
    online,
    requireRootListing: options?.requireRootListing,
    wrapSharedRootFetch: options?.wrapSharedRootFetch,
  });
  if (resolution.status === "unknown") {
    return { state: "unknown", notes: [], resolution };
  }
  if (resolution.status === "missing") {
    return { state: "known", notes: [], resolution };
  }

  const folder = resolution.folder;
  let folderChildren = queryClient.getQueryData<DriveNode[]>(childrenKey(folder.id));
  const needsForceListing =
    forceIds !== undefined &&
    forceIds.size > 0 &&
    folderChildren !== undefined &&
    Array.from(forceIds).some((id) => !folderChildren!.some((child) => child.id === id));
  const staleListing = isListingStale(queryClient, folder.id);
  let listingFallback = false;

  if (
    (folderChildren === undefined || needsForceListing || staleListing) &&
    !isLocalId(folder.id) &&
    online
  ) {
    try {
      folderChildren = await loadFolderChildren(queryClient, folder.id, {
        signal,
        opsQueue: options?.opsQueue,
        onCacheWrite: options?.onCacheWrite,
        force: needsForceListing,
      });
    } catch {
      if (folderChildren === undefined) {
        return { state: "unknown", notes: [], resolution };
      }
      listingFallback = staleListing;
    }
  }

  if (folderChildren === undefined) {
    return { state: "unknown", notes: [], resolution };
  }

  const notes = folderChildren.filter((node) => node.kind === "markdown");
  if (notes.length === 0) {
    return { state: listingFallback ? "unknown" : "known", notes: [], resolution };
  }

  const noteIds = notes.map((note) => note.id);
  const [files, pending] = await Promise.all([
    readCachedFilesByIds(noteIds),
    readPendingWritesByIds(noteIds),
  ]);
  const cachedById = new Map(files.map((file) => [file.fileId, file]));
  const pendingById = new Map(pending.map((write) => [write.fileId, write]));

  const results = await Promise.all(
    notes.map(async (note): Promise<TemplateNote | null> => {
      const live = queryClient.getQueryData<ContentData>(["files", note.id, "content"]);
      const write = pendingById.get(note.id);
      const cached = cachedById.get(note.id);
      const localText = live?.text ?? write?.text ?? cached?.text;
      const shouldForce =
        forceIds?.has(note.id) === true && write === undefined && !isLocalId(note.id);

      if (shouldForce) {
        if (!online) {
          return localText !== undefined ? { id: note.id, name: note.name, text: localText } : null;
        }
        try {
          const remote = await fetchContent(note.id, signal);
          if (live !== undefined) {
            writeCache(() =>
              queryClient.setQueryData(["files", note.id, "content"], {
                text: remote.text,
                revision: remote.revision,
              }),
            );
          }
          void writeCachedRemoteFile(note.id, remote.text, remote.revision);
          return { id: note.id, name: note.name, text: remote.text };
        } catch {
          return localText !== undefined ? { id: note.id, name: note.name, text: localText } : null;
        }
      }

      if (localText !== undefined) {
        return { id: note.id, name: note.name, text: localText };
      }
      if (isLocalId(note.id) || !online) {
        return null;
      }
      try {
        const remote = await fetchContent(note.id, signal);
        void writeCachedRemoteFile(note.id, remote.text, remote.revision);
        return { id: note.id, name: note.name, text: remote.text };
      } catch {
        return null;
      }
    }),
  );

  const missing = results.some((entry) => entry === null);
  const resolved = results
    .filter((entry): entry is TemplateNote => entry !== null)
    .sort((a, b) => a.name.localeCompare(b.name));
  return { state: missing || listingFallback ? "unknown" : "known", notes: resolved, resolution };
}

/**
 * The `.md` notes in the configured templates folder path (`Templates` by default, or nested such
 * as `Meta/Templates`), with their text: the local copy when there is one, otherwise read from
 * Drive (skipped offline or on failure).
 */
export async function readTemplates(
  queryClient: QueryClient,
  signal?: AbortSignal,
  folderPath = "Templates",
  opsQueue?: OpsQueue,
): Promise<TemplateNote[]> {
  const result = await readFolderNotes(queryClient, folderPath, { signal, opsQueue });
  return result.notes;
}
