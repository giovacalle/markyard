import type { QueryClient } from "@tanstack/react-query";
import { type DriveNode, fetchChildren, isTransientError } from "./api";
import { parseFolderPath } from "./folderPath";
import { CACHE_STALE_TIMESTAMP, writeCachedFolder } from "./localCache";
import { isLocalId } from "./localIds";
import type { OpsQueue } from "./opsQueue";
import { childrenKey } from "./treeCache";

/**
 * Finds the child folder matching `segment`: exact case first, then case-insensitive.
 * Only `kind === "folder"` nodes match.
 */
export function matchFolderChild(
  children: readonly DriveNode[],
  segment: string,
): DriveNode | undefined {
  let caseInsensitiveMatch: DriveNode | undefined;
  const targetLower = segment.toLowerCase();
  for (const node of children) {
    if (node.kind !== "folder") {
      continue;
    }
    if (node.name === segment) {
      return node;
    }
    if (caseInsensitiveMatch === undefined && node.name.toLowerCase() === targetLower) {
      caseInsensitiveMatch = node;
    }
  }
  return caseInsensitiveMatch;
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

  let current = root;
  const pathIds: string[] = [root.id];
  const nodes: DriveNode[] = [];

  for (let i = 0; i < parsed.segments.length; i += 1) {
    const segment = parsed.segments[i];
    const cached = queryClient.getQueryData<DriveNode[]>(childrenKey(current.id));
    if (cached === undefined) {
      if (isLocalId(current.id)) {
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
        unloadedFolderId: current.id,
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
 * callers share a single request. Never fetches `local:` folder ids over HTTP.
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
    const raw = await fetchChildren(folderId, signal);
    const children =
      options?.opsQueue !== undefined ? options.opsQueue.overlayListing(folderId, raw) : raw;
    void writeCachedFolder(folderId, children);
    return children;
  };

  if (options?.onCacheWrite !== undefined) {
    const children = await fetchListing(options.signal);
    options.onCacheWrite(() => queryClient.setQueryData(childrenKey(folderId), children));
    return children;
  }

  return queryClient.fetchQuery({
    queryKey: childrenKey(folderId),
    queryFn: ({ signal }) => fetchListing(options?.signal ?? signal),
    staleTime: 0,
    retry: false,
  });
}

export interface ResolveVaultFolderOptions extends LoadFolderChildrenOptions {
  /** Allow an empty path to resolve to the vault root. */
  allowEmpty?: boolean;
  /** Override online detection (defaults to `navigator.onLine !== false`). */
  online?: boolean;
  /**
   * When true, return `"unknown"` instead of fetching when the vault root's own listing has not
   * been loaded yet (avoids duplicating the tree's initial boot fetch).
   */
  requireRootListing?: boolean;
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
    const deferRootListing = i === 0 && options?.requireRootListing === true;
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
          children = await loadFolderChildren(queryClient, current.id, options);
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
