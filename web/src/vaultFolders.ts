import type { QueryClient } from "@tanstack/react-query";
import { type DriveNode, fetchChildren, isTransientError } from "./api";
import { parseFolderPath } from "./folderPath";
import { CACHE_STALE_TIMESTAMP, localCacheToken, writeCachedFolder } from "./localCache";
import { isLocalId } from "./localIds";
import type { OpsQueue } from "./opsQueue";
import { childrenKey, type FolderEntry } from "./treeCache";

/**
 * Picks the first folder whose name matches `segment`: exact case first, then case-insensitive.
 */
export function matchFolderByName<T extends { name: string }>(
  folders: readonly T[],
  segment: string,
): T | undefined {
  let caseInsensitiveMatch: T | undefined;
  const targetLower = segment.toLowerCase();
  for (const folder of folders) {
    if (folder.name === segment) {
      return folder;
    }
    if (caseInsensitiveMatch === undefined && folder.name.toLowerCase() === targetLower) {
      caseInsensitiveMatch = folder;
    }
  }
  return caseInsensitiveMatch;
}

const FOLDER_PATH_COLLATOR = new Intl.Collator("en", { sensitivity: "accent", numeric: true });

/**
 * Lists every addressable vault folder below `rootId` as a sorted, deduplicated vault-relative
 * path (e.g. `Meta`, `Meta/Templates`). Skips the vault root itself, disconnected or cyclic
 * entries, and folders whose names contain `/` or fail the shared path validator.
 */
export function listVaultFolderPaths(
  folders: ReadonlyMap<string, FolderEntry>,
  rootId: string,
): string[] {
  const unique = new Set<string>();
  for (const folder of folders.values()) {
    if (folder.id === rootId) {
      continue;
    }
    const segments: string[] = [];
    const visited = new Set<string>();
    let current: FolderEntry | undefined = folder;
    let reachesRoot = false;
    let valid = true;
    while (current !== undefined) {
      if (visited.has(current.id)) {
        break;
      }
      visited.add(current.id);
      if (current.name.includes("/") || current.name.trim() !== current.name) {
        valid = false;
        break;
      }
      segments.push(current.name);
      if (current.parentId === rootId) {
        reachesRoot = true;
        break;
      }
      current = current.parentId !== null ? folders.get(current.parentId) : undefined;
    }
    if (!reachesRoot || !valid) {
      continue;
    }
    segments.reverse();
    const parsed = parseFolderPath(segments.join("/"), { allowEmpty: false });
    if (parsed.ok) {
      unique.add(parsed.normalized);
    }
  }
  return Array.from(unique).sort((a, b) => FOLDER_PATH_COLLATOR.compare(a, b));
}

/**
 * Finds the child folder matching `segment`: exact case first, then case-insensitive.
 * Only `kind === "folder"` nodes match.
 */
export function matchFolderChild(
  children: readonly DriveNode[],
  segment: string,
): DriveNode | undefined {
  return matchFolderByName(
    children.filter((node) => node.kind === "folder"),
    segment,
  );
}

export interface FolderMapResolution {
  /** The resolved folder entry. */
  folder: FolderEntry;
  /** Folder ids from `rootId` down to `folder` (inclusive). */
  pathIds: string[];
  /** Folder entries matched below `rootId`, in order. */
  nodes: FolderEntry[];
}

/**
 * Walks a `FolderEntry` map from `rootId` along a non-empty vault-relative `path`, matching each
 * segment case-insensitively with exact case preferred. Returns `null` when `path` is invalid or
 * any segment is absent.
 */
export function resolveFolderInMap(
  folders: ReadonlyMap<string, FolderEntry>,
  rootId: string,
  path: string,
): FolderMapResolution | null {
  const parsed = parseFolderPath(path, { allowEmpty: false });
  if (!parsed.ok) {
    return null;
  }

  const byParent = new Map<string, FolderEntry[]>();
  for (const folder of folders.values()) {
    if (folder.parentId === null) {
      continue;
    }
    const siblings = byParent.get(folder.parentId);
    if (siblings === undefined) {
      byParent.set(folder.parentId, [folder]);
    } else {
      siblings.push(folder);
    }
  }

  let currentId = rootId;
  const pathIds: string[] = [rootId];
  const nodes: FolderEntry[] = [];
  for (const segment of parsed.segments) {
    const siblings = byParent.get(currentId);
    if (siblings === undefined) {
      return null;
    }
    const next = matchFolderByName(siblings, segment);
    if (next === undefined) {
      return null;
    }
    currentId = next.id;
    pathIds.push(next.id);
    nodes.push(next);
  }

  return { folder: nodes[nodes.length - 1], pathIds, nodes };
}

