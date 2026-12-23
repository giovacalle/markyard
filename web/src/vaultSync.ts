import type { QueryClient } from "@tanstack/react-query";
import { createContext, useContext, useSyncExternalStore } from "react";
import {
  ApiError,
  fetchContent,
  fetchVaultIndex,
  isNotFound,
  isRateLimited,
  isUnauthenticated,
  type DriveNode,
  type VaultIndex,
} from "./api";
import {
  CACHE_STALE_TIMESTAMP,
  readAllPendingWrites,
  readCachedFileStamps,
  readCachedFolderIds,
  readVaultState,
  writeCachedFolders,
  writeCachedRemoteFile,
  writeCachedVaultIndex,
  writeVaultState,
} from "./localCache";
import { isLocalId } from "./localIds";
import type { SyncQueue } from "./syncQueue";
import { childrenKey, VAULT_INDEX_KEY } from "./treeCache";

export const VAULT_PIN_STORAGE_KEY = "markyard:vault-pinned";
/** Notes downloaded at once: low, so the editor's own requests never wait behind the sync. */
export const VAULT_SYNC_CONCURRENCY = 3;
/** Least time between two passes nobody asked for: each one lists every folder of the vault. */
export const VAULT_SYNC_MIN_INTERVAL_MS = 5 * 60_000;
/** The same when someone else changed the vault: there is something to download. */
export const VAULT_SYNC_CHANGE_INTERVAL_MS = 60_000;
const DEFAULT_RATE_LIMIT_PAUSE_S = 30;

export interface VaultSyncSnapshot {
  pinned: boolean;
  running: boolean;
  /** Markdown notes in the vault, as of the last index. */
  total: number;
  /** Of those, notes whose text is stored on this device. */
  cached: number;
  lastSyncedAt: number | null;
  /** Notes the last run could not download. */
  failed: number;
  truncated: boolean;
  error: unknown;
}

