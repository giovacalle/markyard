import {
  useQueryClient,
  type QueryCacheNotifyEvent,
  type QueryClient,
} from "@tanstack/react-query";
import { useCallback, useRef, useSyncExternalStore } from "react";
import type { DriveNode, VaultImageEntry, VaultIndex } from "./api";

/** Query key of the whole-vault folder and note index (`GET /api/vault/index`). */
export const VAULT_INDEX_KEY = ["vault", "index"] as const;

/** Query key of a folder's children, shared by the tree and anything that edits it. */
export function childrenKey(folderId: string) {
  return ["folders", folderId, "children"] as const;
}

/** `list` with the nodes of `replacements` in place of those old ids, each listed only once. */
export function replaceNodesInList(
  list: DriveNode[],
  replacements: ReadonlyMap<string, DriveNode>,
): DriveNode[] {
  if (!list.some((n) => replacements.has(n.id))) {
    return list;
  }
  const byId = new Map<string, DriveNode>();
  for (const n of list) {
    const replacement = replacements.get(n.id);
    const node = replacement ?? n;
    if (replacement !== undefined || !byId.has(node.id)) {
      byId.set(node.id, node);
    }
  }
  return Array.from(byId.values());
}

/** `list` followed by the nodes of `other` it does not have. */
export function mergeNodeLists(
  list: readonly DriveNode[],
  other: readonly DriveNode[],
): DriveNode[] {
  const byId = new Map(list.map((node) => [node.id, node]));
  for (const node of other) {
    if (!byId.has(node.id)) {
      byId.set(node.id, node);
    }
  }
  return Array.from(byId.values());
}

function listings(queryClient: QueryClient): [string, DriveNode[]][] {
  const out: [string, DriveNode[]][] = [];
  for (const [key, list] of queryClient.getQueriesData<DriveNode[]>({ queryKey: ["folders"] })) {
    if (list !== undefined && typeof key[1] === "string") {
      out.push([key[1], list]);
    }
  }
  return out;
}

/** Ids of the loaded folder listings that contain `id`. */
export function listingsContaining(queryClient: QueryClient, id: string): string[] {
  return listings(queryClient)
    .filter(([, list]) => list.some((node) => node.id === id))
    .map(([folderId]) => folderId);
}

/** A node already listed somewhere in the tree, or the root folder itself. */
export function findNode(queryClient: QueryClient, id: string): DriveNode | undefined {
  const root = queryClient.getQueryData<DriveNode>(["root"]);
  if (root?.id === id) {
    return root;
  }
  for (const [, list] of listings(queryClient)) {
    const hit = list.find((node) => node.id === id);
    if (hit) {
      return hit;
    }
  }
  return undefined;
}

/** The folder whose listing contains `id`, if the tree has loaded it. */
export function findParent(queryClient: QueryClient, id: string): DriveNode | undefined {
  for (const [folderId, list] of listings(queryClient)) {
    if (list.some((node) => node.id === id)) {
      return findNode(queryClient, folderId);
    }
  }
  return undefined;
}

/**
 * The folders from just below `rootId` down to the folder holding `id`, read from listings the tree
 * already has; `null` while some link of the chain is not loaded.
 */
export function knownAncestorIds(
  queryClient: QueryClient,
  rootId: string,
  id: string,
): string[] | null {
  const all = listings(queryClient);
  const chain: string[] = [];
  let current = id;
  for (let depth = 0; depth <= all.length; depth += 1) {
    const parent = all.find(([, list]) => list.some((node) => node.id === current))?.[0];
    if (parent === undefined) {
      return null;
    }
    if (parent === rootId) {
      return chain.reverse();
    }
    chain.push(parent);
    current = parent;
  }
  return null;
}

/**
 * `id`'s path below the root, e.g. `0Projects/markyard/README.md` (the root's own name left
 * out), from the listings already loaded; `null` while the chain is not known.
 */