/**
 * Synchronously resolves a non-empty attachments folder `path` from `rootId` across cached
 * `childrenKey` listings (case-insensitive, exact case preferred), returning its folder id or
 * `null` when any segment is missing or unloaded.
 */
export function resolveAttachmentsFolderId(
  queryClient: QueryClient,
  rootId: string,
  attachmentsFolder: string,
): string | null {
  const result = resolveVaultFolderSync(queryClient, attachmentsFolder, {
    rootId,
    allowEmpty: false,
  });
  return result.status === "found" ? result.folder.id : null;
}

/** Collects `targetId` and every known descendant folder id beneath it in `folders`. */
export function folderSubtreeIds(
  folders: ReadonlyMap<string, FolderEntry>,
  targetId: string,
): Set<string> {
  const byParent = new Map<string, string[]>();
  for (const folder of folders.values()) {
    if (folder.parentId === null) {
      continue;
    }
    const list = byParent.get(folder.parentId);
    if (list === undefined) {
      byParent.set(folder.parentId, [folder.id]);
    } else {
      list.push(folder.id);
    }
  }
  const hidden = new Set<string>([targetId]);
  const queue = [targetId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const childId of byParent.get(current) ?? []) {
      if (!hidden.has(childId)) {
        hidden.add(childId);
        queue.push(childId);
      }
    }
  }
  return hidden;
}

/**
 * Copy of `folders` without the resolved attachments folder (matched case-insensitively with exact
 * case preferred along `attachmentsFolder`) or any subfolder under it. Ancestor folders stay visible.
 */
export function withoutAttachmentsFolder(
  folders: ReadonlyMap<string, FolderEntry>,
  rootId: string,
  attachmentsFolder: string,
): Map<string, FolderEntry> {
  const resolved = resolveFolderInMap(folders, rootId, attachmentsFolder);
  if (resolved === null) {
    return new Map(folders);
  }
  const hidden = folderSubtreeIds(folders, resolved.folder.id);
  const out = new Map<string, FolderEntry>();
  for (const [id, folder] of folders) {
    if (!hidden.has(id)) {
      out.set(id, folder);
    }
  }
  return out;
}

export type VaultFolderResolution =
  | {
      status: "found";
      /** The resolved folder node (equals the vault root when `path` is empty with `allowEmpty`). */
      folder: DriveNode;
      /** Folder ids from the vault root down to `folder` (inclusive). */
      pathIds: string[];
      /** Folder nodes below the vault root (excluding the root), in order. */
      nodes: DriveNode[];
    }
  | {
      status: "missing";
      /** Folder ids traversed from the vault root down to the parent where `missingSegment` was absent. */
      pathIds: string[];
      /** Folder nodes matched below the vault root before the missing segment. */
      nodes: DriveNode[];
      /** The first segment that was not found. */
      missingSegment: string;
      /** Remaining segments starting with `missingSegment`. */
      missingSegments: string[];
    }
  | {
      status: "unknown";
      /** Folder ids traversed so far (empty when the vault root itself is not loaded). */
      pathIds: string[];
      /** Folder nodes matched below the vault root before the unloaded listing. */
      nodes: DriveNode[];
      /** The folder whose listing was unavailable, or `null` when the vault root is not loaded. */
      unloadedFolderId: string | null;
      /** Remaining segments not yet resolved because of the unloaded listing. */
      remainingSegments: string[];
    };

export interface ResolveVaultFolderSyncOptions {
  /** Allow an empty path to resolve to the vault root. */
  allowEmpty?: boolean;
  /** Override the starting root folder id instead of reading `["root"]` from the query cache. */
  rootId?: string;
}

/**
 * Synchronously walks cached folder listings from the vault root along `path`, matching
 * case-insensitively with exact case preferred. Never touches the network.
 */
