import type { QueryClient } from "@tanstack/react-query";
import { fetchVaultIndex, type DriveNode, type VaultIndex } from "./api";
import { remapRecentFile } from "./commandSearch";
import {
  readCachedVaultIndex,
  moveLatePendingWrites,
  remapItemIdInDb,
  remapItemIdsInDb,
  updateCachedVaultIndex,
  writeCachedVaultIndex,
  type CreatedFile,
  type PendingOp,
  type RemapItemIdResult,
} from "./localCache";
import { remapLockedNote } from "./lockedNotes";
import { remapOpenFileId } from "./openDocument";
import type { SyncQueue } from "./syncQueue";
import {
  childrenKey,
  collectDescendantIds,
  remapListings,
  remapNodeId,
  remappedInIndex,
  VAULT_INDEX_KEY,
} from "./treeCache";
import { remapExpandedFolder } from "./treeExpanded";

interface CapturedDescendant {
  oldId: string;
  relPath: string;
  kind: "folder" | "markdown" | "other";
}

interface FreshDescendant {
  id: string;
  name: string;
  kind: "folder" | "markdown" | "other";
  modifiedTime: string;
}

export interface RemapFolderSubtreeOptions {
  queryClient: QueryClient;
  syncQueue?: SyncQueue;
  oldFolderId: string;
  updatedFolder: DriveNode;
  completedOpId?: string;
  runSerialized?: <T>(fn: () => Promise<T>) => Promise<T>;
  onIdRemapped?: (event: {
    localId: string;
    realId: string;
    node: DriveNode;
    kind: "file" | "folder";
  }) => void;
  onOpsRewritten?: (ops: PendingOp[]) => void;
}

/**
 * Collects `folderId` plus all known descendant folder and file IDs from both React Query
 * caches and the persisted Dexie vault index.
 */
export async function collectSubtreeIds(
  queryClient: QueryClient,
  folderId: string,
): Promise<{ folderIds: string[]; fileIds: string[] }> {
  const fromMemory = collectDescendantIds(queryClient, folderId);
  const cachedIndex = await readCachedVaultIndex();
  if (cachedIndex === undefined) {
    return fromMemory;
  }

  const folderSet = new Set(fromMemory.folderIds);
  const fileSet = new Set(fromMemory.fileIds);

  const foldersByParent = new Map<string, string[]>();
  const filesByParent = new Map<string, string[]>();
  for (const folder of cachedIndex.folders) {
    const list = foldersByParent.get(folder.parentId) ?? [];
    list.push(folder.id);
    foldersByParent.set(folder.parentId, list);
  }
  for (const file of cachedIndex.files) {
    const list = filesByParent.get(file.parentId) ?? [];
    list.push(file.id);
    filesByParent.set(file.parentId, list);
  }
  for (const image of cachedIndex.images ?? []) {
    const list = filesByParent.get(image.parentId) ?? [];
    list.push(image.id);
    filesByParent.set(image.parentId, list);
  }

  const visited = new Set<string>();
  const walk = (id: string) => {
    if (visited.has(id)) {
      return;
    }
    visited.add(id);
    folderSet.add(id);
    for (const childFolderId of foldersByParent.get(id) ?? []) {
      walk(childFolderId);
    }
    for (const childFileId of filesByParent.get(id) ?? []) {
      fileSet.add(childFileId);
    }
  };
  walk(folderId);

  return { folderIds: Array.from(folderSet), fileIds: Array.from(fileSet) };
}