export function relativePath(queryClient: QueryClient, rootId: string, id: string): string | null {
  const ancestors = knownAncestorIds(queryClient, rootId, id);
  if (ancestors === null) {
    return null;
  }
  const names: string[] = [];
  for (const nodeId of [...ancestors, id]) {
    const node = findNode(queryClient, nodeId);
    if (node === undefined) {
      return null;
    }
    names.push(node.name);
  }
  return names.join("/");
}

/**
 * Resolves a search hit's folder path (names below the root, as `/api/search` returns them) to
 * folder ids, loading each listing on the way. Among same-named folders it takes the one that
 * leads to `fileId`. `null` when the path no longer matches the tree.
 */
export async function ancestorIdsFromPath(
  rootId: string,
  path: readonly string[],
  fileId: string,
  loadChildren: (folderId: string) => Promise<DriveNode[]>,
): Promise<string[] | null> {
  const walk = async (folderId: string, depth: number): Promise<string[] | null> => {
    const children = await loadChildren(folderId);
    if (depth === path.length) {
      return children.some((node) => node.id === fileId) ? [] : null;
    }
    for (const child of children) {
      if (child.kind === "folder" && child.name === path[depth]) {
        const rest = await walk(child.id, depth + 1);
        if (rest !== null) {
          return [child.id, ...rest];
        }
      }
    }
    return null;
  };
  return walk(rootId, 0);
}

/**
 * Puts a freshly created node into its folder's listing without a refetch: a Drive listing right
 * after a create can still miss the new file.
 */
export function addChild(queryClient: QueryClient, folderId: string, node: DriveNode): void {
  queryClient.setQueryData<DriveNode[]>(childrenKey(folderId), (list) =>
    list === undefined ? list : [...list.filter((n) => n.id !== node.id), node],
  );
}

/** Replaces a renamed node in every cached folder listing that contains it. */
export function renameChild(queryClient: QueryClient, fileId: string, updated: DriveNode): void {
  for (const [folderId, list] of listings(queryClient)) {
    if (list.some((node) => node.id === fileId)) {
      queryClient.setQueryData<DriveNode[]>(
        childrenKey(folderId),
        list.map((node) => (node.id === fileId ? updated : node)),
      );
    }
  }
}

/** Removes a deleted node from every cached folder listing that contains it. */
export function removeChild(queryClient: QueryClient, fileId: string): void {
  for (const [folderId, list] of listings(queryClient)) {
    if (list.some((node) => node.id === fileId)) {
      queryClient.setQueryData<DriveNode[]>(
        childrenKey(folderId),
        list.filter((node) => node.id !== fileId),
      );
    }
  }
}

/**
 * Moves `node` between cached listings: out of every listing that holds it, into `toFolderId`'s
 * when that one is loaded (otherwise it shows once the folder is opened).
 */
export function moveChild(queryClient: QueryClient, node: DriveNode, toFolderId: string): void {
  removeChild(queryClient, node.id);
  addChild(queryClient, toFolderId, node);
}

/** Shows `nodes` in place of their old ids (the keys) in every loaded folder listing. */
export function remapListings(
  queryClient: QueryClient,
  nodes: ReadonlyMap<string, DriveNode>,
): void {
  // Merged before the ids change, so that a queued rename also shows where both lists have the node.
  for (const [oldId, { id, kind }] of nodes) {
    const children = queryClient.getQueryData<DriveNode[]>(childrenKey(oldId));
    if (kind === "folder" && children !== undefined && id !== oldId) {
      queryClient.setQueryData<DriveNode[]>(childrenKey(id), (existing) =>
        mergeNodeLists(existing ?? [], children),
      );
      queryClient.removeQueries({ queryKey: childrenKey(oldId), exact: true });
    }
  }
  for (const [folderId, list] of listings(queryClient)) {
    const next = replaceNodesInList(list, nodes);
    if (next !== list) {
      queryClient.setQueryData<DriveNode[]>(childrenKey(folderId), next);
    }
  }
}

/**
 * Remaps a temporary `local:` node id to Drive's real node across all loaded folder listings,
 * the folder's own children cache (when `realNode.kind === "folder"`), and `VAULT_INDEX_KEY`.
 */
