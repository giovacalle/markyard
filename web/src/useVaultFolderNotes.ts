import { QueryObserver, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DriveNode } from "./api";
import { useOptionalDriveChanges } from "./driveChanges";
import { useOptionalOpsQueue } from "./opsQueue";
import { childrenKey } from "./treeCache";
import { type FolderNotesResult, readFolderNotes } from "./vaultDocuments";
import { resolveVaultFolderSync } from "./vaultFolders";

export type VaultFolderResetReason = "disabled" | "signed-out" | "account-switch" | "root-switch";

export interface VaultFolderReadContext {
  readonly rootId: string;
  readonly folderPath: string;
  /** True on the first read after a vault root switch or folder-path setting change. */
  readonly isEpochTransition: boolean;
}

export interface UseVaultFolderNotesOptions<TRunToken = undefined> {
  accountEmail: string | undefined;
  signedOut: boolean;
  enabled: boolean;
  folderPath: string;
  /** Optional token captured before reading and checked after awaits (e.g. cache generation). */
  getRunToken?: () => TRunToken;
  isRunTokenCurrent?: (token: TRunToken) => boolean;
  onReset?: (reason: VaultFolderResetReason) => void;
  onResult: (
    result: FolderNotesResult,
    context: VaultFolderReadContext,
    runToken: TRunToken,
  ) => void | Promise<void>;
}

/**
 * Watches a configured vault-relative folder for live edits, Drive change polls, folder setting
 * changes, vault switches, and account sign-out, reading direct `.md` notes via `readFolderNotes`.
 */