function captureDescendantsByRelativePath(
  queryClient: QueryClient,
  rootFolderId: string,
  index: VaultIndex | undefined,
): { folders: CapturedDescendant[]; files: CapturedDescendant[] } {
  const folders: CapturedDescendant[] = [];
  const files: CapturedDescendant[] = [];
  const visitedFolders = new Set<string>();
  const seenFiles = new Set<string>();

  const indexedFoldersByParent = new Map<string, Array<{ id: string; name: string }>>();
  const indexedFilesByParent = new Map<
    string,
    Array<{ id: string; name: string; kind: "markdown" | "other" }>
  >();

  if (index !== undefined) {
    for (const folder of index.folders) {
      const list = indexedFoldersByParent.get(folder.parentId) ?? [];
      list.push({ id: folder.id, name: folder.name });
      indexedFoldersByParent.set(folder.parentId, list);
    }
    for (const file of index.files) {
      const list = indexedFilesByParent.get(file.parentId) ?? [];
      list.push({ id: file.id, name: file.name, kind: "markdown" });
      indexedFilesByParent.set(file.parentId, list);
    }
    for (const image of index.images ?? []) {
      const list = indexedFilesByParent.get(image.parentId) ?? [];
      list.push({ id: image.id, name: image.name, kind: "other" });
      indexedFilesByParent.set(image.parentId, list);
    }
  }

  const walk = (folderId: string, prefix: string) => {
    if (visitedFolders.has(folderId)) {
      return;
    }
    visitedFolders.add(folderId);

    const children = queryClient.getQueryData<DriveNode[]>(childrenKey(folderId));
    if (children !== undefined) {
      for (const child of children) {
        const relPath = prefix.length === 0 ? child.name : `${prefix}/${child.name}`;
        if (child.kind === "folder") {
          if (!visitedFolders.has(child.id)) {
            folders.push({ oldId: child.id, relPath, kind: "folder" });
            walk(child.id, relPath);
          }
        } else if (!seenFiles.has(child.id)) {
          seenFiles.add(child.id);
          files.push({ oldId: child.id, relPath, kind: child.kind });
        }
      }
    }

    for (const childFolder of indexedFoldersByParent.get(folderId) ?? []) {
      const relPath = prefix.length === 0 ? childFolder.name : `${prefix}/${childFolder.name}`;
      if (!visitedFolders.has(childFolder.id)) {
        folders.push({ oldId: childFolder.id, relPath, kind: "folder" });
        walk(childFolder.id, relPath);
      }
    }
    for (const childFile of indexedFilesByParent.get(folderId) ?? []) {
      if (!seenFiles.has(childFile.id)) {
        seenFiles.add(childFile.id);
        const relPath = prefix.length === 0 ? childFile.name : `${prefix}/${childFile.name}`;
        files.push({ oldId: childFile.id, relPath, kind: childFile.kind });
      }
    }
  };

  walk(rootFolderId, "");
  return { folders, files };
}

function indexDescendantsByRelativePath(
  index: VaultIndex,
  rootFolderId: string,
): { folders: Map<string, FreshDescendant>; files: Map<string, FreshDescendant> } {
  const folders = new Map<string, FreshDescendant>();
  const files = new Map<string, FreshDescendant>();

  const foldersByParent = new Map<string, VaultIndex["folders"]>();
  const filesByParent = new Map<
    string,
    Array<{ id: string; name: string; kind: "markdown" | "other"; modifiedTime: string }>
  >();

  for (const folder of index.folders) {
    const list = foldersByParent.get(folder.parentId) ?? [];
    list.push(folder);
    foldersByParent.set(folder.parentId, list);
  }
  for (const file of index.files) {
    const list = filesByParent.get(file.parentId) ?? [];
    list.push({ ...file, kind: "markdown" });
    filesByParent.set(file.parentId, list);
  }
  for (const image of index.images ?? []) {
    const list = filesByParent.get(image.parentId) ?? [];
    list.push({ ...image, kind: "other" });
    filesByParent.set(image.parentId, list);
  }

  const visited = new Set<string>();
  const walk = (folderId: string, prefix: string) => {
    if (visited.has(folderId)) {
      return;
    }
    visited.add(folderId);
    for (const childFolder of foldersByParent.get(folderId) ?? []) {
      const relPath = prefix.length === 0 ? childFolder.name : `${prefix}/${childFolder.name}`;
      folders.set(relPath, {
        id: childFolder.id,
        name: childFolder.name,
        kind: "folder",
        modifiedTime: childFolder.modifiedTime,
      });
      walk(childFolder.id, relPath);
    }
    for (const childFile of filesByParent.get(folderId) ?? []) {
      const relPath = prefix.length === 0 ? childFile.name : `${prefix}/${childFile.name}`;
      files.set(relPath, {
        id: childFile.id,
        name: childFile.name,
        kind: childFile.kind,
        modifiedTime: childFile.modifiedTime,
      });
    }
  };

  walk(rootFolderId, "");
  return { folders, files };
}

/**
 * Moves the edits made while the ids of `nodes` changed in the database: they are stored right
 * after, under the old ids. The caller then drops the ones still waiting, so they all have to be
 * stored and moved first, until no edit was made during a whole pass. Answers the new ids of the
 * notes that had one.
 */
export async function moveLateEdits(
  syncQueue: SyncQueue | undefined,
  nodes: ReadonlyMap<string, DriveNode>,
  created?: CreatedFile,
): Promise<Set<string>> {
  const moved = new Set<string>();
  const oldIds = Array.from(nodes.keys());
  const countEdits = () =>
    oldIds.reduce((sum, id) => sum + (syncQueue?.writeGeneration(id) ?? 0), 0);
  let editsBefore: number;
  do {
    editsBefore = countEdits();
    await syncQueue?.settleWrites(oldIds);
    (await moveLatePendingWrites(nodes, created)).forEach((id) => moved.add(id));
  } while (countEdits() !== editsBefore);
  return moved;
}