export function remapNodeId(
  queryClient: QueryClient,
  localId: string,
  realNode: DriveNode,
  options?: { preserveName?: boolean },
): void {
  remapListings(queryClient, new Map([[localId, realNode]]));
  queryClient.setQueryData<VaultIndex>(VAULT_INDEX_KEY, (index) =>
    index === undefined ? index : remappedInIndex(index, localId, realNode, options),
  );
}

/** Returns a new `VaultIndex` with `oldId` remapped to `realNode` (repointing children if folder). */
export function remappedInIndex(
  index: VaultIndex,
  oldId: string,
  realNode: DriveNode,
  options?: { preserveName?: boolean },
): VaultIndex {
  const preserveName = options?.preserveName === true;
  const rewriteEntries = (
    entries: VaultIndex["folders"],
    isTargetCollection: boolean,
  ): VaultIndex["folders"] => {
    const out: VaultIndex["folders"] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      const parentId = entry.parentId === oldId ? realNode.id : entry.parentId;
      if (isTargetCollection && entry.id === oldId) {
        if (!seen.has(realNode.id)) {
          seen.add(realNode.id);
          out.push({
            id: realNode.id,
            name: preserveName ? entry.name : realNode.name,
            parentId,
            modifiedTime: realNode.modifiedTime,
          });
        }
      } else if (!seen.has(entry.id)) {
        seen.add(entry.id);
        out.push(parentId === entry.parentId ? entry : { ...entry, parentId });
      }
    }
    return out;
  };
  const nextImages =
    index.images === undefined
      ? undefined
      : index.images.map((entry) =>
          entry.parentId === oldId ? { ...entry, parentId: realNode.id } : entry,
        );
  return {
    ...index,
    folders: rewriteEntries(index.folders, realNode.kind === "folder"),
    files: rewriteEntries(index.files, realNode.kind === "markdown"),
    ...(nextImages !== undefined ? { images: nextImages } : {}),
  };
}

/** Inserts or updates an image entry inside `VAULT_INDEX_KEY` when the vault index is cached. */
export function upsertVaultIndexImage(queryClient: QueryClient, entry: VaultImageEntry): void {
  queryClient.setQueryData<VaultIndex>(VAULT_INDEX_KEY, (index) => {
    if (index === undefined) {
      return index;
    }
    const existing = index.images ?? [];
    return {
      ...index,
      images: [...existing.filter((img) => img.id !== entry.id), entry],
    };
  });
}

/** Inserts or updates `node` inside `VAULT_INDEX_KEY` when the vault index is cached. */
export function upsertVaultIndexNode(
  queryClient: QueryClient,
  parentId: string,
  node: DriveNode,
): void {
  if (node.kind === "other") {
    return;
  }
  queryClient.setQueryData<VaultIndex>(VAULT_INDEX_KEY, (index) => {
    if (index === undefined) {
      return index;
    }
    const entry = {
      id: node.id,
      name: node.name,
      parentId,
      modifiedTime: node.modifiedTime,
    };
    if (node.kind === "folder") {
      return {
        ...index,
        folders: [...index.folders.filter((f) => f.id !== node.id), entry],
      };
    }
    return {
      ...index,
      files: [...index.files.filter((f) => f.id !== node.id), entry],
    };
  });
}

/** Returns a new `VaultIndex` with `id`'s name (and optional `modifiedTime`) updated. */
export function renamedInIndex(
  index: VaultIndex,
  id: string,
  name: string,
  modifiedTime?: string,
): VaultIndex {
  const update = <T extends { id: string; name: string; modifiedTime: string }>(entry: T): T =>
    entry.id === id
      ? { ...entry, name, ...(modifiedTime !== undefined ? { modifiedTime } : {}) }
      : entry;
  return {
    ...index,
    folders: index.folders.map(update),
    files: index.files.map(update),
    ...(index.images !== undefined ? { images: index.images.map(update) } : {}),
  };
}