function readPinned(): boolean {
  try {
    return localStorage.getItem(VAULT_PIN_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function isOnline(): boolean {
  return typeof navigator === "undefined" ? true : navigator.onLine;
}

class AbortedError extends Error {}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new AbortedError());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AbortedError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function untilOnline(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      window.removeEventListener("online", done);
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => {
      window.removeEventListener("online", done);
      reject(new AbortedError());
    };
    window.addEventListener("online", done);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Folder listings (folders and notes) built from the vault index, keyed by folder id. */
export function listingsFromIndex(index: VaultIndex): Map<string, DriveNode[]> {
  const out = new Map<string, DriveNode[]>([[index.rootId, []]]);
  for (const folder of index.folders) {
    out.set(folder.id, out.get(folder.id) ?? []);
  }
  const push = (parentId: string, node: DriveNode) => {
    const list = out.get(parentId) ?? [];
    list.push(node);
    out.set(parentId, list);
  };
  for (const folder of index.folders) {
    push(folder.parentId, {
      id: folder.id,
      name: folder.name,
      kind: "folder",
      modifiedTime: folder.modifiedTime,
    });
  }
  for (const file of index.files) {
    push(file.parentId, {
      id: file.id,
      name: file.name,
      kind: "markdown",
      modifiedTime: file.modifiedTime,
    });
  }
  return out;
}

interface NoteContent {
  text: string;
  revision: string;
}

/** Optional hooks into the queues, so vault sync never clobbers local changes. */
export interface VaultSyncOpsHooks {
  overlayListing?: (folderId: string, nodes: DriveNode[]) => DriveNode[];
  overlayVaultIndex?: (index: VaultIndex) => VaultIndex;
  isPendingDeleted?: (id: string) => boolean;
  syncQueue: Pick<SyncQueue, "writeGeneration" | "observeRemoteRevision">;
  /** A pull replaced the text views were showing for this note. */
  onTextReplaced?: (fileId: string) => void;
}

/**
 * Keeps every note of the vault readable offline ("Pin vault offline"): reads the vault index,
 * seeds folder listings nobody has opened yet, then downloads only notes that are missing or older
 * than Drive's copy, a few at a time. Notes with local edits waiting to sync are never touched.
 */
export class VaultSync {
  private readonly queryClient: QueryClient;
  private opsHooks: VaultSyncOpsHooks | undefined;
  private readonly listeners = new Set<() => void>();
  private snapshot: VaultSyncSnapshot;
  private controller: AbortController | null = null;
  private running: Promise<void> | null = null;
  private pausedUntil = 0;
  /** A pass ended since sign-in. */
  private passed = false;
  private changedWhileRunning = false;
  private changeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(queryClient: QueryClient, opsHooks?: VaultSyncOpsHooks) {
    this.queryClient = queryClient;
    this.opsHooks = opsHooks;
    this.snapshot = {
      pinned: readPinned(),
      running: false,
      total: 0,
      cached: 0,
      lastSyncedAt: null,
      failed: 0,
      truncated: false,
      error: null,
    };
  }

  /** Attaches (or clears) pending structural op overlay hooks. */
  setOpsHooks(opsHooks: VaultSyncOpsHooks | undefined): void {
    this.opsHooks = opsHooks;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): VaultSyncSnapshot => this.snapshot;

  private update(next: Partial<VaultSyncSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...next };
    for (const listener of this.listeners) {
      listener();
    }
  }

  /** Shows the last run's coverage before any new run. */
  async hydrate(): Promise<void> {
    const state = await readVaultState();
    if (state !== undefined && !this.snapshot.running && this.snapshot.lastSyncedAt === null) {
      this.update({ total: state.total, cached: state.cached, lastSyncedAt: state.lastSyncedAt });
    }
  }

  setPinned(pinned: boolean): void {
    try {
      if (pinned) {
        localStorage.setItem(VAULT_PIN_STORAGE_KEY, "1");
      } else {
        localStorage.removeItem(VAULT_PIN_STORAGE_KEY);
      }
    } catch {
      // Storage blocked: the choice lasts for this session only.
    }
    this.update({ pinned });
    if (pinned) {
      void this.run();
    } else {
      this.stop();
    }
  }

  /** How long until the last pass is `interval` old. */
  private msUntilDue(interval: number): number {
    const { lastSyncedAt, failed } = this.snapshot;
    return !this.passed || lastSyncedAt === null || failed > 0
      ? 0
      : lastSyncedAt + interval - Date.now();
  }

  /** On sign-in and on each return to the app: a pass only when the last one is old or incomplete. */
  runIfDue(): void {
    if (this.snapshot.pinned && this.msUntilDue(VAULT_SYNC_MIN_INTERVAL_MS) <= 0) {
      void this.run();
    }
  }

  /**
   * Someone else changed the vault. With the fresh `index` at hand a pass costs only the changed
   * notes, so it runs at once; without it the pass lists every folder, so at most once a minute.
   */
  runAfterChange(index?: VaultIndex): void {
    if (!this.snapshot.pinned) {
      return;
    }
    if (this.running !== null) {
      // The running pass may have listed the vault before this change.
      this.changedWhileRunning = true;
      return;
    }
    const wait = index === undefined ? this.msUntilDue(VAULT_SYNC_CHANGE_INTERVAL_MS) : 0;
    if (wait <= 0) {
      void this.run(index);
      return;
    }
    this.changeTimer ??= setTimeout(() => void this.run(), wait);
  }

  private clearChangeTimer(): void {
    if (this.changeTimer !== null) {
      clearTimeout(this.changeTimer);
      this.changeTimer = null;
    }
  }

  /** One full pass, over `index` when just read; a pass already running is shared. */
  run(index?: VaultIndex): Promise<void> {
    if (this.running !== null) {
      return this.running;
    }
    this.clearChangeTimer();
    const controller = new AbortController();
    this.controller = controller;
    this.update({ running: true, error: null, failed: 0 });
    this.running = this.pass(controller.signal, index)
      .catch((error: unknown) => {
        if (!(error instanceof AbortedError) && !controller.signal.aborted) {
          this.update({ error });
        }
      })
      .finally(() => {
        if (this.controller === controller) {
          this.controller = null;
          this.running = null;
          this.update({ running: false });
          if (this.changedWhileRunning) {
            this.changedWhileRunning = false;
            this.runAfterChange();
          }
        }
      });
    return this.running;
  }

  /** Aborts the pass in flight, if any. */
  stop(): void {
    this.clearChangeTimer();
    this.changedWhileRunning = false;
    const controller = this.controller;
    if (controller === null) {
      return;
    }
    this.controller = null;
    this.running = null;
    controller.abort();
    this.update({ running: false });
  }

  /** Signed out: stop and forget coverage (Dexie and the pin are cleared by the caller). */
  reset(): void {
    this.stop();
    this.pausedUntil = 0;
    this.passed = false;
    this.update({
      total: 0,
      cached: 0,
      lastSyncedAt: null,
      failed: 0,
      truncated: false,
      error: null,
    });
  }

  private async pass(signal: AbortSignal, known?: VaultIndex): Promise<void> {
    while (!isOnline()) {
      await untilOnline(signal);
    }
    const rawIndex = known ?? (await fetchVaultIndex(signal));
    if (signal.aborted) {
      throw new AbortedError();
    }
    if (known === undefined) {
      void writeCachedVaultIndex(rawIndex);
    }
    const index = this.opsHooks?.overlayVaultIndex
      ? this.opsHooks.overlayVaultIndex(rawIndex)
      : rawIndex;
    this.queryClient.setQueryData(VAULT_INDEX_KEY, index);
    await this.seedFolders(index);

    const [stamps, pending] = await Promise.all([readCachedFileStamps(), readAllPendingWrites()]);
    const pendingIds = new Set(pending.map((entry) => entry.fileId));
    const queue = index.files.filter((file) => {
      if (
        isLocalId(file.id) ||
        pendingIds.has(file.id) ||
        this.opsHooks?.isPendingDeleted?.(file.id) === true
      ) {
        return false;
      }
      const stamp = stamps.get(file.id);
      const modified = Date.parse(file.modifiedTime);
      return stamp === undefined || (!Number.isNaN(modified) && modified > stamp);
    });
    const total = index.files.length;
    let cached = total - queue.length;
    let failed = 0;
    this.update({ total, cached, truncated: index.truncated });

    const worker = async () => {
      for (;;) {
        const file = queue.shift();
        if (file === undefined) {
          return;
        }
        if (isLocalId(file.id) || this.opsHooks?.isPendingDeleted?.(file.id) === true) {
          continue;
        }
        for (;;) {
          if (signal.aborted) {
            throw new AbortedError();
          }
          if (!isOnline()) {
            await untilOnline(signal);
            continue;
          }
          const wait = this.pausedUntil - Date.now();
          if (wait > 0) {
            await sleep(wait, signal);
            continue;
          }
          const syncQueue = this.opsHooks?.syncQueue;
          const generation = syncQueue?.writeGeneration(file.id);
          const contentKey = ["files", file.id, "content"];
          const shown = this.queryClient.getQueryData<NoteContent>(contentKey);
          const editedMeanwhile = () => syncQueue?.writeGeneration(file.id) !== generation;
          // Read again from Drive by an open view, or renamed or moved here, which gives the text
          // already in memory a newer revision: only another download tells which text is current.
          const revisionMoved = () =>
            this.queryClient.getQueryData<NoteContent>(contentKey)?.revision !== shown?.revision;
          try {
            const fresh = await fetchContent(file.id, signal);
            if (signal.aborted) {
              throw new AbortedError();
            }
            if (this.opsHooks?.isPendingDeleted?.(file.id) === true) {
              break;
            }
            if (!editedMeanwhile() && revisionMoved()) {
              continue;
            }
            const pending = editedMeanwhile()
              ? null
              : await writeCachedRemoteFile(file.id, fresh.text, fresh.revision);
            if (pending === undefined && !editedMeanwhile() && revisionMoved()) {
              continue;
            }
            cached += 1;
            if (pending === undefined && !editedMeanwhile()) {
              // Views prefer the in-memory copy and the next save uses the queue's revision: left
              // as they were, they would hide this text and end in a conflict with it.
              if (shown !== undefined) {
                this.queryClient.setQueryData<NoteContent>(contentKey, {
                  text: fresh.text,
                  revision: fresh.revision,
                });
              }
              syncQueue?.observeRemoteRevision(file.id, fresh.revision, fresh.text);
              if (shown !== undefined && shown.text !== fresh.text) {
                this.opsHooks?.onTextReplaced?.(file.id);
              }
            }
          } catch (error) {
            if (error instanceof AbortedError || signal.aborted) {
              throw new AbortedError();
            }
            if (isRateLimited(error)) {
              const seconds =
                error instanceof ApiError && error.retryAfter !== undefined
                  ? error.retryAfter
                  : DEFAULT_RATE_LIMIT_PAUSE_S;
              this.pausedUntil = Math.max(this.pausedUntil, Date.now() + seconds * 1000);
              continue;
            }
            if (isUnauthenticated(error)) {
              throw error;
            }
            if (error instanceof TypeError && !isOnline()) {
              continue;
            }
            if (!isNotFound(error)) {
              failed += 1;
            }
          }
          break;
        }
        this.update({ cached, failed });
        // Let the UI breathe between notes.
        await sleep(0, signal);
      }
    };

    await Promise.all(Array.from({ length: VAULT_SYNC_CONCURRENCY }, worker));
    const lastSyncedAt = Date.now();
    this.passed = true;
    this.update({ cached, failed, lastSyncedAt });
    await writeVaultState({ lastSyncedAt, total, cached });
  }

  /** Seeds listings not loaded yet, marked stale so an opened folder still revalidates. */
  private async seedFolders(index: VaultIndex): Promise<void> {
    const listings = listingsFromIndex(index);
    const stored = new Set(await readCachedFolderIds());
    const toStore: { folderId: string; nodes: DriveNode[] }[] = [];
    for (const [folderId, rawNodes] of listings) {
      if (this.opsHooks?.isPendingDeleted?.(folderId) === true) {
        continue;
      }
      const nodes = this.opsHooks?.overlayListing
        ? this.opsHooks.overlayListing(folderId, rawNodes)
        : rawNodes;
      if (this.queryClient.getQueryData(childrenKey(folderId)) === undefined) {
        this.queryClient.setQueryData(childrenKey(folderId), nodes, {
          updatedAt: CACHE_STALE_TIMESTAMP,
        });
      }
      if (!stored.has(folderId)) {
        toStore.push({ folderId, nodes });
      }
    }
    if (toStore.length > 0) {
      await writeCachedFolders(toStore);
    }
  }

  dispose(): void {
    this.stop();
    this.listeners.clear();
  }
}

export const VaultSyncContext = createContext<VaultSync | null>(null);

export function useVaultSync(): VaultSync | null {
  return useContext(VaultSyncContext);
}

const IDLE: VaultSyncSnapshot = {
  pinned: false,
  running: false,
  total: 0,
  cached: 0,
  lastSyncedAt: null,
  failed: 0,
  truncated: false,
  error: null,
};
const noSubscribe = () => () => {};
const idleSnapshot = () => IDLE;

export function useVaultSyncState(): VaultSyncSnapshot {
  const sync = useVaultSync();
  return useSyncExternalStore(
    sync?.subscribe ?? noSubscribe,
    sync?.getSnapshot ?? idleSnapshot,
    sync?.getSnapshot ?? idleSnapshot,
  );
}

/** Whether the vault is pinned; renders its caller only when that changes, not on sync progress. */
export function useVaultPinned(): boolean {
  const sync = useVaultSync();
  const getPinned = () => (sync?.getSnapshot() ?? IDLE).pinned;
  return useSyncExternalStore(sync?.subscribe ?? noSubscribe, getPinned, getPinned);
}
