import type { QueryClient } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { type DriveNode, fetchContent } from "./api";
import {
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
import { childrenKey, collectIndexedTree } from "./treeCache";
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

/** Reactive `vaultNotes`, recomputed whenever a cached folder listing changes. */
export function useVaultNotes(): VaultNoteRef[] {
  const queryClient = useQueryClient();
  const [notes, setNotes] = useState(() => vaultNotes(queryClient));
  useEffect(() => {
    setNotes(vaultNotes(queryClient));
    let scheduled = false;
    return queryClient.getQueryCache().subscribe((event) => {
      const key = event.query.queryKey;
      const isListing = key[0] === "root" || (key[0] === "folders" && key[2] === "children");
      if (!isListing || event.type !== "updated" || scheduled) {
        return;
      }
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        setNotes(vaultNotes(queryClient));
      });
    });
  }, [queryClient]);
  return notes;
}

interface ContentData {
  text: string;
  revision: string;
}

/**
 * Freshest local text of `doc`: the in-memory query cache entry (updated synchronously by
 * `SyncQueue.enqueueSave`), falling back to `doc.text` when no cache entry is present.
 */
export function freshNoteText(queryClient: QueryClient | undefined, doc: VaultDocument): string {
  return queryClient?.getQueryData<ContentData>(["files", doc.id, "content"])?.text ?? doc.text;
}

/**
 * Every listed note with a local copy, freshest text first: the in-memory query, then an edit
 * waiting to sync, then the IndexedDB cache.
 */
export async function readVaultDocuments(queryClient: QueryClient): Promise<VaultDocument[]> {
  const [files, pending] = await Promise.all([readAllCachedFiles(), readAllPendingWrites()]);
  const cachedById = new Map(files.map((file) => [file.fileId, file]));
  const pendingById = new Map(pending.map((write) => [write.fileId, write]));
  const out: VaultDocument[] = [];
  for (const note of vaultNotes(queryClient)) {
    const live = queryClient.getQueryData<ContentData>(["files", note.id, "content"]);
    const write = pendingById.get(note.id);
    const cached = cachedById.get(note.id);
    const text = live?.text ?? write?.text ?? cached?.text;
    if (text === undefined) {
      continue;
    }
    if (write !== undefined) {
      out.push({ ...note, text, revision: write.baseRevision, baseText: write.baseText });
    } else if (live !== undefined) {
      out.push({ ...note, text, revision: live.revision, baseText: cached?.text });
    } else if (cached !== undefined) {
      out.push({ ...note, text, revision: cached.revision, baseText: cached.text });
    }
  }
  return out;
}

/** Saves a changed note locally right away and syncs it to Drive through the queue. */
export function saveVaultDocument(syncQueue: SyncQueue, doc: VaultDocument, text: string): void {
  syncQueue.enqueueSave(doc.id, text, doc.revision, doc.baseText);
}

export interface RootFolderNotesResult {
  state: "known" | "unknown";
  notes: TemplateNote[];
}

export interface FolderNotesResult extends RootFolderNotesResult {
  resolution: VaultFolderResolution;
}

export interface ReadRootFolderNotesOptions {
  signal?: AbortSignal;
  /** File ids to fetch fresh from Drive even when a local copy exists (unless a write is pending). */
  forceIds?: ReadonlySet<string>;
  /** Wraps synchronous `queryClient.setQueryData` writes made while reading notes. */
  onCacheWrite?: (write: () => void) => void;
  /** When provided, newly fetched listings are overlaid with pending offline ops. */
  opsQueue?: OpsQueue;
  /** When true, return `"unknown"` instead of fetching if the root listing is not loaded yet. */
  requireRootListing?: boolean;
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
  options?: ReadRootFolderNotesOptions,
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
 * Reads every `.md` note in the root subfolder `folderName` (case-insensitive), waiting for the
 * root listing to load first so boot does not duplicate the tree's initial listing request.
 */
export async function readRootFolderNotes(
  queryClient: QueryClient,
  folderName: string,
  options?: ReadRootFolderNotesOptions,
): Promise<RootFolderNotesResult> {
  const { state, notes } = await readFolderNotes(queryClient, folderName, {
    ...options,
    requireRootListing: true,
  });
  return { state, notes };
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