/** Updates a node's name in `VAULT_INDEX_KEY` when the vault index is cached. */
export function renameInVaultIndex(
  queryClient: QueryClient,
  id: string,
  name: string,
  modifiedTime?: string,
): void {
  queryClient.setQueryData<VaultIndex>(VAULT_INDEX_KEY, (index) =>
    index === undefined ? index : renamedInIndex(index, id, name, modifiedTime),
  );
}

/** Returns a new `VaultIndex` with `id`'s `parentId` moved to `toParentId`. */
export function movedInIndex(index: VaultIndex, id: string, toParentId: string): VaultIndex {
  const reparent = <T extends { id: string; parentId: string }>(entry: T): T =>
    entry.id === id ? { ...entry, parentId: toParentId } : entry;
  return {
    ...index,
    folders: index.folders.map(reparent),
    files: index.files.map(reparent),
    ...(index.images !== undefined ? { images: index.images.map(reparent) } : {}),
  };
}

/** Updates a node's `parentId` in `VAULT_INDEX_KEY` when the vault index is cached. */
export function moveInVaultIndex(queryClient: QueryClient, id: string, toParentId: string): void {
  queryClient.setQueryData<VaultIndex>(VAULT_INDEX_KEY, (index) =>
    index === undefined ? index : movedInIndex(index, id, toParentId),
  );
}

/**
 * Returns a new `VaultIndex` with `id`, any given descendant ids, and every folder/file/image
 * nested beneath dropped folders removed.
 */
export function removedFromIndex(
  index: VaultIndex,
  id: string,
  descendantIds?: { folderIds?: readonly string[]; fileIds?: readonly string[] },
): VaultIndex {
  const dropFolders = new Set<string>([id, ...(descendantIds?.folderIds ?? [])]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const folder of index.folders) {
      if (dropFolders.has(folder.parentId) && !dropFolders.has(folder.id)) {
        dropFolders.add(folder.id);
        grew = true;
      }
    }
  }
  const dropFiles = new Set<string>([id, ...(descendantIds?.fileIds ?? [])]);
  return {
    ...index,
    folders: index.folders.filter((f) => !dropFolders.has(f.id)),
    files: index.files.filter((f) => !dropFiles.has(f.id) && !dropFolders.has(f.parentId)),
    ...(index.images !== undefined
      ? {
          images: index.images.filter(
            (img) => !dropFiles.has(img.id) && !dropFolders.has(img.parentId),
          ),
        }
      : {}),
  };
}

/** Removes `id` (and any given descendant ids) from `VAULT_INDEX_KEY` when cached. */
export function removeFromVaultIndex(
  queryClient: QueryClient,
  id: string,
  descendantIds?: { folderIds?: readonly string[]; fileIds?: readonly string[] },
): void {
  queryClient.setQueryData<VaultIndex>(VAULT_INDEX_KEY, (index) =>
    index === undefined ? index : removedFromIndex(index, id, descendantIds),
  );
}

export interface FolderEntry {
  id: string;
  name: string;
  /** `null` for the root folder. */
  parentId: string | null;
}

/** Every folder the app knows: the root, the vault index (when fetched) and loaded listings. */
export function knownFolders(queryClient: QueryClient): Map<string, FolderEntry> {
  const folders = new Map<string, FolderEntry>();
  const index = queryClient.getQueryData<VaultIndex>(VAULT_INDEX_KEY);
  for (const folder of index?.folders ?? []) {
    folders.set(folder.id, { id: folder.id, name: folder.name, parentId: folder.parentId });
  }
  for (const [folderId, list] of listings(queryClient)) {
    for (const node of list) {
      if (node.kind === "folder") {
        folders.set(node.id, { id: node.id, name: node.name, parentId: folderId });
      }
    }
  }
  const root = queryClient.getQueryData<DriveNode>(["root"]);
  if (root !== undefined) {
    folders.set(root.id, { id: root.id, name: root.name, parentId: null });
  }
  return folders;
}