/**
 * Remaps a folder's own ID and every descendant folder/file ID after a backend operation that
 * changes path-derived IDs (S3 folder rename or move).
 */
export async function remapFolderSubtreeIds(
  options: RemapFolderSubtreeOptions,
): Promise<RemapItemIdResult | null> {
  const { queryClient, syncQueue, oldFolderId, updatedFolder, completedOpId } = options;
  if (updatedFolder.id === oldFolderId) {
    return null;
  }

  const run = options.runSerialized ?? (<T>(fn: () => Promise<T>) => fn());
  const preIndex =
    queryClient.getQueryData<VaultIndex>(VAULT_INDEX_KEY) ?? (await readCachedVaultIndex());
  const captured = captureDescendantsByRelativePath(queryClient, oldFolderId, preIndex);

  // 1. Remap the folder's own ID across Dexie, React Query, expanded state, and listeners.
  const rootRemap = await run(() => remapItemIdInDb(oldFolderId, updatedFolder, { completedOpId }));
  options.onOpsRewritten?.(rootRemap.rewrittenOps);
  remapNodeId(queryClient, oldFolderId, rootRemap.displayNode, {
    preserveName: rootRemap.hasFollowUpRename,
  });
  await updateCachedVaultIndex((index) =>
    remappedInIndex(index, oldFolderId, rootRemap.displayNode, {
      preserveName: rootRemap.hasFollowUpRename,
    }),
  );
  remapExpandedFolder(oldFolderId, updatedFolder.id);
  options.onIdRemapped?.({
    localId: oldFolderId,
    realId: updatedFolder.id,
    node: rootRemap.displayNode,
    kind: "folder",
  });

  // 2. Refresh `/api/vault/index` and remap every descendant matched by relative path.
  let freshIndex: VaultIndex | undefined;
  try {
    freshIndex = await fetchVaultIndex();
  } catch {
    void queryClient.invalidateQueries({ queryKey: VAULT_INDEX_KEY, exact: true });
    void queryClient.invalidateQueries({ queryKey: childrenKey(updatedFolder.id), exact: true });
    return rootRemap;
  }

  const freshDescendants = indexDescendantsByRelativePath(freshIndex, updatedFolder.id);

  const nodes = new Map<string, DriveNode>();
  const match = (items: CapturedDescendant[], fresh: Map<string, FreshDescendant>) => {
    for (const { oldId, relPath } of items) {
      const node = fresh.get(relPath);
      if (node !== undefined && node.id !== oldId) {
        nodes.set(oldId, node);
      }
    }
  };
  match(captured.folders, freshDescendants.folders);
  match(captured.files, freshDescendants.files);

  if (nodes.size > 0) {
    const { items, withOutbox, rewrittenOps } = await run(() => remapItemIdsInDb(nodes));
    options.onOpsRewritten?.(rewrittenOps);

    const unsent = new Set(Array.from(withOutbox, (oldId) => nodes.get(oldId)!.id));
    // Nothing may wait between this and the transfer below.
    (await moveLateEdits(syncQueue, nodes)).forEach((id) => unsent.add(id));

    remapListings(
      queryClient,
      new Map(Array.from(items, ([oldId, { displayNode }]) => [oldId, displayNode])),
    );
    queryClient.setQueryData<VaultIndex>(VAULT_INDEX_KEY, freshIndex);

    for (const [oldId, { displayNode: node }] of items) {
      if (node.kind === "folder") {
        remapExpandedFolder(oldId, node.id);
        options.onIdRemapped?.({ localId: oldId, realId: node.id, node, kind: "folder" });
        continue;
      }
      const prevContent = queryClient.getQueryData(["files", oldId, "content"]);
      if (prevContent !== undefined) {
        queryClient.setQueryData(["files", node.id, "content"], prevContent);
        queryClient.removeQueries({ queryKey: ["files", oldId, "content"], exact: true });
      }
      syncQueue?.transferFileId(oldId, node.id);
      options.onIdRemapped?.({ localId: oldId, realId: node.id, node, kind: "file" });
      remapLockedNote(oldId, node.id);
      remapOpenFileId(oldId, node.id);
      remapRecentFile(oldId, node.id);
    }

    // No save goes on under an old id, so the edits of these notes have to be sent from here.
    for (const fileId of unsent) {
      void syncQueue?.flushFile(fileId, { force: true });
    }
  } else {
    queryClient.setQueryData<VaultIndex>(VAULT_INDEX_KEY, freshIndex);
  }
  await writeCachedVaultIndex(freshIndex);

  return rootRemap;
}