export function resolveVaultFolderSync(
  queryClient: QueryClient,
  path: string,
  options?: ResolveVaultFolderSyncOptions,
): VaultFolderResolution {
  const parsed = parseFolderPath(path, { allowEmpty: options?.allowEmpty });
  if (!parsed.ok) {
    return {
      status: "missing",
      pathIds: [],
      nodes: [],
      missingSegment: path,
      missingSegments: [],
    };
  }

  const cachedRoot = queryClient.getQueryData<DriveNode>(["root"]);
  const startId = options?.rootId ?? cachedRoot?.id;
  if (startId === undefined) {
    return {
      status: "unknown",
      pathIds: [],
      nodes: [],
      unloadedFolderId: null,
      remainingSegments: parsed.segments,
    };
  }

  if (parsed.segments.length === 0) {
    if (cachedRoot === undefined || cachedRoot.id !== startId) {
      return {
        status: "unknown",
        pathIds: [],
        nodes: [],
        unloadedFolderId: null,
        remainingSegments: [],
      };
    }
    return {
      status: "found",
      folder: cachedRoot,
      pathIds: [cachedRoot.id],
      nodes: [],
    };
  }

  let currentId = startId;
  let current: DriveNode | undefined;
  const pathIds: string[] = [startId];
  const nodes: DriveNode[] = [];

  for (let i = 0; i < parsed.segments.length; i += 1) {
    const segment = parsed.segments[i];
    const cached = queryClient.getQueryData<DriveNode[]>(childrenKey(currentId));
    if (cached === undefined) {
      if (isLocalId(currentId)) {
        return {
          status: "missing",
          pathIds,
          nodes,
          missingSegment: segment,
          missingSegments: parsed.segments.slice(i),
        };
      }
      return {
        status: "unknown",
        pathIds,
        nodes,
        unloadedFolderId: currentId,
        remainingSegments: parsed.segments.slice(i),
      };
    }

    const next = matchFolderChild(cached, segment);
    if (next === undefined) {
      return {
        status: "missing",
        pathIds,
        nodes,
        missingSegment: segment,
        missingSegments: parsed.segments.slice(i),
      };
    }

    currentId = next.id;
    current = next;
    pathIds.push(next.id);
    nodes.push(next);
  }

  return {
    status: "found",
    folder: current!,
    pathIds,
    nodes,
  };
}

export interface LoadFolderChildrenOptions {
  signal?: AbortSignal;
  opsQueue?: OpsQueue;
  /** Wraps synchronous `queryClient.setQueryData` writes made when caching a fetched listing. */
  onCacheWrite?: (write: () => void) => void;
  /** Force a network refetch even when a fresh cached listing exists. */
  force?: boolean;
}

/**
 * Whether `folderId`'s cached listing is absent, invalidated (e.g. by Drive changes), or seeded
 * with `CACHE_STALE_TIMESTAMP` (e.g. hydrated from IndexedDB or seeded offline).
 */
export function isListingStale(queryClient: QueryClient, folderId: string): boolean {
  const state = queryClient.getQueryState<DriveNode[]>(childrenKey(folderId));
  if (state === undefined || state.data === undefined) {
    return true;
  }
  return state.isInvalidated || state.dataUpdatedAt <= CACHE_STALE_TIMESTAMP;
}

/**
 * Returns `folderId`'s fresh cached children listing, or fetches it from Drive (overlaying any
 * pending offline ops when `opsQueue` is provided) and stores it in both TanStack Query and
 * IndexedDB. Uses `queryClient.fetchQuery` when `onCacheWrite` is not supplied so concurrent
 * callers, including a query observer that mounts mid-fetch, share a single request. Aborting
 * `signal` rejects only this caller; the shared request still finishes and caches its listing
 * for whoever else waits on it, unless the local cache was cleared meanwhile. Never fetches `local:` folder ids over HTTP.
 */