/** The folder holding `id`, from loaded listings or else the vault index. */
export function knownParentId(queryClient: QueryClient, id: string): string | undefined {
  for (const [folderId, list] of listings(queryClient)) {
    if (list.some((node) => node.id === id)) {
      return folderId;
    }
  }
  const index = queryClient.getQueryData<VaultIndex>(VAULT_INDEX_KEY);
  return (
    index?.files.find((file) => file.id === id)?.parentId ??
    index?.folders.find((folder) => folder.id === id)?.parentId
  );
}

/** Folder ids from `id` up to the root (inclusive), or `null` when the chain leaves the vault. */
function chainToRoot(
  folders: ReadonlyMap<string, FolderEntry>,
  rootId: string,
  id: string,
): string[] | null {
  const chain: string[] = [];
  let current: string | null = id;
  while (current !== null) {
    if (chain.includes(current)) {
      return null;
    }
    chain.push(current);
    if (current === rootId) {
      return chain;
    }
    current = folders.get(current)?.parentId ?? null;
  }
  return null;
}

/**
 * Like `knownAncestorIds`, but also follows the vault index (when fetched), so it finds notes in
 * folders the tree never listed; `null` while neither knows the chain.
 */
export function indexedAncestorIds(
  queryClient: QueryClient,
  rootId: string,
  id: string,
): string[] | null {
  const known = knownAncestorIds(queryClient, rootId, id);
  if (known !== null) {
    return known;
  }
  const parentId = knownParentId(queryClient, id);
  if (parentId === undefined) {
    return null;
  }
  const chain = chainToRoot(knownFolders(queryClient), rootId, parentId);
  return chain === null ? null : chain.slice(0, -1).reverse();
}

export interface MoveItem {
  id: string;
  kind: DriveNode["kind"];
  /** The folder holding the item now, when known. */
  parentId?: string;
}

/** Whether `item` may move into `targetId`: not its current folder, nor itself or a subfolder. */
export function canMoveInto(
  folders: ReadonlyMap<string, FolderEntry>,
  rootId: string,
  item: MoveItem,
  targetId: string,
): boolean {
  if (targetId === item.parentId || targetId === item.id) {
    return false;
  }
  const chain = chainToRoot(folders, rootId, targetId);
  if (chain === null) {
    return false;
  }
  return item.kind !== "folder" || !chain.includes(item.id);
}

export interface MoveTarget {
  id: string;
  name: string;
  /** Readable path from the root, e.g. `Notes / Projects / 2026`. */
  path: string;
}

/** Every folder `item` can move into, with readable paths, sorted by path. */
export function moveTargets(
  folders: ReadonlyMap<string, FolderEntry>,
  rootId: string,
  item: MoveItem,
): MoveTarget[] {
  const out: MoveTarget[] = [];
  for (const folder of folders.values()) {
    if (!canMoveInto(folders, rootId, item, folder.id)) {
      continue;
    }
    const chain = chainToRoot(folders, rootId, folder.id) ?? [];
    const path = chain
      .reverse()
      .map((id) => folders.get(id)?.name ?? "")
      .join(" / ");
    out.push({ id: folder.id, name: folder.name, path });
  }
  const collator = new Intl.Collator("en", { sensitivity: "accent", numeric: true });
  return out.sort(
    (a, b) => (a.id === rootId ? -1 : b.id === rootId ? 1 : 0) || collator.compare(a.path, b.path),
  );
}

/** Names currently cached in a folder's listing, or an empty list if not loaded yet. */
export function getFolderChildNames(queryClient: QueryClient, folderId: string): string[] {
  const list = queryClient.getQueryData<DriveNode[]>(childrenKey(folderId));
  return list === undefined ? [] : list.map((node) => node.name);
}

