import type { QueryClient } from "@tanstack/react-query";
import { fetchVaultIndex, type DriveNode, type VaultIndex } from "./api";
import { remapRecentFile } from "./commandSearch";
import {
  readCachedVaultIndex,
  remapItemIdInDb,
  updateCachedVaultIndex,
  writeCachedVaultIndex,
  type PendingOp,
  type RemapItemIdResult,
} from "./localCache";
import { remapLockedNote } from "./lockedNotes";
import { remapOpenFileId } from "./openDocument";
import type { SyncQueue } from "./syncQueue";
import {
  childrenKey,
  collectDescendantIds,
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

  for (const descFolder of captured.folders) {
    const matched = freshDescendants.folders.get(descFolder.relPath);
    if (matched === undefined || matched.id === descFolder.oldId) {
      continue;
    }
    const newNode: DriveNode = {
      id: matched.id,
      name: matched.name,
      kind: "folder",
      modifiedTime: matched.modifiedTime,
    };
    const remap = await run(() => remapItemIdInDb(descFolder.oldId, newNode));
    options.onOpsRewritten?.(remap.rewrittenOps);
    remapNodeId(queryClient, descFolder.oldId, remap.displayNode, {
      preserveName: remap.hasFollowUpRename,
    });
    remapExpandedFolder(descFolder.oldId, matched.id);
    options.onIdRemapped?.({
      localId: descFolder.oldId,
      realId: matched.id,
      node: remap.displayNode,
      kind: "folder",
    });
  }

  for (const descFile of captured.files) {
    const matched = freshDescendants.files.get(descFile.relPath);
    if (matched === undefined || matched.id === descFile.oldId) {
      continue;
    }
    const newNode: DriveNode = {
      id: matched.id,
      name: matched.name,
      kind: matched.kind,
      modifiedTime: matched.modifiedTime,
    };
    const remap = await run(() => remapItemIdInDb(descFile.oldId, newNode));
    options.onOpsRewritten?.(remap.rewrittenOps);
    remapNodeId(queryClient, descFile.oldId, remap.displayNode, {
      preserveName: remap.hasFollowUpRename,
    });

    const prevContent = queryClient.getQueryData<{ text: string; revision: string }>([
      "files",
      descFile.oldId,
      "content",
    ]);
    if (prevContent !== undefined) {
      queryClient.setQueryData(["files", matched.id, "content"], prevContent);
      queryClient.removeQueries({ queryKey: ["files", descFile.oldId, "content"], exact: true });
    }
    syncQueue?.transferFileId(descFile.oldId, matched.id);
    options.onIdRemapped?.({
      localId: descFile.oldId,
      realId: matched.id,
      node: remap.displayNode,
      kind: "file",
    });
    remapLockedNote(descFile.oldId, matched.id);
    remapOpenFileId(descFile.oldId, matched.id);
    remapRecentFile(descFile.oldId, matched.id);
  }

  queryClient.setQueryData<VaultIndex>(VAULT_INDEX_KEY, freshIndex);
  await writeCachedVaultIndex(freshIndex);

  return rootRemap;
}