export async function loadFolderChildren(
  queryClient: QueryClient,
  folderId: string,
  options?: LoadFolderChildrenOptions,
): Promise<DriveNode[]> {
  const cached = queryClient.getQueryData<DriveNode[]>(childrenKey(folderId));
  if (isLocalId(folderId)) {
    return cached ?? [];
  }
  if (!options?.force && cached !== undefined && !isListingStale(queryClient, folderId)) {
    return cached;
  }

  const fetchListing = async (signal?: AbortSignal): Promise<DriveNode[]> => {
    // A listing nobody cancels can finish after sign out; the token keeps it out of the cleared cache.
    const cacheToken = localCacheToken();
    const raw = await fetchChildren(folderId, signal);
    const children =
      options?.opsQueue !== undefined ? options.opsQueue.overlayListing(folderId, raw) : raw;
    void writeCachedFolder(folderId, children, cacheToken);
    return children;
  };

  if (options?.onCacheWrite !== undefined) {
    const children = await fetchListing(options.signal);
    options.onCacheWrite(() => queryClient.setQueryData(childrenKey(folderId), children));
    return children;
  }

  const callerSignal = options?.signal;
  callerSignal?.throwIfAborted();
  const shared = queryClient.fetchQuery({
    queryKey: childrenKey(folderId),
    queryFn: ({ signal }) => fetchListing(signal),
    staleTime: 0,
    retry: false,
  });
  if (callerSignal === undefined) {
    return shared;
  }
  return new Promise<DriveNode[]>((resolve, reject) => {
    const onAbort = () => reject(callerSignal.reason);
    callerSignal.addEventListener("abort", onAbort, { once: true });
    shared.then(resolve, reject).finally(() => {
      callerSignal.removeEventListener("abort", onAbort);
    });
  });
}

export interface ResolveVaultFolderOptions extends LoadFolderChildrenOptions {
  /** Allow an empty path to resolve to the vault root. */
  allowEmpty?: boolean;
  /** Override online detection (defaults to `navigator.onLine !== false`). */
  online?: boolean;
  /**
   * When true, defer fetching the vault root's listing while it has not been loaded yet (returning
   * `"unknown"`) or while it is actively observed (using the cached listing so the tree's own
   * fetch/refetch is not duplicated). An already-loaded, inactive stale/invalidated root listing
   * is still refetched.
   */
  requireRootListing?: boolean;
  /**
   * With `requireRootListing`, an inactive stale root listing is fetched through the shared query
   * (never through `onCacheWrite`) so a tree mounting mid-fetch joins it instead of listing the
   * root again. TanStack Query writes that listing and emits its cache event before the fetch
   * resolves, so `onCacheWrite` cannot wrap it; this wraps the whole fetch instead.
   */
  wrapSharedRootFetch?: (fetch: () => Promise<DriveNode[]>) => Promise<DriveNode[]>;
}