/** Collects `folderId` plus all cached descendant folder and file ids under it (tree + vault index). */
export function collectDescendantIds(
  queryClient: QueryClient,
  folderId: string,
): { folderIds: string[]; fileIds: string[] } {
  const folderIds: string[] = [];
  const fileIds: string[] = [];
  const visitedFolders = new Set<string>();
  const seenFiles = new Set<string>();

  const index = queryClient.getQueryData<VaultIndex>(VAULT_INDEX_KEY);
  const indexedFoldersByParent = new Map<string, string[]>();
  const indexedFilesByParent = new Map<string, string[]>();
  if (index !== undefined) {
    for (const folder of index.folders) {
      const list = indexedFoldersByParent.get(folder.parentId) ?? [];
      list.push(folder.id);
      indexedFoldersByParent.set(folder.parentId, list);
    }
    for (const file of index.files) {
      const list = indexedFilesByParent.get(file.parentId) ?? [];
      list.push(file.id);
      indexedFilesByParent.set(file.parentId, list);
    }
  }

  const walk = (id: string) => {
    if (visitedFolders.has(id)) {
      return;
    }
    visitedFolders.add(id);
    folderIds.push(id);
    const children = queryClient.getQueryData<DriveNode[]>(childrenKey(id));
    if (children !== undefined) {
      for (const child of children) {
        if (child.kind === "folder") {
          walk(child.id);
        } else if (!seenFiles.has(child.id)) {
          seenFiles.add(child.id);
          fileIds.push(child.id);
        }
      }
    }
    for (const childFolderId of indexedFoldersByParent.get(id) ?? []) {
      walk(childFolderId);
    }
    for (const childFileId of indexedFilesByParent.get(id) ?? []) {
      if (!seenFiles.has(childFileId)) {
        seenFiles.add(childFileId);
        fileIds.push(childFileId);
      }
    }
  };

  walk(folderId);
  return { folderIds, fileIds };
}

export interface IndexedNote {
  node: DriveNode;
  folderId: string;
  path: string[];
}

export interface IndexedFolder {
  node: DriveNode;
  path: string[];
}

/** Collects every Markdown note and subfolder currently cached in the tree, with folder paths. */
export function collectIndexedTree(queryClient: QueryClient): {
  notes: IndexedNote[];
  folders: IndexedFolder[];
} {
  const root = queryClient.getQueryData<DriveNode>(["root"]);
  const byFolder = new Map<string, DriveNode[]>();
  for (const [folderId, list] of listings(queryClient)) {
    byFolder.set(folderId, list);
  }

  const notes: IndexedNote[] = [];
  const folders: IndexedFolder[] = [];
  const seenFiles = new Set<string>();
  const visitedFolders = new Set<string>();

  const walk = (folderId: string, path: string[]) => {
    if (visitedFolders.has(folderId)) {
      return;
    }
    visitedFolders.add(folderId);
    const children = byFolder.get(folderId);
    if (!children) {
      return;
    }
    for (const child of children) {
      if (child.kind === "folder") {
        const nextPath = [...path, child.name];
        folders.push({ node: child, path });
        walk(child.id, nextPath);
      } else if (child.kind === "markdown" && !seenFiles.has(child.id)) {
        seenFiles.add(child.id);
        notes.push({ node: child, folderId, path });
      }
    }
  };

  if (root) {
    walk(root.id, []);
  }
  for (const [folderId, children] of byFolder) {
    if (visitedFolders.has(folderId)) {
      continue;
    }
    for (const child of children) {
      if (child.kind === "markdown" && !seenFiles.has(child.id)) {
        seenFiles.add(child.id);
        notes.push({ node: child, folderId, path: [] });
      }
    }
  }

  return { notes, folders };
}

/** Finds a Markdown file in a specific cached folder by case-insensitive name. */
export function findNoteByNameInFolder(
  queryClient: QueryClient,
  folderId: string,
  name: string,
): DriveNode | undefined {
  const list = queryClient.getQueryData<DriveNode[]>(childrenKey(folderId));
  if (!list) {
    return undefined;
  }
  const target = name.toLowerCase();
  return list.find((node) => node.kind === "markdown" && node.name.toLowerCase() === target);
}

/**
 * Folder name segments of `id` below the root (e.g. `["Projects", "2026"]`), `[]` for root-level
 * items, or `null` while its ancestor chain is not known yet.
 */