export function useVaultFolderNotes<TRunToken = undefined>({
  accountEmail,
  signedOut,
  enabled,
  folderPath,
  getRunToken,
  isRunTokenCurrent,
  onReset,
  onResult,
}: UseVaultFolderNotesOptions<TRunToken>): void {
  const queryClient = useQueryClient();
  const driveChanges = useOptionalDriveChanges();
  const opsQueue = useOptionalOpsQueue();

  const getRunTokenRef = useRef(getRunToken);
  getRunTokenRef.current = getRunToken;
  const isRunTokenCurrentRef = useRef(isRunTokenCurrent);
  isRunTokenCurrentRef.current = isRunTokenCurrent;
  const onResetRef = useRef(onReset);
  onResetRef.current = onReset;
  const onResultRef = useRef(onResult);
  onResultRef.current = onResult;

  const lastAccountRef = useRef<string | null>(null);
  const [accountEpoch, setAccountEpoch] = useState(0);
  const lastRootIdRef = useRef<string | null>(null);
  const lastFolderPathRef = useRef<string | null>(null);
  const epochTransitionRef = useRef(false);
  const rootEpochRef = useRef(0);
  const watchedFolderIdsRef = useRef<Set<string>>(new Set());
  const targetFolderIdRef = useRef<string | null>(null);
  const targetNoteIdsRef = useRef<Set<string>>(new Set());
  const lastModifiedByIdRef = useRef<Map<string, string>>(new Map());
  const lastForcedTimeByIdRef = useRef<Map<string, string>>(new Map());
  const seenChangesRef = useRef<Set<string>>(new Set());
  const seenHydratedRef = useRef(false);

  const resetTracking = useCallback((nextRootId: string | null = null) => {
    rootEpochRef.current += 1;
    lastRootIdRef.current = nextRootId;
    if (nextRootId === null) {
      lastFolderPathRef.current = null;
      epochTransitionRef.current = false;
    }
    watchedFolderIdsRef.current = new Set();
    targetFolderIdRef.current = null;
    targetNoteIdsRef.current = new Set();
    lastModifiedByIdRef.current = new Map();
    lastForcedTimeByIdRef.current = new Map();
    seenChangesRef.current = new Set();
    seenHydratedRef.current = false;
  }, []);

  // Re-key on account switch without clearing during initial undefined -> email resolution.
  useEffect(() => {
    if (accountEmail === undefined) {
      return;
    }
    if (lastAccountRef.current !== null && lastAccountRef.current !== accountEmail) {
      resetTracking();
      onResetRef.current?.("account-switch");
      setAccountEpoch((value) => value + 1);
    }
    lastAccountRef.current = accountEmail;
  }, [accountEmail, resetTracking]);

  useEffect(() => {
    if (!enabled) {
      onResetRef.current?.(signedOut ? "signed-out" : "disabled");
      if (signedOut) {
        resetTracking();
      }
      return;
    }

    if (lastFolderPathRef.current !== null && lastFolderPathRef.current !== folderPath) {
      epochTransitionRef.current = true;
    }
    lastFolderPathRef.current = folderPath;

    let cancelled = false;
    let activeController: AbortController | null = null;
    let inFlight = false;
    let needsFollowUp = false;
    let scheduled = false;
    let ignoreSelfQueryUpdates = false;
    // Set while a recompute fetches the root listing through the shared query, whose success event
    // the recompute consumes itself (a tree that joined the fetch receives the same listing).
    let ownRootFetchInFlight = false;
    const pendingForceIds = new Set<string>();
    const pinnedWatchers = new Map<string, () => void>();

    const syncPinnedWatchers = (nextIds: ReadonlySet<string>): void => {
      for (const [id, unsubscribe] of pinnedWatchers) {
        if (!nextIds.has(id)) {
          unsubscribe();
          pinnedWatchers.delete(id);
        }
      }
      for (const id of nextIds) {
        if (!pinnedWatchers.has(id)) {
          // A disabled observer prevents TanStack Query from garbage-collecting collapsed path
          // listings after gcTime while keeping query.isActive() false and triggering no fetches.
          const observer = new QueryObserver(queryClient, {
            queryKey: childrenKey(id),
            enabled: false,
          });
          pinnedWatchers.set(
            id,
            observer.subscribe(() => {}),
          );
        }
      }
    };

    const clearPinnedWatchers = (): void => {
      for (const unsubscribe of pinnedWatchers.values()) {
        unsubscribe();
      }
      pinnedWatchers.clear();
    };

    watchedFolderIdsRef.current = new Set();
    targetFolderIdRef.current = null;
    targetNoteIdsRef.current = new Set();
    lastModifiedByIdRef.current = new Map();
    lastForcedTimeByIdRef.current = new Map();

    const seedSeenChanges = () => {
      if (driveChanges === null) {
        return;
      }
      seenHydratedRef.current = false;
      seenChangesRef.current = new Set();
      const seedEpoch = rootEpochRef.current;
      void driveChanges.hydrate().then(() => {
        if (cancelled || seedEpoch !== rootEpochRef.current) {
          return;
        }
        for (const entry of driveChanges.getSnapshot().recent) {
          seenChangesRef.current.add(`${entry.id}:${entry.time}`);
        }
        seenHydratedRef.current = true;
      });
    };

    const collectRelevantDriveChanges = (): boolean => {
      if (driveChanges === null || !seenHydratedRef.current) {
        return false;
      }
      let relevant = false;
      for (const entry of driveChanges.getSnapshot().recent) {
        const seenKey = `${entry.id}:${entry.time}`;
        if (seenChangesRef.current.has(seenKey)) {
          continue;
        }
        const inTargetFolder =
          targetNoteIdsRef.current.has(entry.id) ||
          (targetFolderIdRef.current !== null && entry.parentId === targetFolderIdRef.current);
        // Leave non-matching entries unmarked: if a single Drive poll moves a folder into the
        // configured path and edits a note inside it, the post-recompute pass needs to still see
        // that note entry once targetFolderIdRef resolves to the moved folder.
        if (inTargetFolder) {
          seenChangesRef.current.add(seenKey);
          pendingForceIds.add(entry.id);
          lastForcedTimeByIdRef.current.set(entry.id, entry.time);
          relevant = true;
        }
      }
      return relevant;
    };

    const syncFolderRefs = (detectModifiedChanges: boolean): void => {
      const resolution = resolveVaultFolderSync(queryClient, folderPath);
      if (resolution.pathIds.length === 0) {
        if (resolution.status === "missing") {
          watchedFolderIdsRef.current = new Set();
          syncPinnedWatchers(watchedFolderIdsRef.current);
          targetFolderIdRef.current = null;
          targetNoteIdsRef.current = new Set();
          lastModifiedByIdRef.current = new Map();
        }
        return;
      }

      watchedFolderIdsRef.current = new Set(resolution.pathIds);
      syncPinnedWatchers(watchedFolderIdsRef.current);

      if (resolution.status !== "found") {
        targetFolderIdRef.current = null;
        targetNoteIdsRef.current = new Set();
        lastModifiedByIdRef.current = new Map();
        return;
      }

      const folder = resolution.folder;
      if (targetFolderIdRef.current !== folder.id) {
        targetFolderIdRef.current = folder.id;
        targetNoteIdsRef.current = new Set();
        lastModifiedByIdRef.current = new Map();
      }
      const children = queryClient.getQueryData<DriveNode[]>(childrenKey(folder.id));
      if (children === undefined) {
        return;
      }
      const nextIds = new Set<string>();
      const nextModified = new Map<string, string>();
      for (const child of children) {
        if (child.kind !== "markdown") {
          continue;
        }
        nextIds.add(child.id);
        nextModified.set(child.id, child.modifiedTime);
        if (detectModifiedChanges) {
          const prevModified = lastModifiedByIdRef.current.get(child.id);
          const lastForcedTime = lastForcedTimeByIdRef.current.get(child.id);
          if (
            prevModified !== undefined &&
            prevModified !== child.modifiedTime &&
            (lastForcedTime === undefined || child.modifiedTime > lastForcedTime)
          ) {
            pendingForceIds.add(child.id);
          }
        }
      }
      targetNoteIdsRef.current = nextIds;
      lastModifiedByIdRef.current = nextModified;
    };

    const handleRootCheck = (): boolean => {
      const root = queryClient.getQueryData<DriveNode>(["root"]);
      if (root === undefined) {
        return false;
      }
      if (lastRootIdRef.current !== null && lastRootIdRef.current !== root.id) {
        activeController?.abort();
        activeController = null;
        clearPinnedWatchers();
        epochTransitionRef.current = true;
        resetTracking(root.id);
        pendingForceIds.clear();
        onResetRef.current?.("root-switch");
        seedSeenChanges();
        return true;
      }
      lastRootIdRef.current = root.id;
      return true;
    };

    const isTokenCurrent = (token: TRunToken): boolean =>
      isRunTokenCurrentRef.current === undefined ? true : isRunTokenCurrentRef.current(token);

    const runRecompute = async () => {
      if (cancelled) {
        return;
      }
      if (inFlight) {
        needsFollowUp = true;
        return;
      }
      inFlight = true;
      needsFollowUp = false;

      const forceIds = pendingForceIds.size > 0 ? new Set(pendingForceIds) : undefined;
      pendingForceIds.clear();

      const controller = new AbortController();
      activeController = controller;
      const epoch = rootEpochRef.current;
      const token = (getRunTokenRef.current ? getRunTokenRef.current() : undefined) as TRunToken;

      try {
        const result = await readFolderNotes(queryClient, folderPath, {
          signal: controller.signal,
          forceIds,
          opsQueue: opsQueue ?? undefined,
          requireRootListing: true,
          wrapSharedRootFetch: async (fetch) => {
            ownRootFetchInFlight = true;
            try {
              return await fetch();
            } finally {
              ownRootFetchInFlight = false;
            }
          },
          onCacheWrite: (write) => {
            ignoreSelfQueryUpdates = true;
            try {
              write();
            } finally {
              ignoreSelfQueryUpdates = false;
            }
          },
        });
        if (cancelled || epoch !== rootEpochRef.current) {
          return;
        }
        syncFolderRefs(false);
        collectRelevantDriveChanges();
        if (result.state === "unknown") {
          return;
        }
        if (!isTokenCurrent(token)) {
          needsFollowUp = false;
          return;
        }
        const rootId =
          queryClient.getQueryData<DriveNode>(["root"])?.id ?? lastRootIdRef.current ?? "";
        const isEpochTransition = epochTransitionRef.current;
        await onResultRef.current(result, { rootId, folderPath, isEpochTransition }, token);
        if (result.resolution.status === "found") {
          epochTransitionRef.current = false;
        }
      } finally {
        if (activeController === controller) {
          activeController = null;
        }
        inFlight = false;
        if (!cancelled && isTokenCurrent(token) && (needsFollowUp || pendingForceIds.size > 0)) {
          needsFollowUp = false;
          scheduleRecompute();
        } else {
          needsFollowUp = false;
        }
      }
    };

    const scheduleRecompute = () => {
      if (cancelled || scheduled) {
        return;
      }
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        void runRecompute();
      });
    };

    seedSeenChanges();
    if (handleRootCheck()) {
      syncFolderRefs(false);
      scheduleRecompute();
    }

    const unsubscribeQuery = queryClient.getQueryCache().subscribe((event) => {
      if (cancelled || event.type !== "updated") {
        return;
      }
      const isDataChange =
        event.action.type === "success" ||
        (event.action.type === "invalidate" && !event.query.isActive());
      if (!isDataChange) {
        return;
      }
      const key = event.query.queryKey;
      if (key[0] === "root") {
        if (handleRootCheck()) {
          syncFolderRefs(false);
          scheduleRecompute();
        }
        return;
      }
      if (key[0] === "folders" && key[2] === "children") {
        const folderId = key[1];
        if (typeof folderId !== "string" || ignoreSelfQueryUpdates) {
          return;
        }
        const root = queryClient.getQueryData<DriveNode>(["root"]);
        if (root !== undefined && folderId === root.id) {
          if (ownRootFetchInFlight && event.action.type === "success" && !event.action.manual) {
            return;
          }
          handleRootCheck();
          syncFolderRefs(false);
          scheduleRecompute();
          return;
        }
        if (watchedFolderIdsRef.current.has(folderId)) {
          const isTarget =
            targetFolderIdRef.current !== null && folderId === targetFolderIdRef.current;
          syncFolderRefs(isTarget);
          scheduleRecompute();
        }
        return;
      }
      if (
        key[0] === "files" &&
        key[2] === "content" &&
        typeof key[1] === "string" &&
        targetNoteIdsRef.current.has(key[1])
      ) {
        if (ignoreSelfQueryUpdates) {
          return;
        }
        scheduleRecompute();
      }
    });

    const unsubscribeChanges =
      driveChanges?.subscribe(() => {
        if (cancelled) {
          return;
        }
        if (collectRelevantDriveChanges()) {
          scheduleRecompute();
        }
      }) ?? null;

    return () => {
      cancelled = true;
      activeController?.abort();
      clearPinnedWatchers();
      unsubscribeQuery();
      unsubscribeChanges?.();
    };
  }, [
    queryClient,
    driveChanges,
    opsQueue,
    enabled,
    signedOut,
    folderPath,
    accountEpoch,
    resetTracking,
  ]);
}