function isOnlineDefault(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

/**
 * Resolves a vault-relative folder path segment by segment from the vault root, matching
 * case-insensitively with exact case preferred. Fetches unloaded listings when online; returns
 * `"found"`, `"missing"`, or `"unknown"` (offline or failed fetch).
 */
export async function resolveVaultFolder(
  queryClient: QueryClient,
  path: string,
  options?: ResolveVaultFolderOptions,
): Promise<VaultFolderResolution> {
  const parsed = parseFolderPath(path, { allowEmpty: options?.allowEmpty });
  if (!parsed.ok) {
    return {
      status: "missing",
      pathIds: [],
      nodes: [],
      missingSegment: path,
      missingSegments: [],
    };
  }

  const root = queryClient.getQueryData<DriveNode>(["root"]);
  if (root === undefined) {
    return {
      status: "unknown",
      pathIds: [],
      nodes: [],
      unloadedFolderId: null,
      remainingSegments: parsed.segments,
    };
  }

  if (parsed.segments.length === 0) {
    return {
      status: "found",
      folder: root,
      pathIds: [root.id],
      nodes: [],
    };
  }

  const online = options?.online ?? isOnlineDefault();
  let current = root;
  const pathIds: string[] = [root.id];
  const nodes: DriveNode[] = [];

  for (let i = 0; i < parsed.segments.length; i += 1) {
    const segment = parsed.segments[i];
    const cachedChildren = queryClient.getQueryData<DriveNode[]>(childrenKey(current.id));
    let children = cachedChildren;
    const rootQuery =
      i === 0 && options?.requireRootListing === true
        ? queryClient.getQueryCache().find({ queryKey: childrenKey(current.id), exact: true })
        : undefined;
    const deferRootListing =
      i === 0 &&
      options?.requireRootListing === true &&
      (cachedChildren === undefined || rootQuery?.isActive() === true);
    const stale = online && !deferRootListing && isListingStale(queryClient, current.id);
    let refreshFailed = false;

    if (children === undefined || (stale && !isLocalId(current.id))) {
      if (isLocalId(current.id)) {
        children = children ?? [];
      } else if (!online || deferRootListing) {
        return {
          status: "unknown",
          pathIds,
          nodes,
          unloadedFolderId: current.id,
          remainingSegments: parsed.segments.slice(i),
        };
      } else {
        try {
          if (i === 0 && options?.requireRootListing === true) {
            const folderId = current.id;
            const fetchShared = () =>
              loadFolderChildren(queryClient, folderId, { ...options, onCacheWrite: undefined });
            children = await (options.wrapSharedRootFetch?.(fetchShared) ?? fetchShared());
            // An observer that joined the shared fetch and then unsubscribed cancels it with
            // `revert`, which resolves with the old stale listing instead of rejecting.
            if (isListingStale(queryClient, folderId)) {
              throw new Error("Vault root listing refresh was cancelled");
            }
          } else {
            children = await loadFolderChildren(queryClient, current.id, options);
          }
        } catch {
          if (cachedChildren === undefined) {
            return {
              status: "unknown",
              pathIds,
              nodes,
              unloadedFolderId: current.id,
              remainingSegments: parsed.segments.slice(i),
            };
          }
          // Fall back to the stale cached listing so existing cached paths keep working during
          // transient errors, while still returning "unknown" instead of "missing" on a miss.
          children = cachedChildren;
          refreshFailed = true;
        }
      }
    }

    const next = matchFolderChild(children, segment);
    if (next === undefined) {
      if (refreshFailed) {
        return {
          status: "unknown",
          pathIds,
          nodes,
          unloadedFolderId: current.id,
          remainingSegments: parsed.segments.slice(i),
        };
      }
      return {
        status: "missing",
        pathIds,
        nodes,
        missingSegment: segment,
        missingSegments: parsed.segments.slice(i),
      };
    }

    current = next;
    pathIds.push(next.id);
    nodes.push(next);
  }

  return {
    status: "found",
    folder: current,
    pathIds,
    nodes,
  };
}

export interface EnsuredVaultFolder {
  /** The resolved or newly created target folder (equals `root` when `path` is empty). */
  folder: DriveNode;
  /** Folder ids from `root` down to `folder` (inclusive). */
  pathIds: string[];
  /** Folder nodes below `root`, in order (empty when `path` is empty). */
  nodes: DriveNode[];
  /** Whether at least one missing folder segment was created. */
  created: boolean;
}

export interface EnsureVaultFolderOptions {
  signal?: AbortSignal;
  /** Override online detection (defaults to `navigator.onLine !== false`). */
  online?: boolean;
}

/**
 * Resolves `path` under `root` and creates any missing folder segments through `opsQueue` with
 * `adoptExistingOnConflict: true` (works online and offline, queuing creations when disconnected).
 */
export async function ensureVaultFolder(
  queryClient: QueryClient,
  opsQueue: OpsQueue,
  root: DriveNode,
  path: string,
  options?: EnsureVaultFolderOptions,
): Promise<EnsuredVaultFolder> {
  const parsed = parseFolderPath(path, { allowEmpty: true });
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  if (parsed.segments.length === 0) {
    return { folder: root, pathIds: [root.id], nodes: [], created: false };
  }

  const online = options?.online ?? isOnlineDefault();
  let current = root;
  const pathIds: string[] = [root.id];
  const nodes: DriveNode[] = [];
  let created = false;

  for (const segment of parsed.segments) {
    let children = queryClient.getQueryData<DriveNode[]>(childrenKey(current.id));

    if (
      !isLocalId(current.id) &&
      online &&
      (children === undefined || isListingStale(queryClient, current.id))
    ) {
      try {
        children = await loadFolderChildren(queryClient, current.id, {
          opsQueue,
          signal: options?.signal,
        });
      } catch (err) {
        if (!isTransientError(err)) {
          throw err;
        }
      }
    }

    const existing = children === undefined ? undefined : matchFolderChild(children, segment);
    if (existing !== undefined) {
      current = existing;
      pathIds.push(existing.id);
      nodes.push(existing);
      continue;
    }

    const result = await opsQueue.createFolder({
      parentId: current.id,
      name: segment,
      adoptExistingOnConflict: true,
    });
    created = created || result.created;
    current = result.node;
    pathIds.push(result.node.id);
    nodes.push(result.node);
  }

  return { folder: current, pathIds, nodes, created };
}