export function knownFolderSegments(queryClient: QueryClient, id: string): string[] | null {
  const root = queryClient.getQueryData<DriveNode>(["root"]);
  if (root === undefined) {
    return null;
  }
  const ancestors = indexedAncestorIds(queryClient, root.id, id);
  if (ancestors === null) {
    return null;
  }
  if (ancestors.length === 0) {
    return [];
  }
  const folders = knownFolders(queryClient);
  const names: string[] = [];
  for (const folderId of ancestors) {
    const name = folders.get(folderId)?.name ?? findNode(queryClient, folderId)?.name;
    if (name === undefined) {
      return null;
    }
    names.push(name);
  }
  return names;
}

/**
 * Folder name segments of `folderId` itself below the root (`[]` for the root folder), or `null`
 * while its chain to the root is not known.
 */
export function knownFolderSegmentsOfFolder(
  queryClient: QueryClient,
  folderId: string,
): string[] | null {
  const root = queryClient.getQueryData<DriveNode>(["root"]);
  if (root === undefined) {
    return null;
  }
  if (folderId === root.id) {
    return [];
  }
  const folders = knownFolders(queryClient);
  const chain = chainToRoot(folders, root.id, folderId);
  if (chain === null) {
    return null;
  }
  const ids = chain.slice(0, -1).reverse();
  const names: string[] = [];
  for (const id of ids) {
    const name = folders.get(id)?.name ?? findNode(queryClient, id)?.name;
    if (name === undefined) {
      return null;
    }
    names.push(name);
  }
  return names;
}

/**
 * Readable folder path of `id` below the root (e.g. `Projects / 2026`), `""` for root-level
 * items, or `null` while its ancestor chain is not known yet.
 */
export function knownFolderPath(queryClient: QueryClient, id: string): string | null {
  const segments = knownFolderSegments(queryClient, id);
  return segments === null ? null : segments.join(" / ");
}

/** Whether a query's data may have changed; false for a fetch that starts, fails or is invalidated. */
export function isDataUpdate(event: QueryCacheNotifyEvent): boolean {
  return (
    event.type === "updated" &&
    (event.action.type === "success" || event.action.type === "setState")
  );
}

/**
 * Calls `onChange` when the root, a folder listing or the vault index changes or leaves the cache,
 * once for all the changes made in one go.
 */
export function subscribeToTree(queryClient: QueryClient, onChange: () => void): () => void {
  let active = true;
  let scheduled = false;
  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (scheduled || (event.type !== "removed" && !isDataUpdate(event))) {
      return;
    }
    const key = event.query.queryKey;
    if (key[0] === "root" || key[0] === "folders" || (key[0] === "vault" && key[1] === "index")) {
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (active) {
          onChange();
        }
      });
    }
  });
  return () => {
    active = false;
    unsubscribe();
  };
}

/** Reactive lookup of a node's name across cached tree listings. */
export function useNodeName(id: string): string | undefined {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (onChange: () => void) => subscribeToTree(queryClient, onChange),
    [queryClient],
  );
  const getSnapshot = useCallback(() => findNode(queryClient, id)?.name, [queryClient, id]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Reactive lookup of a node's folder path below the root (`""` at root, `null` when unknown). */
export function useNodeFolderPath(id: string): string | null {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (onChange: () => void) => subscribeToTree(queryClient, onChange),
    [queryClient],
  );
  const getSnapshot = useCallback(() => knownFolderPath(queryClient, id), [queryClient, id]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Reactive lookup of a node's folder segments below the root (`[]` at root, `null` when unknown). */
export function useNodeFolderSegments(id: string): readonly string[] | null {
  const queryClient = useQueryClient();
  const prevRef = useRef<readonly string[] | null>(null);
  const subscribe = useCallback(
    (onChange: () => void) => subscribeToTree(queryClient, onChange),
    [queryClient],
  );
  const getSnapshot = useCallback(() => {
    const next = knownFolderSegments(queryClient, id);
    const prev = prevRef.current;
    if (
      prev !== null &&
      next !== null &&
      prev.length === next.length &&
      prev.every((seg, i) => seg === next[i])
    ) {
      return prev;
    }
    prevRef.current = next;
    return next;
  }, [queryClient, id]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
