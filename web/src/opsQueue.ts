import type { QueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useSyncExternalStore } from "react";
import {
  ApiError,
  createFile as apiCreateFile,
  createFolder as apiCreateFolder,
  deleteFile as apiDeleteFile,
  deleteFolder as apiDeleteFolder,
  fetchChildren,
  isNameExists,
  isNotFound,
  isRateLimited,
  isTransientError,
  isUnauthenticated,
  moveFolder as apiMoveFolder,
  releaseFolderClaim as apiReleaseFolderClaim,
  renameFolder as apiRenameFolder,
  type DriveNode,
  type VaultIndex,
} from "./api";
import type { VaultBackend } from "./capabilities";
import { removeRecentFile, remapRecentFile } from "./commandSearch";
import { pickUntitledName } from "./fileName";
import { collectSubtreeIds, remapFolderSubtreeIds } from "./folderRemap";
import {
  CACHE_STALE_TIMESTAMP,
  addCachedChild,
  deleteCachedFile,
  deleteCachedSubtree,
  deletePendingOp,
  discardPendingOpInDb,
  enqueueOrCoalesceOp,
  hasClaimRelease,
  isPendingOpUnstored,
  markPendingOpPlanSent,
  moveCachedChild,
  opHeadsFor,
  holdsFolderName,
  opsHoldingBack,
  putPendingOp,
  readAllPendingOps,
  readCachedFile,
  readClaimReleases,
  readPendingOp,
  readPendingWrite,
  remapItemIdInDb,
  remapLocalIdInDb,
  removeCachedChild,
  removeClaimRelease,
  renameCachedChild,
  restoreDeletedFileInDb,
  restoreDeletedSubtreeInDb,
  updateCachedVaultIndex,
  updatePendingOpCursor,
  writeCachedFile,
  writeCachedFolder,
  type DeletedFileSnapshot,
  type PendingOp,
  type SentPlan,
} from "./localCache";
import { isLocalId, makeLocalId, makeOpId } from "./localIds";
import { remapLockedNote, setNoteLocked } from "./lockedNotes";
import { remapOpenFileId } from "./openDocument";
import { withOpLock } from "./opLock";
import {
  MAX_AUTO_RETRIES,
  NotStoredError,
  retryDelayMs,
  useSyncQueue,
  type FileSyncState,
  type SyncQueue,
} from "./syncQueue";
import {
  addChild,
  childrenKey,
  collectDescendantIds,
  findNode,
  getFolderChildNames,
  knownParentId,
  moveChild,
  moveInVaultIndex,
  movedInIndex,
  remapNodeId,
  remappedInIndex,
  removeChild,
  removeFromVaultIndex,
  removedFromIndex,
  renameChild,
  renameInVaultIndex,
  renamedInIndex,
  upsertVaultIndexNode,
  VAULT_INDEX_KEY,
} from "./treeCache";
import { remapExpandedFolder } from "./treeExpanded";
import { matchFolderChild } from "./vaultFolders";

export class FolderMutationBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FolderMutationBlockedError";
  }
}

export type OpRuntimeStatus =
  | { status: "pending" }
  | { status: "syncing" }
  | {
      status: "error";
      error: unknown;
      /** Set while an automatic retry is scheduled: which attempt comes next, and when. */
      retry?: { attempt: number; maxAttempts: number; at: number };
      /** Set when the change is only in memory: closing the page before it is sent loses it. */
      notStored?: true;
    };

export interface PendingOpView {
  op: PendingOp;
  state: OpRuntimeStatus;
}

export interface OpsSnapshot {
  ops: readonly PendingOpView[];
  pendingCount: number;
  failedCount: number;
  syncing: boolean;
}

export interface IdRemapEvent {
  localId: string;
  realId: string;
  node: DriveNode;
  kind: "file" | "folder";
}

export interface CreateFileOptions {
  parentId: string;
  /** When omitted, picks `Untitled.md`, `Untitled 2.md`, … and auto-suffixes on 409. */
  name?: string;
  initialContent?: string;
  openExistingOnConflict?: boolean;
  autoSuffixOnConflict?: boolean;
}

export interface CreateFileResult {
  status: "synced" | "queued";
  node: DriveNode;
  revision: string;
  content: string;
  /** `false` when `openExistingOnConflict` adopted an existing remote note instead of creating. */
  created: boolean;
  opId?: string;
}

export interface CreateFolderOptions {
  parentId: string;
  name: string;
  adoptExistingOnConflict?: boolean;
}

export interface CreateFolderResult {
  status: "synced" | "queued";
  node: DriveNode;
  /** `false` when `adoptExistingOnConflict` adopted an existing remote folder. */
  created: boolean;
  opId?: string;
}

export interface RenameResult {
  status: "synced" | "queued";
  node: DriveNode;
  opId?: string;
}

export interface MoveNodeInput {
  id: string;
  kind: DriveNode["kind"];
  name?: string;
  fromParentId?: string;
  toParentId: string;
  node?: DriveNode;
}

export interface MoveResult {
  status: "synced" | "queued";
  node: DriveNode;
  opId?: string;
}

export interface DeleteResult {
  status: "synced" | "queued" | "cancelled";
  opId?: string;
}

export interface OpsQueueCallbacks {
  onNetworkError?: () => void;
  onNetworkSuccess?: () => void;
  onIdRemapped?: (event: IdRemapEvent) => void;
  /**
   * A queued op was dropped and its local changes rolled back: by the user, or with
   * `"folder_not_empty"` when a trash-only-if-empty folder delete found something still inside.
   */
  onOpDiscarded?: (op: PendingOp, reason?: "folder_not_empty") => void;
}

const PENDING_STATUS: OpRuntimeStatus = { status: "pending" };

function isOnline(): boolean {
  return typeof navigator === "undefined" ? true : navigator.onLine;
}

/** A trash-only-if-empty folder delete found something still in the folder. */
export function isFolderNotEmpty(error: unknown): boolean {
  return error instanceof ApiError && error.code === FOLDER_NOT_EMPTY;
}

const FOLDER_NOT_EMPTY = "folder_not_empty";

/**
 * Rejects with a permanent `folder_not_empty` error when Drive lists anything in `folderId`.
 * Drive has no conditional delete, so an item added between this listing and the trash call goes
 * to the Drive trash with the folder (still restorable from there).
 */
async function assertFolderEmpty(folderId: string): Promise<void> {
  const children = await fetchChildren(folderId);
  if (children.length > 0) {
    throw new ApiError(409, FOLDER_NOT_EMPTY, "The folder is not empty, so it was kept.");
  }
}

/**
 * Whether `op` needs a folder name that is still taken on the backend by a folder in `deleted`,
 * whose delete is queued. Sent first, it would fail, or adopt the folder about to be trashed.
 */
function reusesDeletedName(
  op: PendingOp,
  parentId: string | undefined,
  deleted: readonly PendingOp[],
): boolean {
  if (op.kind !== "create_folder" && op.kind !== "rename_folder" && op.kind !== "move_folder") {
    return false;
  }
  const name = op.kind === "move_folder" ? op.targetName : op.name;
  return holdsFolderName(deleted, parentId, name);
}

/**
 * Whether `op` leaves its item inside the folder that `deletion` trashes. A folder missing from the
 * delete's snapshot may have been moved out, so it does not count as inside.
 */
function endsInDeletedFolder(op: PendingOp, deletion: PendingOp): boolean {
  return (
    deletion.kind === "delete_folder" &&
    "parentId" in op &&
    (op.parentId === deletion.targetId ||
      deletion.previousSubtree?.folders.some((f) => f.folderId === op.parentId) === true)
  );
}

export function isPermanentOpError(error: unknown): boolean {
  return !isTransientError(error) && !(error instanceof NotStoredError);
}

/** Human-readable label for a queued structural op (used in SyncInspector). */
export function formatPendingOpLabel(op: PendingOp): string {
  switch (op.kind) {
    case "create_file":
      return `Create ${op.name}`;
    case "create_folder":
      return `Create folder ${op.name}`;
    case "rename_file":
    case "rename_folder":
      return `Rename to ${op.name}`;
    case "move_file":
    case "move_folder":
      return `Move ${op.targetName}`;
    case "delete_file":
      return `Delete ${op.targetName}`;
    case "delete_folder":
      return `Delete folder ${op.targetName}`;
  }
}

/**
 * Counts total pending work across structural ops and per-file content edits without
 * double-counting a `local:` note that appears in both `db.ops` (`create_file`) and `db.outbox`.
 */
export function countTotalPendingSync(
  ops: readonly PendingOpView[],
  syncStates: ReadonlyMap<string, FileSyncState>,
): number {
  const pendingCreateFileIds = new Set<string>();
  for (const item of ops) {
    if (item.op.kind === "create_file") {
      pendingCreateFileIds.add(item.op.targetId);
    }
  }
  let extraFileCount = 0;
  for (const [fileId, state] of syncStates) {
    if (
      (state.status === "pending" || state.status === "syncing" || state.status === "error") &&
      !pendingCreateFileIds.has(fileId)
    ) {
      extraFileCount += 1;
    }
  }
  return ops.length + extraFileCount;
}

function nowIso(ts = Date.now()): string {
  return new Date(ts).toISOString();
}

/** Whether a later op, such as a second move or a delete, decides where `op`'s item ends. */
function isSuperseded(op: PendingOp, ops: readonly PendingOp[]): boolean {
  return ops.some(
    (o) =>
      (o.kind === op.kind || o.kind === "delete_file" || o.kind === "delete_folder") &&
      o.targetId === op.targetId &&
      (o.seq ?? 0) > (op.seq ?? 0),
  );
}

function opTouchesAnyId(op: PendingOp, ids: ReadonlySet<string>): boolean {
  if (ids.has(op.targetId)) {
    return true;
  }
  if ("parentId" in op && ids.has(op.parentId)) {
    return true;
  }
  return false;
}

/**
 * Local-first structural mutation engine backed by Dexie `db.ops`.
 *
 * Implements the Hybrid Eager-Online / Immediate-Local Execution Model:
 * - Offline, or touching a `local:` id, or when queued ops already touch the item/parent:
 *   persists to `db.ops` (with coalescing), applies optimistic local state immediately, and
 *   triggers a background flush when online.
 * - Online with no blocking queued ops: attempts Drive eagerly so permanent validation errors
 *   (`400`, `409`, `404`, `401`) reject inline in open dialogs, while transient failures
 *   (`TypeError`, `408`, `429`, `5xx`) degrade cleanly into a queued op with auto-retry.
 */
export class OpsQueue {
  private readonly queryClient: QueryClient;
  private readonly syncQueue: SyncQueue;
  private readonly onNetworkError?: () => void;
  private readonly onNetworkSuccess?: () => void;
  private readonly onOpDiscarded?: (op: PendingOp, reason?: "folder_not_empty") => void;
  private readonly remapListeners = new Set<(event: IdRemapEvent) => void>();
  private readonly listeners = new Set<() => void>();

  private ops: PendingOp[] = [];
  private backend: VaultBackend | undefined;
  private readonly states = new Map<string, OpRuntimeStatus>();
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * Set while the server asks to slow down (429); sends the queue when it ends. It is not tied to
   * the op that got the 429, which the user can undo in the meantime.
   */
  private rateLimitPause: { until: number; timer: ReturnType<typeof setTimeout> } | null = null;
  private readonly retryAttempts = new Map<string, number>();
  private readonly discardedOpIds = new Set<string>();
  private readonly activeOnlineOpIds = new Set<string>();
  private opChain: Promise<unknown> = Promise.resolve();
  private inFlightOpId: string | null = null;
  private flushing: Promise<void> | null = null;
  /** Serializes claim-release passes within this tab. */
  private releaseChain: Promise<void> = Promise.resolve();
  private flushAgain = false;
  /** Whether only retry timers asked for that extra pass. */
  private flushAgainAutomatic = true;
  private hydrated = false;
  private globalEpoch = 0;
  private disposed = false;

  private snapshot: OpsSnapshot = {
    ops: [],
    pendingCount: 0,
    failedCount: 0,
    syncing: false,
  };

  constructor(queryClient: QueryClient, syncQueue: SyncQueue, callbacks?: OpsQueueCallbacks) {
    this.queryClient = queryClient;
    this.syncQueue = syncQueue;
    this.onNetworkError = callbacks?.onNetworkError;
    this.onNetworkSuccess = callbacks?.onNetworkSuccess;
    this.onOpDiscarded = callbacks?.onOpDiscarded;
    if (callbacks?.onIdRemapped !== undefined) {
      this.remapListeners.add(callbacks.onIdRemapped);
    }
  }

  /** Configures the active storage backend so S3 folder guards run when needed. */
  setBackend(backend: VaultBackend | undefined): void {
    this.backend = backend;
  }

  /** Subscribes to `localId -> realId` remap events (e.g. for `App.tsx` / `DocumentView` continuity). */
  onIdRemapped(listener: (event: IdRemapEvent) => void): () => void {
    this.remapListeners.add(listener);
    return () => {
      this.remapListeners.delete(listener);
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): OpsSnapshot => this.snapshot;

  private emit(): void {
    if (this.disposed) {
      return;
    }
    const views: PendingOpView[] = this.ops.map((op) => ({
      op,
      state: this.states.get(op.opId) ?? PENDING_STATUS,
    }));
    let failedCount = 0;
    let syncing = false;
    for (const view of views) {
      if (view.state.status === "error") {
        failedCount += 1;
      } else if (view.state.status === "syncing") {
        syncing = true;
      }
    }
    this.snapshot = {
      ops: views,
      pendingCount: views.length,
      failedCount,
      syncing,
    };
    for (const listener of this.listeners) {
      listener();
    }
  }

  private emitIdRemapped(event: IdRemapEvent): void {
    for (const listener of this.remapListeners) {
      listener(event);
    }
  }

  private runSerialized<T>(task: () => Promise<T>): Promise<T> {
    const next = this.opChain.catch(() => undefined).then(task);
    this.opChain = next;
    return next;
  }

  private isEpochCurrent(epoch: number): boolean {
    return !this.disposed && this.globalEpoch === epoch;
  }

  private cancelRetry(opId: string): void {
    const timer = this.retryTimers.get(opId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.retryTimers.delete(opId);
    }
  }

  private cancelAllRetries(): void {
    for (const timer of this.retryTimers.values()) {
      clearTimeout(timer);
    }
    this.retryTimers.clear();
    this.retryAttempts.clear();
    clearTimeout(this.rateLimitPause?.timer);
    this.rateLimitPause = null;
  }

  private pauseForRateLimit(delay: number): void {
    const until = Date.now() + delay;
    if (this.rateLimitPause !== null && this.rateLimitPause.until >= until) {
      return;
    }
    clearTimeout(this.rateLimitPause?.timer);
    const timer = setTimeout(() => {
      this.rateLimitPause = null;
      void this.flushAll({ automatic: true });
    }, delay);
    this.rateLimitPause = { until, timer };
  }

  private setOpState(opId: string, state: OpRuntimeStatus): void {
    if (this.disposed) {
      return;
    }
    this.states.set(opId, state);
    this.emit();
  }

  private isWaitingForRetry(opId: string): boolean {
    return this.states.get(opId)?.status === "error" && this.retryTimers.has(opId);
  }

  /** Whether an automatic flush must leave this operation alone: not due yet, or out of retries. */
  private skipsAutomaticFlush(opId: string): boolean {
    const state = this.states.get(opId);
    return this.isWaitingForRetry(opId) || (state?.status === "error" && state.retry === undefined);
  }

  /** So that a 429 only postpones these ops: the automatic pass after it skips failed ones. */
  private clearTransientErrors(): void {
    for (const { opId } of this.ops) {
      if (this.states.get(opId)?.status === "error" && !this.hasPermanentError(opId)) {
        this.states.set(opId, this.waitingStatus(opId));
      }
    }
  }

  private hasPermanentError(opId: string): boolean {
    const state = this.states.get(opId);
    return state?.status === "error" && isPermanentOpError(state.error);
  }

  private isNotStored(opId: string): boolean {
    const op = this.ops.find((o) => o.opId === opId);
    return op !== undefined && isPendingOpUnstored(op);
  }

  /** Waiting for a connection, with a warning when the operation is only in memory. */
  private waitingStatus(opId: string): OpRuntimeStatus {
    return !isOnline() && this.isNotStored(opId)
      ? { status: "error", error: new NotStoredError(), notStored: true }
      : PENDING_STATUS;
  }

  private recordFailure(opId: string, error: unknown): void {
    this.cancelRetry(opId);
    if (isUnauthenticated(error)) {
      this.retryAttempts.delete(opId);
      this.setOpState(opId, { status: "error", error });
      void this.queryClient.invalidateQueries({ queryKey: ["session"] });
      return;
    }
    if (!isOnline() && error instanceof TypeError) {
      this.retryAttempts.delete(opId);
      this.setOpState(opId, this.waitingStatus(opId));
      return;
    }
    const notStored = this.isNotStored(opId) ? { notStored: true as const } : {};
    const attempt = (this.retryAttempts.get(opId) ?? 0) + 1;
    if (!isTransientError(error) || attempt > MAX_AUTO_RETRIES) {
      this.retryAttempts.delete(opId);
      this.setOpState(opId, { status: "error", error, ...notStored });
      return;
    }
    this.retryAttempts.set(opId, attempt);
    const delay = retryDelayMs(attempt, error);
    if (isRateLimited(error)) {
      this.pauseForRateLimit(delay);
    }
    const epoch = this.globalEpoch;
    this.setOpState(opId, {
      status: "error",
      error,
      retry: { attempt, maxAttempts: MAX_AUTO_RETRIES, at: Date.now() + delay },
      ...notStored,
    });
    this.retryTimers.set(
      opId,
      setTimeout(() => {
        this.retryTimers.delete(opId);
        if (this.isEpochCurrent(epoch) && this.ops.some((o) => o.opId === opId)) {
          void this.flushAll({ automatic: true });
        }
      }, delay),
    );
  }

  private syncOpsFromDb(ops: PendingOp[]): void {
    this.ops = ops;
    const activeIds = new Set(ops.map((o) => o.opId));
    for (const id of Array.from(this.states.keys())) {
      if (!activeIds.has(id)) {
        this.states.delete(id);
        this.cancelRetry(id);
        this.retryAttempts.delete(id);
      }
    }
    for (const op of ops) {
      const state = this.states.get(op.opId);
      const isWaiting =
        state === undefined ||
        state.status === "pending" ||
        (state.status === "error" && state.error instanceof NotStoredError);
      if (isWaiting) {
        this.states.set(op.opId, this.waitingStatus(op.opId));
      }
    }
  }

  private async ensureHydrated(epoch: number): Promise<void> {
    if (this.hydrated) {
      return;
    }
    const persisted = await readAllPendingOps();
    if (!this.isEpochCurrent(epoch)) {
      return;
    }
    this.hydrated = true;
    this.syncOpsFromDb(persisted);
    if (persisted.length > 0) {
      this.emit();
    }
  }

  /**
   * Loads persisted structural operations from Dexie `db.ops` (rehydrating statuses as `"pending"`)
   * and triggers a background flush when `autoFlush` is true and online.
   */
  async hydrate(autoFlush = false): Promise<void> {
    const epoch = this.globalEpoch;
    await this.runSerialized(async () => {
      if (!this.isEpochCurrent(epoch)) {
        return;
      }
      const persisted = await readAllPendingOps();
      if (!this.isEpochCurrent(epoch)) {
        return;
      }
      this.hydrated = true;
      this.syncOpsFromDb(persisted);
      this.emit();
    });
    if (autoFlush && this.isEpochCurrent(epoch) && isOnline() && this.ops.length > 0) {
      void this.flushAll();
    }
  }

  private shouldQueueImmediately(ids: readonly (string | undefined)[]): boolean {
    if (!isOnline()) {
      return true;
    }
    const idSet = new Set<string>();
    for (const id of ids) {
      if (id === undefined) {
        continue;
      }
      if (isLocalId(id)) {
        return true;
      }
      idSet.add(id);
    }
    return this.ops.some((op) => opTouchesAnyId(op, idSet));
  }

  private async assertS3FolderMutationAllowed(
    folderId: string,
    extraIds: readonly (string | undefined)[],
  ): Promise<void> {
    if (this.backend !== "s3") {
      return;
    }
    if (!isOnline()) {
      throw new FolderMutationBlockedError(
        "Renaming or moving folders on S3 requires a connection.",
      );
    }
    if (isLocalId(folderId) || extraIds.some((id) => id !== undefined && isLocalId(id))) {
      throw new FolderMutationBlockedError(
        "Finish syncing pending changes in this folder before renaming or moving it.",
      );
    }
    const { folderIds, fileIds } = await collectSubtreeIds(this.queryClient, folderId);
    const idSet = new Set<string>([...folderIds, ...fileIds]);
    for (const id of extraIds) {
      if (id !== undefined) {
        idSet.add(id);
      }
    }
    if (this.ops.some((op) => opTouchesAnyId(op, idSet))) {
      throw new FolderMutationBlockedError(
        "Finish syncing pending changes in this folder before renaming or moving it.",
      );
    }
    for (const fileId of fileIds) {
      if (
        this.syncQueue.hasPendingForFile(fileId) ||
        (await readPendingWrite(fileId)) !== undefined
      ) {
        throw new FolderMutationBlockedError(
          "Finish syncing pending changes in this folder before renaming or moving it.",
        );
      }
    }
  }

  /**
   * Creates a Markdown note. Runs eagerly online when no blocking queued ops exist;
   * queues locally when offline, under a `local:` parent, or on transient network/5xx errors.
   */
  async createFile(options: CreateFileOptions): Promise<CreateFileResult> {
    const {
      parentId,
      name,
      initialContent = "",
      openExistingOnConflict = false,
      autoSuffixOnConflict = name === undefined,
    } = options;
    const epoch = this.globalEpoch;
    await this.ensureHydrated(epoch);

    const queueLocally = async (
      candidateName: string,
      transientError?: unknown,
    ): Promise<CreateFileResult> => {
      const now = Date.now();
      const localId = makeLocalId();
      const node: DriveNode = {
        id: localId,
        name: candidateName,
        kind: "markdown",
        modifiedTime: nowIso(now),
      };
      const op: PendingOp = {
        opId: makeOpId(),
        kind: "create_file",
        targetId: localId,
        targetName: candidateName,
        parentId,
        name: candidateName,
        initialContent,
        ...(openExistingOnConflict ? { openExistingOnConflict: true } : {}),
        ...(autoSuffixOnConflict ? { autoSuffixOnConflict: true } : {}),
        createdAt: now,
        updatedAt: now,
      };

      const result = await this.runSerialized(async () => {
        const res = await enqueueOrCoalesceOp(op, { inFlightOpId: this.inFlightOpId });
        await addCachedChild(parentId, node);
        await writeCachedFile(localId, initialContent, "");
        return res;
      });
      if (!this.isEpochCurrent(epoch)) {
        return {
          status: "queued",
          node,
          revision: "",
          content: initialContent,
          created: true,
          opId: op.opId,
        };
      }

      this.addChildOrSeed(parentId, node);
      upsertVaultIndexNode(this.queryClient, parentId, node);
      this.queryClient.setQueryData(["files", localId, "content"], {
        text: initialContent,
        revision: "",
      });

      this.syncOpsFromDb(result.ops);
      if (transientError !== undefined && result.activeOp !== null) {
        this.recordFailure(result.activeOp.opId, transientError);
      } else {
        this.emit();
        if (isOnline()) {
          void this.flushAll();
        }
      }

      return {
        status: "queued",
        node,
        revision: "",
        content: initialContent,
        created: true,
        opId: result.activeOp?.opId ?? op.opId,
      };
    };

    const pickLocalCandidate = (): string => {
      if (name !== undefined) {
        return name;
      }
      return pickUntitledName(getFolderChildNames(this.queryClient, parentId), 1);
    };

    if (this.shouldQueueImmediately([parentId])) {
      return queueLocally(pickLocalCandidate());
    }

    // Case 2: Eager online execution.
    if (name !== undefined && !autoSuffixOnConflict) {
      try {
        const created = await apiCreateFile(parentId, name, initialContent);
        this.onNetworkSuccess?.();
        if (this.isEpochCurrent(epoch)) {
          addChild(this.queryClient, parentId, created.node);
          upsertVaultIndexNode(this.queryClient, parentId, created.node);
          void addCachedChild(parentId, created.node);
          void writeCachedFile(created.node.id, initialContent, created.revision);
          this.syncQueue.unmarkDeletedFile(created.node.id);
          this.syncQueue.observeRemoteRevision(created.node.id, created.revision, initialContent);
          this.queryClient.setQueryData(["files", created.node.id, "content"], {
            text: initialContent,
            revision: created.revision,
          });
        }
        return {
          status: "synced",
          node: created.node,
          revision: created.revision,
          content: initialContent,
          created: true,
        };
      } catch (err) {
        if (openExistingOnConflict && isNameExists(err)) {
          try {
            const rawChildren = await fetchChildren(parentId);
            const children = this.overlayListing(parentId, rawChildren);
            this.queryClient.setQueryData(childrenKey(parentId), children);
            void writeCachedFolder(parentId, children);
            const existing = children.find(
              (n) => n.kind === "markdown" && n.name.toLowerCase() === name.toLowerCase(),
            );
            if (existing !== undefined) {
              return {
                status: "synced",
                node: existing,
                revision: "",
                content: "",
                created: false,
              };
            }
          } catch (lookupErr) {
            if (isTransientError(lookupErr)) {
              if (lookupErr instanceof TypeError) {
                this.onNetworkError?.();
              }
              return queueLocally(name, lookupErr);
            }
            throw lookupErr;
          }
        }
        if (isTransientError(err)) {
          if (err instanceof TypeError) {
            this.onNetworkError?.();
          }
          return queueLocally(name, err);
        }
        if (isUnauthenticated(err)) {
          void this.queryClient.invalidateQueries({ queryKey: ["session"] });
        }
        throw err;
      }
    }

    // Eager online creation with `autoSuffixOnConflict` (Untitled.md, Untitled 2.md, …).
    const taken = new Set(getFolderChildNames(this.queryClient, parentId));
    let nextIndex = 1;
    let lastCandidate = name ?? pickUntitledName(taken, nextIndex);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const candidate =
        attempt === 0 && name !== undefined ? name : pickUntitledName(taken, nextIndex);
      lastCandidate = candidate;
      try {
        const created = await apiCreateFile(parentId, candidate, initialContent);
        this.onNetworkSuccess?.();
        if (this.isEpochCurrent(epoch)) {
          addChild(this.queryClient, parentId, created.node);
          upsertVaultIndexNode(this.queryClient, parentId, created.node);
          void addCachedChild(parentId, created.node);
          void writeCachedFile(created.node.id, initialContent, created.revision);
          this.syncQueue.unmarkDeletedFile(created.node.id);
          this.syncQueue.observeRemoteRevision(created.node.id, created.revision, initialContent);
          this.queryClient.setQueryData(["files", created.node.id, "content"], {
            text: initialContent,
            revision: created.revision,
          });
        }
        return {
          status: "synced",
          node: created.node,
          revision: created.revision,
          content: initialContent,
          created: true,
        };
      } catch (err) {
        if (isNameExists(err)) {
          taken.add(candidate);
          nextIndex += 1;
          continue;
        }
        if (isTransientError(err)) {
          if (err instanceof TypeError) {
            this.onNetworkError?.();
          }
          return queueLocally(lastCandidate, err);
        }
        if (isUnauthenticated(err)) {
          void this.queryClient.invalidateQueries({ queryKey: ["session"] });
        }
        throw err;
      }
    }

    const fallback = `Untitled ${Date.now()}.md`;
    try {
      const created = await apiCreateFile(parentId, fallback, initialContent);
      this.onNetworkSuccess?.();
      if (this.isEpochCurrent(epoch)) {
        addChild(this.queryClient, parentId, created.node);
        upsertVaultIndexNode(this.queryClient, parentId, created.node);
        void addCachedChild(parentId, created.node);
        void writeCachedFile(created.node.id, initialContent, created.revision);
        this.syncQueue.unmarkDeletedFile(created.node.id);
        this.syncQueue.observeRemoteRevision(created.node.id, created.revision, initialContent);
        this.queryClient.setQueryData(["files", created.node.id, "content"], {
          text: initialContent,
          revision: created.revision,
        });
      }
      return {
        status: "synced",
        node: created.node,
        revision: created.revision,
        content: initialContent,
        created: true,
      };
    } catch (err) {
      if (isTransientError(err)) {
        if (err instanceof TypeError) {
          this.onNetworkError?.();
        }
        return queueLocally(fallback, err);
      }
      if (isUnauthenticated(err)) {
        void this.queryClient.invalidateQueries({ queryKey: ["session"] });
      }
      throw err;
    }
  }

  /** Creates a subfolder eagerly online or queued locally when offline/blocked/transiently failing. */
  async createFolder(options: CreateFolderOptions): Promise<CreateFolderResult> {
    const { parentId, name, adoptExistingOnConflict = false } = options;
    const epoch = this.globalEpoch;
    await this.ensureHydrated(epoch);

    const queueLocally = async (transientError?: unknown): Promise<CreateFolderResult> => {
      const now = Date.now();
      const localId = makeLocalId();
      const node: DriveNode = {
        id: localId,
        name,
        kind: "folder",
        modifiedTime: nowIso(now),
      };
      const op: PendingOp = {
        opId: makeOpId(),
        kind: "create_folder",
        targetId: localId,
        targetName: name,
        parentId,
        name,
        ...(adoptExistingOnConflict ? { adoptExistingOnConflict: true } : {}),
        createdAt: now,
        updatedAt: now,
      };

      const result = await this.runSerialized(async () => {
        const res = await enqueueOrCoalesceOp(op, { inFlightOpId: this.inFlightOpId });
        await addCachedChild(parentId, node);
        await writeCachedFolder(localId, []);
        return res;
      });
      if (!this.isEpochCurrent(epoch)) {
        return { status: "queued", node, created: true, opId: op.opId };
      }

      this.addChildOrSeed(parentId, node);
      upsertVaultIndexNode(this.queryClient, parentId, node);
      this.queryClient.setQueryData<DriveNode[]>(childrenKey(localId), []);

      this.syncOpsFromDb(result.ops);
      if (transientError !== undefined && result.activeOp !== null) {
        this.recordFailure(result.activeOp.opId, transientError);
      } else {
        this.emit();
        if (isOnline()) {
          void this.flushAll();
        }
      }
      return {
        status: "queued",
        node,
        created: true,
        opId: result.activeOp?.opId ?? op.opId,
      };
    };

    if (this.shouldQueueImmediately([parentId]) || holdsFolderName(this.ops, parentId, name)) {
      return queueLocally();
    }

    try {
      const folder = await apiCreateFolder(parentId, name);
      this.onNetworkSuccess?.();
      if (this.isEpochCurrent(epoch)) {
        addChild(this.queryClient, parentId, folder);
        upsertVaultIndexNode(this.queryClient, parentId, folder);
        void addCachedChild(parentId, folder);
        if (this.queryClient.getQueryData(childrenKey(folder.id)) === undefined) {
          this.queryClient.setQueryData<DriveNode[]>(childrenKey(folder.id), []);
        }
        void writeCachedFolder(folder.id, []);
      }
      return { status: "synced", node: folder, created: true };
    } catch (err) {
      if (adoptExistingOnConflict && isNameExists(err)) {
        try {
          const rawChildren = await fetchChildren(parentId);
          const children = this.overlayListing(parentId, rawChildren);
          this.queryClient.setQueryData(childrenKey(parentId), children);
          void writeCachedFolder(parentId, children);
          const existing = matchFolderChild(children, name);
          if (existing !== undefined) {
            return { status: "synced", node: existing, created: false };
          }
        } catch (lookupErr) {
          if (isTransientError(lookupErr)) {
            if (lookupErr instanceof TypeError) {
              this.onNetworkError?.();
            }
            return queueLocally(lookupErr);
          }
          throw lookupErr;
        }
      }
      if (isTransientError(err)) {
        if (err instanceof TypeError) {
          this.onNetworkError?.();
        }
        return queueLocally(err);
      }
      if (isUnauthenticated(err)) {
        void this.queryClient.invalidateQueries({ queryKey: ["session"] });
      }
      throw err;
    }
  }

  /** Renames a Markdown file (eagerly through `syncQueue.renameFile` online, or queued locally). */
  async renameFile(fileId: string, name: string, previousName?: string): Promise<RenameResult> {
    const epoch = this.globalEpoch;
    await this.ensureHydrated(epoch);
    const existing = findNode(this.queryClient, fileId);
    const prevName = previousName ?? existing?.name ?? name;
    const parentId = knownParentId(this.queryClient, fileId);

    const queueLocally = async (transientError?: unknown): Promise<RenameResult> => {
      const now = Date.now();
      const node: DriveNode = {
        id: fileId,
        name,
        kind: existing?.kind ?? "markdown",
        modifiedTime: nowIso(now),
      };
      const op: PendingOp = {
        opId: makeOpId(),
        kind: "rename_file",
        targetId: fileId,
        targetName: name,
        name,
        previousName: prevName,
        createdAt: now,
        updatedAt: now,
      };
      const result = await this.runSerialized(async () => {
        const res = await enqueueOrCoalesceOp(op, { inFlightOpId: this.inFlightOpId });
        await renameCachedChild(fileId, node);
        return res;
      });
      if (!this.isEpochCurrent(epoch)) {
        return { status: "queued", node, opId: result.activeOp?.opId };
      }

      renameChild(this.queryClient, fileId, node);
      renameInVaultIndex(this.queryClient, fileId, name, node.modifiedTime);

      this.syncOpsFromDb(result.ops);
      if (result.activeOp !== null) {
        if (transientError !== undefined) {
          this.recordFailure(result.activeOp.opId, transientError);
        } else {
          // Clear any prior error (e.g. 409 on create_file resolved by renaming) and retry online.
          this.cancelRetry(result.activeOp.opId);
          this.retryAttempts.delete(result.activeOp.opId);
          this.states.set(result.activeOp.opId, this.waitingStatus(result.activeOp.opId));
          this.emit();
          if (isOnline()) {
            void this.flushAll();
          }
        }
      } else {
        this.emit();
      }
      return { status: "queued", node, opId: result.activeOp?.opId };
    };

    if (this.shouldQueueImmediately([fileId, parentId])) {
      return queueLocally();
    }

    try {
      const result = await this.syncQueue.renameFile(fileId, name);
      this.onNetworkSuccess?.();
      if (this.isEpochCurrent(epoch)) {
        const idChanged = result.node.id !== fileId;
        if (idChanged) {
          const remap = await this.commitItemIdRemap(fileId, result.node);
          if (remap.hasOutbox && isOnline()) {
            void this.syncQueue.flushFile(result.node.id);
          }
        }
        const targetId = result.node.id;
        renameChild(this.queryClient, targetId, result.node);
        renameInVaultIndex(this.queryClient, targetId, result.node.name, result.node.modifiedTime);
        void renameCachedChild(targetId, result.node);
        void updateCachedVaultIndex((index) =>
          renamedInIndex(index, targetId, result.node.name, result.node.modifiedTime),
        );
      }
      return { status: "synced", node: result.node };
    } catch (err) {
      if (isTransientError(err)) {
        if (err instanceof TypeError) {
          this.onNetworkError?.();
        }
        return queueLocally(err);
      }
      if (isUnauthenticated(err)) {
        void this.queryClient.invalidateQueries({ queryKey: ["session"] });
      }
      throw err;
    }
  }

  /** Renames a folder (eagerly online or queued locally). */
  async renameFolder(folderId: string, name: string, previousName?: string): Promise<RenameResult> {
    const epoch = this.globalEpoch;
    await this.ensureHydrated(epoch);
    const existing = findNode(this.queryClient, folderId);
    const prevName = previousName ?? existing?.name ?? name;
    const parentId = knownParentId(this.queryClient, folderId);

    const queueLocally = async (
      transientError?: unknown,
      cursor?: string,
      replaceOpId?: string | null,
      reuseOpId?: string,
      sentPlan?: SentPlan,
    ): Promise<RenameResult> => {
      const now = Date.now();
      const opId = reuseOpId ?? makeOpId();
      const idempotencyKey = this.backend === "s3" ? opId : undefined;
      const node: DriveNode = {
        id: folderId,
        name,
        kind: "folder",
        modifiedTime: nowIso(now),
      };
      const op: PendingOp = {
        opId,
        kind: "rename_folder",
        targetId: folderId,
        targetName: name,
        name,
        previousName: prevName,
        ...(cursor !== undefined ? { cursor } : {}),
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        ...(sentPlan !== undefined ? { sentPlan } : {}),
        createdAt: now,
        updatedAt: now,
      };
      const result = await this.runSerialized(async () => {
        if (replaceOpId !== null && replaceOpId !== undefined) {
          await deletePendingOp(replaceOpId);
          this.activeOnlineOpIds.delete(replaceOpId);
        }
        const res = await enqueueOrCoalesceOp(op, { inFlightOpId: this.inFlightOpId });
        await renameCachedChild(folderId, node);
        return res;
      });
      if (!this.isEpochCurrent(epoch)) {
        return { status: "queued", node, opId: result.activeOp?.opId };
      }

      renameChild(this.queryClient, folderId, node);
      renameInVaultIndex(this.queryClient, folderId, name, node.modifiedTime);

      this.syncOpsFromDb(result.ops);
      if (result.activeOp !== null) {
        if (transientError !== undefined) {
          this.recordFailure(result.activeOp.opId, transientError);
        } else {
          this.cancelRetry(result.activeOp.opId);
          this.retryAttempts.delete(result.activeOp.opId);
          this.states.set(result.activeOp.opId, this.waitingStatus(result.activeOp.opId));
          this.emit();
          if (isOnline()) {
            void this.flushAll();
          }
        }
      } else {
        this.emit();
      }
      return { status: "queued", node, opId: result.activeOp?.opId };
    };

    await this.assertS3FolderMutationAllowed(folderId, [parentId]);
    // A release kept after a transient failure would make this plan hit 409; send it first.
    await this.releaseClaims(epoch);

    if (this.shouldQueueImmediately([folderId, parentId])) {
      return queueLocally();
    }

    const opId = makeOpId();
    const idempotencyKey = this.backend === "s3" ? opId : undefined;
    const runOnline = async (): Promise<
      | { kind: "synced"; result: RenameResult }
      | {
          kind: "queue";
          err: unknown;
          activeCursor: string | undefined;
          checkpointOpId: string | null;
        }
    > => {
      let activeCursor: string | undefined;
      let checkpointOpId: string | null = null;
      try {
        const updated = await apiRenameFolder(folderId, name, {
          idempotencyKey,
          onCursor: async (c) => {
            activeCursor = c;
            checkpointOpId = await this.persistOnlineCursor(
              epoch,
              checkpointOpId,
              opId,
              c,
              (id, cur) => {
                const now = Date.now();
                return {
                  opId: id,
                  kind: "rename_folder",
                  targetId: folderId,
                  targetName: name,
                  name,
                  previousName: prevName,
                  cursor: cur,
                  ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
                  createdAt: now,
                  updatedAt: now,
                };
              },
            );
          },
        });
        this.onNetworkSuccess?.();
        if (this.isEpochCurrent(epoch)) {
          if (updated.id !== folderId) {
            if (checkpointOpId !== null) {
              this.activeOnlineOpIds.delete(checkpointOpId);
            }
            await this.commitFolderIdRemap(folderId, updated, checkpointOpId ?? undefined);
            checkpointOpId = null;
          } else {
            await this.clearOnlineCheckpoint(epoch, checkpointOpId);
            checkpointOpId = null;
          }
          const targetId = updated.id;
          renameChild(this.queryClient, targetId, updated);
          renameInVaultIndex(this.queryClient, targetId, updated.name, updated.modifiedTime);
          void renameCachedChild(targetId, updated);
          void updateCachedVaultIndex((index) =>
            renamedInIndex(index, targetId, updated.name, updated.modifiedTime),
          );
        } else if (checkpointOpId !== null) {
          this.activeOnlineOpIds.delete(checkpointOpId);
        }
        return { kind: "synced", result: { status: "synced", node: updated } };
      } catch (err) {
        if (!this.isEpochCurrent(epoch)) {
          if (checkpointOpId !== null) {
            this.activeOnlineOpIds.delete(checkpointOpId);
          }
          throw err;
        }
        if (isTransientError(err)) {
          if (err instanceof TypeError) {
            this.onNetworkError?.();
          }
          return { kind: "queue", err, activeCursor, checkpointOpId };
        }
        await this.clearOnlineCheckpoint(epoch, checkpointOpId);
        if (isUnauthenticated(err)) {
          void this.queryClient.invalidateQueries({ queryKey: ["session"] });
        }
        throw err;
      }
    };
    const outcome = this.backend === "s3" ? await withOpLock(opId, runOnline) : await runOnline();
    if (outcome.kind === "queue") {
      const sentPlan: SentPlan | undefined =
        this.backend === "s3" && outcome.activeCursor === undefined
          ? { targetId: folderId, body: { name } }
          : undefined;
      return queueLocally(
        outcome.err,
        outcome.activeCursor,
        outcome.checkpointOpId,
        opId,
        sentPlan,
      );
    }
    return outcome.result;
  }

  /** Moves a note or folder to `toParentId` (file moves serialize through `syncQueue.moveFile`). */
  async moveNode(input: MoveNodeInput): Promise<MoveResult> {
    const epoch = this.globalEpoch;
    await this.ensureHydrated(epoch);
    const existing = input.node ?? findNode(this.queryClient, input.id);
    const fromParentId = input.fromParentId ?? knownParentId(this.queryClient, input.id);
    const targetName = input.name ?? existing?.name ?? input.id;
    const isFolder = input.kind === "folder";

    const queueLocally = async (
      transientError?: unknown,
      cursor?: string,
      replaceOpId?: string | null,
      reuseOpId?: string,
      sentPlan?: SentPlan,
    ): Promise<MoveResult> => {
      const now = Date.now();
      const opId = reuseOpId ?? makeOpId();
      const idempotencyKey = isFolder && this.backend === "s3" ? opId : undefined;
      const node: DriveNode = existing ?? {
        id: input.id,
        name: targetName,
        kind: input.kind,
        modifiedTime: nowIso(now),
      };
      const op: PendingOp = isFolder
        ? {
            opId,
            kind: "move_folder",
            targetId: input.id,
            targetName,
            parentId: input.toParentId,
            ...(fromParentId !== undefined ? { previousParentId: fromParentId } : {}),
            ...(cursor !== undefined ? { cursor } : {}),
            ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
            ...(sentPlan !== undefined ? { sentPlan } : {}),
            createdAt: now,
            updatedAt: now,
          }
        : {
            opId,
            kind: "move_file",
            targetId: input.id,
            targetName,
            parentId: input.toParentId,
            ...(fromParentId !== undefined ? { previousParentId: fromParentId } : {}),
            createdAt: now,
            updatedAt: now,
          };
      const result = await this.runSerialized(async () => {
        if (replaceOpId !== null && replaceOpId !== undefined) {
          await deletePendingOp(replaceOpId);
          this.activeOnlineOpIds.delete(replaceOpId);
        }
        const res = await enqueueOrCoalesceOp(op, { inFlightOpId: this.inFlightOpId });
        await moveCachedChild(node, input.toParentId);
        return res;
      });
      if (!this.isEpochCurrent(epoch)) {
        return { status: "queued", node, opId: result.activeOp?.opId };
      }

      removeChild(this.queryClient, node.id);
      this.addChildOrSeed(input.toParentId, node);
      moveInVaultIndex(this.queryClient, node.id, input.toParentId);

      this.syncOpsFromDb(result.ops);
      if (result.activeOp !== null) {
        if (transientError !== undefined) {
          this.recordFailure(result.activeOp.opId, transientError);
        } else {
          this.cancelRetry(result.activeOp.opId);
          this.retryAttempts.delete(result.activeOp.opId);
          this.states.set(result.activeOp.opId, this.waitingStatus(result.activeOp.opId));
          this.emit();
          if (isOnline()) {
            void this.flushAll();
          }
        }
      } else {
        this.emit();
      }
      return { status: "queued", node, opId: result.activeOp?.opId };
    };

    if (isFolder) {
      await this.assertS3FolderMutationAllowed(input.id, [fromParentId, input.toParentId]);
      // A release kept after a transient failure would make this plan hit 409; send it first.
      await this.releaseClaims(epoch);
    }

    if (this.shouldQueueImmediately([input.id, fromParentId, input.toParentId])) {
      return queueLocally();
    }

    const opId = makeOpId();
    const idempotencyKey = isFolder && this.backend === "s3" ? opId : undefined;
    const runOnline = async (): Promise<
      | { kind: "synced"; result: MoveResult }
      | {
          kind: "queue";
          err: unknown;
          activeCursor: string | undefined;
          checkpointOpId: string | null;
        }
    > => {
      let activeCursor: string | undefined;
      let checkpointOpId: string | null = null;
      try {
        let updated: DriveNode;
        if (isFolder) {
          updated = await apiMoveFolder(input.id, input.toParentId, {
            idempotencyKey,
            onCursor: async (c) => {
              activeCursor = c;
              checkpointOpId = await this.persistOnlineCursor(
                epoch,
                checkpointOpId,
                opId,
                c,
                (id, cur) => {
                  const now = Date.now();
                  return {
                    opId: id,
                    kind: "move_folder",
                    targetId: input.id,
                    targetName,
                    parentId: input.toParentId,
                    ...(fromParentId !== undefined ? { previousParentId: fromParentId } : {}),
                    cursor: cur,
                    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
                    createdAt: now,
                    updatedAt: now,
                  };
                },
              );
            },
          });
        } else {
          const res = await this.syncQueue.moveFile(input.id, input.toParentId);
          updated = res.node;
        }
        this.onNetworkSuccess?.();
        if (this.isEpochCurrent(epoch)) {
          if (isFolder && updated.id !== input.id) {
            if (checkpointOpId !== null) {
              this.activeOnlineOpIds.delete(checkpointOpId);
            }
            await this.commitFolderIdRemap(input.id, updated, checkpointOpId ?? undefined);
            checkpointOpId = null;
          } else {
            await this.clearOnlineCheckpoint(epoch, checkpointOpId);
            checkpointOpId = null;
            if (!isFolder && updated.id !== input.id) {
              const remap = await this.commitItemIdRemap(input.id, updated);
              if (remap.hasOutbox && isOnline()) {
                void this.syncQueue.flushFile(updated.id);
              }
            }
          }
          moveChild(this.queryClient, updated, input.toParentId);
          moveInVaultIndex(this.queryClient, updated.id, input.toParentId);
          void moveCachedChild(updated, input.toParentId);
          void updateCachedVaultIndex((index) => movedInIndex(index, updated.id, input.toParentId));
        } else if (checkpointOpId !== null) {
          this.activeOnlineOpIds.delete(checkpointOpId);
        }
        return { kind: "synced", result: { status: "synced", node: updated } };
      } catch (err) {
        if (!this.isEpochCurrent(epoch)) {
          if (checkpointOpId !== null) {
            this.activeOnlineOpIds.delete(checkpointOpId);
          }
          throw err;
        }
        if (isTransientError(err)) {
          if (err instanceof TypeError) {
            this.onNetworkError?.();
          }
          return { kind: "queue", err, activeCursor, checkpointOpId };
        }
        await this.clearOnlineCheckpoint(epoch, checkpointOpId);
        if (isUnauthenticated(err)) {
          void this.queryClient.invalidateQueries({ queryKey: ["session"] });
        }
        throw err;
      }
    };
    const outcome =
      isFolder && this.backend === "s3" ? await withOpLock(opId, runOnline) : await runOnline();
    if (outcome.kind === "queue") {
      const sentPlan: SentPlan | undefined =
        isFolder && this.backend === "s3" && outcome.activeCursor === undefined
          ? { targetId: input.id, body: { parentId: input.toParentId } }
          : undefined;
      return queueLocally(
        outcome.err,
        outcome.activeCursor,
        outcome.checkpointOpId,
        opId,
        sentPlan,
      );
    }
    return outcome.result;
  }

  moveFile(fileId: string, toParentId: string, fromParentId?: string): Promise<MoveResult> {
    return this.moveNode({ id: fileId, kind: "markdown", fromParentId, toParentId });
  }

  moveFolder(folderId: string, toParentId: string, fromParentId?: string): Promise<MoveResult> {
    return this.moveNode({ id: folderId, kind: "folder", fromParentId, toParentId });
  }

  /** Deletes a Markdown file (cancelling un-flushed `local:` creates with 0 network calls). */
  async deleteFile(fileId: string, parentId?: string, node?: DriveNode): Promise<DeleteResult> {
    const epoch = this.globalEpoch;
    await this.ensureHydrated(epoch);
    const existing = node ?? findNode(this.queryClient, fileId);
    const previousParentId = parentId ?? knownParentId(this.queryClient, fileId);
    const targetName = existing?.name ?? fileId;

    const cleanupLocalFileInMemory = (id: string) => {
      void this.syncQueue.cancelDeletedFile(id);
      removeChild(this.queryClient, id);
      removeFromVaultIndex(this.queryClient, id);
      this.queryClient.removeQueries({ queryKey: ["files", id, "content"], exact: true });
      removeRecentFile(id);
      setNoteLocked(id, false);
    };

    const queueLocally = async (transientError?: unknown): Promise<DeleteResult> => {
      const now = Date.now();
      const cachedContent = this.queryClient.getQueryData<{ text: string; revision: string }>([
        "files",
        fileId,
        "content",
      ]);
      const op: PendingOp = {
        opId: makeOpId(),
        kind: "delete_file",
        targetId: fileId,
        targetName,
        ...(previousParentId !== undefined ? { previousParentId } : {}),
        ...(existing !== undefined ? { previousNode: existing } : {}),
        ...(cachedContent !== undefined ? { previousFile: cachedContent } : {}),
        createdAt: now,
        updatedAt: now,
      };
      const result = await this.runSerialized(async () => {
        return enqueueOrCoalesceOp(op, { inFlightOpId: this.inFlightOpId });
      });
      if (!this.isEpochCurrent(epoch)) {
        return {
          status: result.activeOp === null ? "cancelled" : "queued",
          opId: result.activeOp?.opId,
        };
      }

      cleanupLocalFileInMemory(fileId);
      this.syncOpsFromDb(result.ops);

      if (result.activeOp === null) {
        this.emit();
        return { status: "cancelled" };
      }

      if (transientError !== undefined) {
        this.recordFailure(result.activeOp.opId, transientError);
      } else {
        this.emit();
        if (isOnline()) {
          void this.flushAll();
        }
      }
      return { status: "queued", opId: result.activeOp.opId };
    };

    if (this.shouldQueueImmediately([fileId, previousParentId])) {
      return queueLocally();
    }

    try {
      await apiDeleteFile(fileId);
      this.onNetworkSuccess?.();
      if (this.isEpochCurrent(epoch)) {
        cleanupLocalFileInMemory(fileId);
        void removeCachedChild(fileId);
        void deleteCachedFile(fileId);
        void updateCachedVaultIndex((index) => removedFromIndex(index, fileId));
      }
      return { status: "synced" };
    } catch (err) {
      if (isTransientError(err)) {
        if (err instanceof TypeError) {
          this.onNetworkError?.();
        }
        return queueLocally(err);
      }
      if (isUnauthenticated(err)) {
        void this.queryClient.invalidateQueries({ queryKey: ["session"] });
      }
      throw err;
    }
  }

  /**
   * Deletes a folder and its entire descendant subtree (cancelling un-flushed local creates and
   * emitting deletes for real items that had been moved into a deleted local folder).
   */
  async deleteFolder(
    folderId: string,
    parentId?: string,
    node?: DriveNode,
    options?: { onlyIfEmpty?: boolean },
  ): Promise<DeleteResult> {
    const onlyIfEmpty = options?.onlyIfEmpty === true;
    const epoch = this.globalEpoch;
    await this.ensureHydrated(epoch);
    const existing = node ?? findNode(this.queryClient, folderId);
    const previousParentId = parentId ?? knownParentId(this.queryClient, folderId);
    const targetName = existing?.name ?? folderId;
    const descendants = collectDescendantIds(this.queryClient, folderId);

    const cleanupLocalSubtreeInMemory = (
      folderIds: readonly string[],
      fileIds: readonly string[],
    ) => {
      removeChild(this.queryClient, folderId);
      removeFromVaultIndex(this.queryClient, folderId, { folderIds, fileIds });
      for (const fid of folderIds) {
        this.queryClient.removeQueries({ queryKey: childrenKey(fid), exact: true });
      }
      for (const fileId of fileIds) {
        void this.syncQueue.cancelDeletedFile(fileId);
        this.queryClient.removeQueries({ queryKey: ["files", fileId, "content"], exact: true });
        removeRecentFile(fileId);
        setNoteLocked(fileId, false);
      }
    };

    const queueLocally = async (
      transientError?: unknown,
      cursor?: string,
      replaceOpId?: string | null,
      reuseOpId?: string,
    ): Promise<DeleteResult> => {
      const now = Date.now();
      const opId = reuseOpId ?? makeOpId();
      const idempotencyKey = this.backend === "s3" ? opId : undefined;
      const op: PendingOp = {
        opId,
        kind: "delete_folder",
        targetId: folderId,
        targetName,
        ...(previousParentId !== undefined ? { previousParentId } : {}),
        ...(existing !== undefined ? { previousNode: existing } : {}),
        ...(onlyIfEmpty ? { onlyIfEmpty } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        createdAt: now,
        updatedAt: now,
      };
      const result = await this.runSerialized(async () => {
        if (replaceOpId !== null && replaceOpId !== undefined) {
          await deletePendingOp(replaceOpId);
          this.activeOnlineOpIds.delete(replaceOpId);
        }
        return enqueueOrCoalesceOp(op, {
          inFlightOpId: this.inFlightOpId,
          knownDescendantFolderIds: descendants.folderIds,
          knownDescendantFileIds: descendants.fileIds,
        });
      });
      if (!this.isEpochCurrent(epoch)) {
        return {
          status:
            result.activeOp === null && result.emittedDeleteOps.length === 0
              ? "cancelled"
              : "queued",
          opId: result.activeOp?.opId,
        };
      }

      const allDeletedFolders = Array.from(
        new Set([...descendants.folderIds, ...result.deletedFolderIds]),
      );
      const allDeletedFiles = Array.from(
        new Set([...descendants.fileIds, ...result.deletedFileIds]),
      );
      cleanupLocalSubtreeInMemory(allDeletedFolders, allDeletedFiles);
      this.syncOpsFromDb(result.ops);

      if (result.activeOp === null && result.emittedDeleteOps.length === 0) {
        this.emit();
        return { status: "cancelled" };
      }

      if (transientError !== undefined && result.activeOp !== null) {
        this.recordFailure(result.activeOp.opId, transientError);
      } else {
        this.emit();
        if (isOnline()) {
          void this.flushAll();
        }
      }
      return {
        status: "queued",
        opId: result.activeOp?.opId ?? result.emittedDeleteOps[0]?.opId,
      };
    };

    const blockingIds = [
      folderId,
      previousParentId,
      ...descendants.folderIds,
      ...descendants.fileIds,
    ];
    // The tree no longer shows where a queued move came from, so any queued move sends the delete
    // through the queue, which holds it back only for moves out of this folder.
    // Read from storage, because another tab may have queued it.
    const hasQueuedMove = (await readAllPendingOps()).some(
      (o) => o.kind === "move_file" || o.kind === "move_folder",
    );
    if (hasQueuedMove || this.shouldQueueImmediately(blockingIds)) {
      return queueLocally();
    }

    const opId = makeOpId();
    const idempotencyKey = this.backend === "s3" ? opId : undefined;
    const runOnline = async (): Promise<
      | { kind: "synced"; result: DeleteResult }
      | {
          kind: "queue";
          err: unknown;
          activeCursor: string | undefined;
          checkpointOpId: string | null;
        }
    > => {
      let activeCursor: string | undefined;
      let checkpointOpId: string | null = null;
      try {
        if (onlyIfEmpty) {
          await assertFolderEmpty(folderId);
        }
        await apiDeleteFolder(folderId, {
          idempotencyKey,
          onCursor: async (c) => {
            activeCursor = c;
            checkpointOpId = await this.persistOnlineCursor(
              epoch,
              checkpointOpId,
              opId,
              c,
              (id, cur) => {
                const now = Date.now();
                return {
                  opId: id,
                  kind: "delete_folder",
                  targetId: folderId,
                  targetName,
                  ...(previousParentId !== undefined ? { previousParentId } : {}),
                  ...(existing !== undefined ? { previousNode: existing } : {}),
                  ...(onlyIfEmpty ? { onlyIfEmpty } : {}),
                  cursor: cur,
                  ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
                  createdAt: now,
                  updatedAt: now,
                };
              },
            );
          },
        });
        this.onNetworkSuccess?.();
        if (this.isEpochCurrent(epoch)) {
          await this.clearOnlineCheckpoint(epoch, checkpointOpId);
          checkpointOpId = null;
          const deleted = await deleteCachedSubtree(
            folderId,
            descendants.folderIds,
            descendants.fileIds,
          );
          void removeCachedChild(folderId);
          const allFolders = Array.from(new Set([...descendants.folderIds, ...deleted.folderIds]));
          const allFiles = Array.from(new Set([...descendants.fileIds, ...deleted.fileIds]));
          cleanupLocalSubtreeInMemory(allFolders, allFiles);
          void updateCachedVaultIndex((index) =>
            removedFromIndex(index, folderId, { folderIds: allFolders, fileIds: allFiles }),
          );
        } else if (checkpointOpId !== null) {
          this.activeOnlineOpIds.delete(checkpointOpId);
        }
        return { kind: "synced", result: { status: "synced" } };
      } catch (err) {
        if (!this.isEpochCurrent(epoch)) {
          if (checkpointOpId !== null) {
            this.activeOnlineOpIds.delete(checkpointOpId);
          }
          throw err;
        }
        if (isTransientError(err)) {
          if (err instanceof TypeError) {
            this.onNetworkError?.();
          }
          return { kind: "queue", err, activeCursor, checkpointOpId };
        }
        await this.clearOnlineCheckpoint(epoch, checkpointOpId);
        if (isUnauthenticated(err)) {
          void this.queryClient.invalidateQueries({ queryKey: ["session"] });
        }
        throw err;
      }
    };
    const outcome = this.backend === "s3" ? await withOpLock(opId, runOnline) : await runOnline();
    if (outcome.kind === "queue") {
      return queueLocally(outcome.err, outcome.activeCursor, outcome.checkpointOpId, opId);
    }
    return outcome.result;
  }

  /**
   * Drains queued structural ops in strict FIFO `++seq` order.
   * When an op fails, dependent ops touching its id (directly or transitively) pause while
   * independent ops continue flushing.
   */
  flushAll(options?: { force?: boolean; automatic?: boolean }): Promise<void> {
    if (this.disposed || !isOnline()) {
      return Promise.resolve();
    }
    const force = options?.force === true;
    const automatic = options?.automatic === true;
    if (!automatic) {
      this.cancelAllRetries();
      if (force) {
        for (const op of this.ops) {
          const st = this.states.get(op.opId);
          if (st?.status === "error") {
            this.states.set(op.opId, PENDING_STATUS);
          }
        }
        this.emit();
      }
    }
    if (this.flushing !== null) {
      this.flushAgain = true;
      this.flushAgainAutomatic &&= automatic;
      return this.flushing;
    }

    const epoch = this.globalEpoch;
    const run = (async () => {
      let isAutomatic = automatic;
      do {
        this.flushAgain = false;
        this.flushAgainAutomatic = true;
        if (!isAutomatic) {
          this.clearTransientErrors();
        }
        await this.drainOnce(epoch, { force, automatic: isAutomatic });
        isAutomatic = this.flushAgainAutomatic;
      } while (this.flushAgain && this.isEpochCurrent(epoch) && isOnline());
    })().finally(() => {
      if (this.flushing === run) {
        this.flushing = null;
      }
    });

    this.flushing = run;
    return run;
  }

  private async drainOnce(
    epoch: number,
    { force, automatic }: { force: boolean; automatic: boolean },
  ): Promise<void> {
    await this.ensureHydrated(epoch);
    const blockedIds = new Set<string>();
    const attemptedInPass = new Set<string>();

    while (this.isEpochCurrent(epoch) && isOnline()) {
      // Release abandoned S3 claims first, so a later op into the same name does not hit 409.
      await this.releaseClaims(epoch);
      const ops = await readAllPendingOps();
      if (!this.isEpochCurrent(epoch)) {
        return;
      }
      this.syncOpsFromDb(ops);
      if (this.rateLimitPause !== null) {
        this.emit();
        return;
      }

      // Rebuilt on every step: the moves a folder delete waits for can land later in this pass.
      const heldIds = new Set<string>();
      // Items whose op the backend refused, or that need such an item: only the user can go on.
      const refusedIds = new Set<string>();
      const refusedOpIds = new Set<string>();
      const skipped: PendingOp[] = [];
      // A refused op that would only put its item in the deleted folder is not worth waiting for.
      const waitsForOthers = (op: PendingOp) => {
        const holding = new Set(opsHoldingBack(op, ops));
        return ops.some(
          (o) => holding.has(o.opId) && !(refusedOpIds.has(o.opId) && endsInDeletedFolder(o, op)),
        );
      };
      let nextOp: PendingOp | undefined;
      for (const op of ops) {
        if (
          this.hasPermanentError(op.opId) ||
          refusedIds.has(op.targetId) ||
          ("parentId" in op && refusedIds.has(op.parentId))
        ) {
          refusedIds.add(op.targetId);
          refusedOpIds.add(op.opId);
        }
        const isBlocked =
          this.activeOnlineOpIds.has(op.opId) ||
          attemptedInPass.has(op.opId) ||
          blockedIds.has(op.targetId) ||
          ("parentId" in op && blockedIds.has(op.parentId)) ||
          (!force && this.hasPermanentError(op.opId)) ||
          (automatic && this.skipsAutomaticFlush(op.opId));
        if (isBlocked) {
          blockedIds.add(op.targetId);
          skipped.push(op);
          continue;
        }
        const parentId =
          "parentId" in op ? op.parentId : knownParentId(this.queryClient, op.targetId);
        const isHeld =
          heldIds.has(op.targetId) ||
          ("parentId" in op && heldIds.has(op.parentId)) ||
          waitsForOthers(op) ||
          reusesDeletedName(op, parentId, skipped);
        if (isHeld) {
          heldIds.add(op.targetId);
          skipped.push(op);
          continue;
        }
        nextOp = op;
        break;
      }

      if (nextOp === undefined) {
        this.emit();
        return;
      }

      attemptedInPass.add(nextOp.opId);
      const outcome = await this.executeOp(nextOp, epoch);
      if (outcome === "blocked") {
        blockedIds.add(nextOp.targetId);
      } else if (outcome === "offline") {
        return;
      }
    }
  }

  /** The folder to adopt under `name`, unless its delete is queued: new notes would go with it. */
  private matchKeptFolder(children: DriveNode[], name: string): DriveNode | undefined {
    const match = matchFolderChild(children, name);
    const isDeleted = this.ops.some((o) => o.kind === "delete_folder" && o.targetId === match?.id);
    return isDeleted ? undefined : match;
  }

  private async executeOp(op: PendingOp, epoch: number): Promise<"ok" | "blocked" | "offline"> {
    if (!this.isEpochCurrent(epoch) || this.discardedOpIds.has(op.opId)) {
      return "ok";
    }
    this.inFlightOpId = op.opId;
    this.cancelRetry(op.opId);
    this.setOpState(op.opId, { status: "syncing" });

    try {
      switch (op.kind) {
        case "create_file": {
          const outbox = await readPendingWrite(op.targetId);
          const cached = await readCachedFile(op.targetId);
          const textToSend = outbox?.text ?? cached?.text ?? op.initialContent;
          const sentSeq = outbox?.seq;

          let realNode: DriveNode;
          let revision = "";
          let adoptedExisting = false;

          try {
            const res = await apiCreateFile(op.parentId, op.name, textToSend);
            realNode = res.node;
            revision = res.revision;
          } catch (err) {
            if (isNameExists(err) && op.autoSuffixOnConflict) {
              const taken = new Set(getFolderChildNames(this.queryClient, op.parentId));
              taken.add(op.name);
              let createdRes: { node: DriveNode; revision: string } | null = null;
              let nextIndex = 2;
              for (let attempt = 0; attempt < 20; attempt += 1) {
                const candidate = pickUntitledName(taken, nextIndex);
                try {
                  createdRes = await apiCreateFile(op.parentId, candidate, textToSend);
                  break;
                } catch (suffixErr) {
                  if (isNameExists(suffixErr)) {
                    taken.add(candidate);
                    nextIndex += 1;
                    continue;
                  }
                  throw suffixErr;
                }
              }
              if (createdRes === null) {
                createdRes = await apiCreateFile(
                  op.parentId,
                  `Untitled ${Date.now()}.md`,
                  textToSend,
                );
              }
              realNode = createdRes.node;
              revision = createdRes.revision;
            } else if (isNameExists(err) && op.openExistingOnConflict) {
              const untouched = textToSend === "" || textToSend === op.initialContent;
              if (!untouched) {
                throw err;
              }
              const children = await fetchChildren(op.parentId);
              const existing = children.find(
                (n) => n.kind === "markdown" && n.name.toLowerCase() === op.name.toLowerCase(),
              );
              if (existing === undefined) {
                throw err;
              }
              realNode = existing;
              adoptedExisting = true;
            } else {
              throw err;
            }
          }

          if (!this.isEpochCurrent(epoch) || this.discardedOpIds.has(op.opId)) {
            return "ok";
          }
          this.onNetworkSuccess?.();
          await this.commitFileRemap(op, realNode, revision, textToSend, sentSeq, adoptedExisting);
          return "ok";
        }

        case "create_folder": {
          let realNode: DriveNode | undefined;
          let fetchedParentChildren: DriveNode[] | undefined;
          let adoptedExisting = false;
          const parentState = this.queryClient.getQueryState<DriveNode[]>(childrenKey(op.parentId));
          const parentListingUnknown =
            parentState === undefined ||
            parentState.data === undefined ||
            parentState.dataUpdatedAt <= CACHE_STALE_TIMESTAMP;
          if (op.adoptExistingOnConflict && parentListingUnknown) {
            // When the parent's remote listing was not loaded before queueing, check it
            // case-insensitively first because the BFF conflict check is case-sensitive.
            fetchedParentChildren = await fetchChildren(op.parentId);
            realNode = this.matchKeptFolder(fetchedParentChildren, op.name);
            adoptedExisting = realNode !== undefined;
          }
          if (realNode === undefined) {
            try {
              realNode = await apiCreateFolder(op.parentId, op.name);
            } catch (err) {
              if (isNameExists(err) && op.adoptExistingOnConflict) {
                fetchedParentChildren = await fetchChildren(op.parentId);
                const existing = this.matchKeptFolder(fetchedParentChildren, op.name);
                if (existing === undefined) {
                  throw err;
                }
                realNode = existing;
                adoptedExisting = true;
              } else {
                throw err;
              }
            }
          }

          if (!this.isEpochCurrent(epoch) || this.discardedOpIds.has(op.opId)) {
            return "ok";
          }
          this.onNetworkSuccess?.();
          const realStateBeforeRemap = this.queryClient.getQueryState<DriveNode[]>(
            childrenKey(realNode.id),
          );
          const hadFreshRealListing =
            realStateBeforeRemap !== undefined &&
            realStateBeforeRemap.data !== undefined &&
            !realStateBeforeRemap.isInvalidated &&
            realStateBeforeRemap.dataUpdatedAt > CACHE_STALE_TIMESTAMP;
          await this.commitFolderRemap(op, realNode);
          if (adoptedExisting && !hadFreshRealListing && this.isEpochCurrent(epoch)) {
            // Remapping transferred only locally queued children onto the adopted remote folder;
            // keep its listing stale so queued child ops and lookups fetch its real Drive children.
            const remappedChildren = this.queryClient.getQueryData<DriveNode[]>(
              childrenKey(realNode.id),
            );
            if (remappedChildren !== undefined) {
              this.queryClient.setQueryData(childrenKey(realNode.id), remappedChildren, {
                updatedAt: CACHE_STALE_TIMESTAMP,
              });
            }
          }
          if (fetchedParentChildren !== undefined && this.isEpochCurrent(epoch)) {
            const merged = fetchedParentChildren.some((n) => n.id === realNode.id)
              ? fetchedParentChildren
              : [...fetchedParentChildren, realNode];
            const overlaid = this.overlayListing(op.parentId, merged);
            this.queryClient.setQueryData(childrenKey(op.parentId), overlaid);
            void writeCachedFolder(op.parentId, overlaid);
          }
          return "ok";
        }

        case "rename_file": {
          const res = await this.syncQueue.renameFile(op.targetId, op.name);
          if (!this.isEpochCurrent(epoch) || this.discardedOpIds.has(op.opId)) {
            return "ok";
          }
          this.onNetworkSuccess?.();
          if (res.node.id !== op.targetId) {
            const remap = await this.commitItemIdRemap(op.targetId, res.node, op.opId);
            const hasNewerRename = remap.rewrittenOps.some(
              (o) => o.kind === "rename_file" && o.targetId === res.node.id,
            );
            if (!hasNewerRename) {
              renameChild(this.queryClient, res.node.id, res.node);
              renameInVaultIndex(
                this.queryClient,
                res.node.id,
                res.node.name,
                res.node.modifiedTime,
              );
              await renameCachedChild(res.node.id, res.node);
              await updateCachedVaultIndex((index) =>
                renamedInIndex(index, res.node.id, res.node.name, res.node.modifiedTime),
              );
            }
          } else {
            await this.completeSimpleOp(op.opId, async (remaining) => {
              const hasNewerRename = remaining.some(
                (o) => o.kind === "rename_file" && o.targetId === op.targetId,
              );
              if (!hasNewerRename) {
                renameChild(this.queryClient, op.targetId, res.node);
                renameInVaultIndex(
                  this.queryClient,
                  op.targetId,
                  res.node.name,
                  res.node.modifiedTime,
                );
                await renameCachedChild(op.targetId, res.node);
                await updateCachedVaultIndex((index) =>
                  renamedInIndex(index, op.targetId, res.node.name, res.node.modifiedTime),
                );
              }
            });
          }
          return "ok";
        }

        case "rename_folder": {
          const runRename = async (): Promise<"ok"> => {
            const activeOp = await this.rereadS3Op(op, epoch);
            if (activeOp === undefined) {
              return "ok";
            }
            const idempotencyKey =
              activeOp.idempotencyKey ?? (this.backend === "s3" ? activeOp.opId : undefined);
            const plan = await this.markPlanSent(activeOp, { name: activeOp.name });
            const node = await this.settlePlan(
              activeOp.opId,
              plan,
              apiRenameFolder(activeOp.targetId, activeOp.name, {
                cursor: activeOp.cursor,
                idempotencyKey,
                onCursor: async (c) => {
                  plan.cursorSeen = true;
                  if (!this.isEpochCurrent(epoch)) return;
                  const updatedOps = await this.runSerialized(() =>
                    updatePendingOpCursor(activeOp.opId, c),
                  );
                  if (this.isEpochCurrent(epoch)) {
                    this.syncOpsFromDb(updatedOps);
                  }
                },
              }),
            );
            if (!this.isEpochCurrent(epoch) || this.discardedOpIds.has(activeOp.opId)) {
              return "ok";
            }
            this.onNetworkSuccess?.();
            if (node.id !== activeOp.targetId) {
              const remap = await this.commitFolderIdRemap(activeOp.targetId, node, activeOp.opId);
              const hasNewerRename =
                remap?.rewrittenOps.some(
                  (o) => o.kind === "rename_folder" && o.targetId === node.id,
                ) ?? false;
              if (!hasNewerRename) {
                renameChild(this.queryClient, node.id, node);
                renameInVaultIndex(this.queryClient, node.id, node.name, node.modifiedTime);
                await renameCachedChild(node.id, node);
                await updateCachedVaultIndex((index) =>
                  renamedInIndex(index, node.id, node.name, node.modifiedTime),
                );
              }
            } else {
              await this.completeSimpleOp(activeOp.opId, async (remaining) => {
                const hasNewerRename = remaining.some(
                  (o) => o.kind === "rename_folder" && o.targetId === activeOp.targetId,
                );
                if (!hasNewerRename) {
                  renameChild(this.queryClient, activeOp.targetId, node);
                  renameInVaultIndex(
                    this.queryClient,
                    activeOp.targetId,
                    node.name,
                    node.modifiedTime,
                  );
                  await renameCachedChild(activeOp.targetId, node);
                  await updateCachedVaultIndex((index) =>
                    renamedInIndex(index, activeOp.targetId, node.name, node.modifiedTime),
                  );
                }
              });
            }
            return "ok";
          };
          return this.backend === "s3" ? await withOpLock(op.opId, runRename) : await runRename();
        }

        case "move_file": {
          const res = await this.syncQueue.moveFile(op.targetId, op.parentId);
          if (!this.isEpochCurrent(epoch) || this.discardedOpIds.has(op.opId)) {
            return "ok";
          }
          this.onNetworkSuccess?.();
          if (res.node.id !== op.targetId) {
            const remap = await this.commitItemIdRemap(op.targetId, res.node, op.opId);
            const hasNewerMove = remap.rewrittenOps.some(
              (o) => o.kind === "move_file" && o.targetId === res.node.id,
            );
            if (!hasNewerMove) {
              moveChild(this.queryClient, res.node, op.parentId);
              moveInVaultIndex(this.queryClient, res.node.id, op.parentId);
              await moveCachedChild(res.node, op.parentId);
              await updateCachedVaultIndex((index) =>
                movedInIndex(index, res.node.id, op.parentId),
              );
            }
          } else {
            await this.completeSimpleOp(op.opId, async (remaining) => {
              const hasNewerMove = remaining.some(
                (o) => o.kind === "move_file" && o.targetId === op.targetId,
              );
              if (!hasNewerMove) {
                moveChild(this.queryClient, res.node, op.parentId);
                moveInVaultIndex(this.queryClient, res.node.id, op.parentId);
                await moveCachedChild(res.node, op.parentId);
                await updateCachedVaultIndex((index) =>
                  movedInIndex(index, res.node.id, op.parentId),
                );
              }
            });
          }
          return "ok";
        }

        case "move_folder": {
          const runMove = async (): Promise<"ok"> => {
            const activeOp = await this.rereadS3Op(op, epoch);
            if (activeOp === undefined) {
              return "ok";
            }
            const idempotencyKey =
              activeOp.idempotencyKey ?? (this.backend === "s3" ? activeOp.opId : undefined);
            const plan = await this.markPlanSent(activeOp, { parentId: activeOp.parentId });
            const node = await this.settlePlan(
              activeOp.opId,
              plan,
              apiMoveFolder(activeOp.targetId, activeOp.parentId, {
                cursor: activeOp.cursor,
                idempotencyKey,
                onCursor: async (c) => {
                  plan.cursorSeen = true;
                  if (!this.isEpochCurrent(epoch)) return;
                  const updatedOps = await this.runSerialized(() =>
                    updatePendingOpCursor(activeOp.opId, c),
                  );
                  if (this.isEpochCurrent(epoch)) {
                    this.syncOpsFromDb(updatedOps);
                  }
                },
              }),
            );
            if (!this.isEpochCurrent(epoch) || this.discardedOpIds.has(activeOp.opId)) {
              return "ok";
            }
            this.onNetworkSuccess?.();
            if (node.id !== activeOp.targetId) {
              const remap = await this.commitFolderIdRemap(activeOp.targetId, node, activeOp.opId);
              const hasNewerMove =
                remap?.rewrittenOps.some(
                  (o) => o.kind === "move_folder" && o.targetId === node.id,
                ) ?? false;
              if (!hasNewerMove) {
                moveChild(this.queryClient, node, activeOp.parentId);
                moveInVaultIndex(this.queryClient, node.id, activeOp.parentId);
                await moveCachedChild(node, activeOp.parentId);
                await updateCachedVaultIndex((index) =>
                  movedInIndex(index, node.id, activeOp.parentId),
                );
              }
            } else {
              await this.completeSimpleOp(activeOp.opId, async (remaining) => {
                const hasNewerMove = remaining.some(
                  (o) => o.kind === "move_folder" && o.targetId === activeOp.targetId,
                );
                if (!hasNewerMove) {
                  moveChild(this.queryClient, node, activeOp.parentId);
                  moveInVaultIndex(this.queryClient, node.id, activeOp.parentId);
                  await moveCachedChild(node, activeOp.parentId);
                  await updateCachedVaultIndex((index) =>
                    movedInIndex(index, node.id, activeOp.parentId),
                  );
                }
              });
            }
            return "ok";
          };
          return this.backend === "s3" ? await withOpLock(op.opId, runMove) : await runMove();
        }

        case "delete_file": {
          try {
            await apiDeleteFile(op.targetId);
          } catch (err) {
            // Deferred delete 404 is idempotent success: already deleted on Drive.
            if (!isNotFound(err)) {
              throw err;
            }
          }
          if (!this.isEpochCurrent(epoch) || this.discardedOpIds.has(op.opId)) {
            return "ok";
          }
          this.onNetworkSuccess?.();
          await this.completeSimpleOp(op.opId, async () => {
            await updateCachedVaultIndex((index) => removedFromIndex(index, op.targetId));
          });
          return "ok";
        }

        case "delete_folder": {
          const runDelete = async (): Promise<"ok"> => {
            const activeOp = await this.rereadS3Op(op, epoch);
            if (activeOp === undefined) {
              return "ok";
            }
            try {
              if (activeOp.onlyIfEmpty === true && activeOp.cursor === undefined) {
                await assertFolderEmpty(activeOp.targetId);
              }
              const idempotencyKey =
                activeOp.idempotencyKey ?? (this.backend === "s3" ? activeOp.opId : undefined);
              await apiDeleteFolder(activeOp.targetId, {
                cursor: activeOp.cursor,
                idempotencyKey,
                onCursor: async (c) => {
                  if (!this.isEpochCurrent(epoch)) return;
                  const updatedOps = await this.runSerialized(() =>
                    updatePendingOpCursor(activeOp.opId, c),
                  );
                  if (this.isEpochCurrent(epoch)) {
                    this.syncOpsFromDb(updatedOps);
                  }
                },
              });
            } catch (err) {
              if (isFolderNotEmpty(err)) {
                if (!this.isEpochCurrent(epoch) || this.discardedOpIds.has(activeOp.opId)) {
                  return "ok";
                }
                // Nothing was trashed: bring the folder back as Drive still has it.
                this.onNetworkSuccess?.();
                await this.discardOp(activeOp.opId, "folder_not_empty");
                void this.queryClient.invalidateQueries({
                  queryKey: childrenKey(activeOp.targetId),
                  exact: true,
                });
                return "ok";
              }
              if (!isNotFound(err)) {
                throw err;
              }
            }
            if (!this.isEpochCurrent(epoch) || this.discardedOpIds.has(activeOp.opId)) {
              return "ok";
            }
            this.onNetworkSuccess?.();
            const folderIds = activeOp.previousSubtree?.folders.map((folder) => folder.folderId);
            const fileIds = activeOp.previousSubtree?.files.map((file) => file.fileId);
            await this.completeSimpleOp(activeOp.opId, async () => {
              removeChild(this.queryClient, activeOp.targetId);
              removeFromVaultIndex(this.queryClient, activeOp.targetId, { folderIds, fileIds });
              await removeCachedChild(activeOp.targetId);
              await updateCachedVaultIndex((index) =>
                removedFromIndex(index, activeOp.targetId, { folderIds, fileIds }),
              );
            });
            return "ok";
          };
          return this.backend === "s3" ? await withOpLock(op.opId, runDelete) : await runDelete();
        }

        default: {
          const _exhaustive: never = op;
          return _exhaustive;
        }
      }
    } catch (err) {
      if (!this.isEpochCurrent(epoch) || this.discardedOpIds.has(op.opId)) {
        return "ok";
      }
      if (err instanceof TypeError) {
        this.onNetworkError?.();
      }
      this.recordFailure(op.opId, err);
      if (!isOnline() && err instanceof TypeError) {
        return "offline";
      }
      return "blocked";
    } finally {
      if (this.inFlightOpId === op.opId) {
        this.inFlightOpId = null;
      }
    }
  }

  private async persistOnlineCursor(
    epoch: number,
    existingOpId: string | null,
    opId: string,
    cursor: string,
    buildOp: (opId: string, cursor: string) => PendingOp,
  ): Promise<string | null> {
    if (!this.isEpochCurrent(epoch)) {
      return existingOpId;
    }
    // Intentionally ignore the PendingOp[] returned by putPendingOp/updatePendingOpCursor:
    // online checkpoints exist only in IndexedDB for reload recovery and must not enter
    // `this.ops` (which drives SyncInspector and optimistic overlays) while the foreground
    // request is still running. `activeOnlineOpIds` keeps background `drainOnce` from
    // re-executing them.
    if (existingOpId === null) {
      this.activeOnlineOpIds.add(opId);
      await this.runSerialized(() => putPendingOp(buildOp(opId, cursor)));
      return opId;
    }
    await this.runSerialized(() => updatePendingOpCursor(existingOpId, cursor));
    return existingOpId;
  }

  /**
   * Before a cursorless S3 drain plan goes out, persists it on the op so that discarding or
   * retargeting the op later releases the destination it claims.
   */
  private async markPlanSent(
    op: Extract<PendingOp, { kind: "rename_folder" | "move_folder" }>,
    body: SentPlan["body"],
  ): Promise<{ sent: SentPlan | undefined; cursorSeen: boolean }> {
    if (this.backend !== "s3" || op.cursor !== undefined) {
      return { sent: undefined, cursorSeen: false };
    }
    const sent: SentPlan = { targetId: op.targetId, body };
    await this.runSerialized(() => markPendingOpPlanSent(op.opId, sent));
    return { sent, cursorSeen: false };
  }

  /**
   * Awaits a drain plan request. When it obtained a cursor, the server started the op, so a
   * release recorded by a discard during the request must never be sent.
   */
  private async settlePlan<T>(
    opId: string,
    plan: { sent: SentPlan | undefined; cursorSeen: boolean },
    pending: Promise<T>,
  ): Promise<T> {
    try {
      return await pending;
    } finally {
      if (plan.sent !== undefined && plan.cursorSeen) {
        await removeClaimRelease({ opId, targetId: plan.sent.targetId, body: plan.sent.body });
      }
    }
  }

  /**
   * Sends every persisted claim release (S3 only), one pass at a time per tab. A release whose op
   * is still running here is kept for a later pass; one whose op again heads for the same
   * destination is dropped, since that op reuses the claim.
   */
  private releaseClaims(epoch: number): Promise<void> {
    if (this.backend !== "s3") {
      return Promise.resolve();
    }
    const run = this.releaseChain.then(() => this.runClaimReleases(epoch));
    this.releaseChain = run.catch(() => undefined);
    return this.releaseChain;
  }

  private async runClaimReleases(epoch: number): Promise<void> {
    const releases = await readClaimReleases();
    for (const release of releases) {
      if (!this.isEpochCurrent(epoch) || !isOnline()) {
        return;
      }
      if (release.opId === this.inFlightOpId || this.activeOnlineOpIds.has(release.opId)) {
        continue;
      }
      const stop = await withOpLock(release.opId, async () => {
        // Another tab may have dropped it while this tab waited for the lock (its plan took a
        // cursor, so the claim is in use): never release it then.
        if (!(await hasClaimRelease(release))) {
          return false;
        }
        const op = await readPendingOp(release.opId);
        if (op !== undefined && opHeadsFor(op, release)) {
          await removeClaimRelease(release);
          return false;
        }
        try {
          await apiReleaseFolderClaim(release.targetId, release.body, release.idempotencyKey);
          this.onNetworkSuccess?.();
          await removeClaimRelease(release);
          return false;
        } catch (err) {
          if (isUnauthenticated(err)) {
            void this.queryClient.invalidateQueries({ queryKey: ["session"] });
            return true;
          }
          if (isTransientError(err)) {
            if (err instanceof TypeError) {
              this.onNetworkError?.();
            }
            return false;
          }
          await removeClaimRelease(release);
          return false;
        }
      });
      if (stop) {
        return;
      }
    }
  }

  /**
   * On S3, re-reads `op` under its op lock: another tab may have advanced, retargeted or
   * dropped it. Answers the fresh op, or undefined when it must not run here (stale epoch,
   * discarded, gone, or changed kind). Off S3, answers `op` unchanged.
   */
  private async rereadS3Op<K extends PendingOp["kind"]>(
    op: Extract<PendingOp, { kind: K }>,
    epoch: number,
  ): Promise<Extract<PendingOp, { kind: K }> | undefined> {
    if (this.backend !== "s3") {
      return op;
    }
    const fresh = await readPendingOp(op.opId);
    if (
      !this.isEpochCurrent(epoch) ||
      this.discardedOpIds.has(op.opId) ||
      fresh === undefined ||
      fresh.kind !== op.kind
    ) {
      if (fresh === undefined) {
        await this.clearDisappearedOp(op.opId, epoch);
      }
      return undefined;
    }
    return fresh as Extract<PendingOp, { kind: K }>;
  }

  private async clearDisappearedOp(opId: string, epoch: number): Promise<void> {
    const remaining = await readAllPendingOps();
    if (!this.isEpochCurrent(epoch)) {
      return;
    }
    this.retryAttempts.delete(opId);
    this.cancelRetry(opId);
    this.states.delete(opId);
    this.syncOpsFromDb(remaining);
    this.emit();
  }

  private async clearOnlineCheckpoint(epoch: number, opId: string | null): Promise<void> {
    if (opId === null) {
      return;
    }
    this.activeOnlineOpIds.delete(opId);
    if (!this.isEpochCurrent(epoch)) {
      return;
    }
    const remaining = await this.runSerialized(async () => {
      await deletePendingOp(opId);
      return await readAllPendingOps();
    });
    if (this.isEpochCurrent(epoch)) {
      this.syncOpsFromDb(remaining);
    }
  }

  private async completeSimpleOp(
    opId: string,
    afterDelete?: (remaining: PendingOp[]) => Promise<void> | void,
  ): Promise<void> {
    const remaining = await this.runSerialized(async () => {
      await deletePendingOp(opId);
      const nextOps = await readAllPendingOps();
      if (afterDelete !== undefined) {
        await afterDelete(nextOps);
      }
      return nextOps;
    });
    this.retryAttempts.delete(opId);
    this.cancelRetry(opId);
    this.syncOpsFromDb(remaining);
    this.emit();
  }

  private async commitFileRemap(
    op: Extract<PendingOp, { kind: "create_file" }>,
    realNode: DriveNode,
    revision: string,
    sentText: string,
    sentSeq: number | undefined,
    adoptedExisting: boolean,
  ): Promise<void> {
    const remap = await this.runSerialized(() =>
      remapLocalIdInDb({
        completedOpId: op.opId,
        localId: op.targetId,
        realNode,
        revision,
        sentText,
        sentSeq,
        adoptedExisting,
      }),
    );

    this.retryAttempts.delete(op.opId);
    this.cancelRetry(op.opId);
    this.syncOpsFromDb(remap.rewrittenOps);

    // Synchronous React Query + storage remap.
    remapNodeId(this.queryClient, op.targetId, remap.displayNode, {
      preserveName: remap.hasFollowUpRename,
    });
    upsertVaultIndexNode(this.queryClient, op.parentId, remap.displayNode);

    if (adoptedExisting) {
      this.queryClient.removeQueries({ queryKey: ["files", op.targetId, "content"], exact: true });
      void this.queryClient.invalidateQueries({
        queryKey: ["files", realNode.id, "content"],
        exact: true,
      });
    } else {
      this.queryClient.setQueryData(["files", realNode.id, "content"], {
        text: remap.hasChainedOutbox ? (remap.chainedText ?? sentText) : sentText,
        revision,
      });
      this.queryClient.removeQueries({ queryKey: ["files", op.targetId, "content"], exact: true });
    }

    this.syncQueue.remapFileId(
      op.targetId,
      realNode.id,
      adoptedExisting ? "" : revision,
      sentText,
      remap.hasChainedOutbox,
    );
    this.emitIdRemapped({
      localId: op.targetId,
      realId: realNode.id,
      node: remap.displayNode,
      kind: "file",
    });
    remapLockedNote(op.targetId, realNode.id);
    remapOpenFileId(op.targetId, realNode.id);
    remapRecentFile(op.targetId, realNode.id);

    this.emit();
  }

  private async commitItemIdRemap(oldId: string, node: DriveNode, completedOpId?: string) {
    const remap = await this.runSerialized(() => remapItemIdInDb(oldId, node, { completedOpId }));

    if (completedOpId !== undefined) {
      this.retryAttempts.delete(completedOpId);
      this.cancelRetry(completedOpId);
    }
    this.syncOpsFromDb(remap.rewrittenOps);

    remapNodeId(this.queryClient, oldId, remap.displayNode, {
      preserveName: remap.hasFollowUpRename,
    });
    const prevContent = this.queryClient.getQueryData(["files", oldId, "content"]);
    if (prevContent !== undefined) {
      this.queryClient.setQueryData(["files", node.id, "content"], prevContent);
      this.queryClient.removeQueries({ queryKey: ["files", oldId, "content"], exact: true });
    }
    await updateCachedVaultIndex((index) =>
      remappedInIndex(index, oldId, remap.displayNode, { preserveName: remap.hasFollowUpRename }),
    );

    this.syncQueue.transferFileId(oldId, node.id);
    // Notify listeners (such as App's stable sessionKey map) before `remapOpenFileId` dispatches
    // the synchronous open-document event, so `<DocumentSession>` keeps its key and editor state.
    this.emitIdRemapped({
      localId: oldId,
      realId: node.id,
      node: remap.displayNode,
      kind: "file",
    });
    remapLockedNote(oldId, node.id);
    remapOpenFileId(oldId, node.id);
    remapRecentFile(oldId, node.id);

    this.emit();
    return remap;
  }

  private async commitFolderIdRemap(
    oldFolderId: string,
    updatedFolder: DriveNode,
    completedOpId?: string,
  ) {
    const remap = await remapFolderSubtreeIds({
      queryClient: this.queryClient,
      syncQueue: this.syncQueue,
      oldFolderId,
      updatedFolder,
      completedOpId,
      runSerialized: (fn) => this.runSerialized(fn),
      onIdRemapped: (ev) => this.emitIdRemapped(ev),
      onOpsRewritten: (ops) => this.syncOpsFromDb(ops),
    });
    if (completedOpId !== undefined) {
      this.retryAttempts.delete(completedOpId);
      this.cancelRetry(completedOpId);
    }
    this.emit();
    return remap;
  }

  private async commitFolderRemap(
    op: Extract<PendingOp, { kind: "create_folder" }>,
    realNode: DriveNode,
  ): Promise<void> {
    const remap = await this.runSerialized(() =>
      remapLocalIdInDb({
        completedOpId: op.opId,
        localId: op.targetId,
        realNode,
      }),
    );

    this.retryAttempts.delete(op.opId);
    this.cancelRetry(op.opId);
    this.syncOpsFromDb(remap.rewrittenOps);

    remapNodeId(this.queryClient, op.targetId, remap.displayNode, {
      preserveName: remap.hasFollowUpRename,
    });
    upsertVaultIndexNode(this.queryClient, op.parentId, remap.displayNode);
    remapExpandedFolder(op.targetId, realNode.id);

    this.emit();
    this.emitIdRemapped({
      localId: op.targetId,
      realId: realNode.id,
      node: remap.displayNode,
      kind: "folder",
    });
  }

  /** Manually retries a single op (clearing its permanent/backoff error and draining). */
  retryOp(opId: string): Promise<void> {
    if (this.disposed || !isOnline()) {
      return Promise.resolve();
    }
    this.cancelRetry(opId);
    this.retryAttempts.delete(opId);
    if (this.ops.some((o) => o.opId === opId)) {
      this.setOpState(opId, this.waitingStatus(opId));
    }
    return this.flushAll();
  }

  /**
   * Queued folder deletes, latest first, that wait for an op which discarding `opId` cancels:
   * that op itself, or a move into the folder it creates.
   */
  private deletesWaitingForDiscarded(opId: string): PendingOp[] {
    const cancelled = new Set([opId]);
    const removedFolders = new Set<string>();
    for (const op of this.ops) {
      const insideRemoved = "parentId" in op && removedFolders.has(op.parentId);
      if (insideRemoved) {
        cancelled.add(op.opId);
      }
      if (
        (op.kind === "create_folder" && (insideRemoved || op.opId === opId)) ||
        (op.kind === "move_folder" && insideRemoved)
      ) {
        removedFolders.add(op.targetId);
      }
    }
    return this.ops
      .filter(
        (op) => op.opId !== opId && opsHoldingBack(op, this.ops).some((id) => cancelled.has(id)),
      )
      .toReversed();
  }

  /**
   * Discards a queued structural op and cleanly rolls back its optimistic local changes in
   * Dexie and React Query (removing unsynced local creates, reverting renames/moves, or restoring
   * locally deleted files/subtrees). Folder deletes waiting for it are discarded too: they would
   * trash the item it puts back.
   */
  async discardOp(opId: string, reason?: "folder_not_empty"): Promise<void> {
    const epoch = this.globalEpoch;
    this.discardedOpIds.add(opId);
    this.cancelRetry(opId);
    this.retryAttempts.delete(opId);
    for (const waiting of this.deletesWaitingForDiscarded(opId)) {
      await this.discardOp(waiting.opId);
    }

    const outcome = await this.runSerialized(async () => {
      const res = await discardPendingOpInDb(opId);
      const discarded = res.discarded;
      if (discarded === null) {
        return res;
      }

      if (discarded.kind === "rename_file" || discarded.kind === "rename_folder") {
        if (!isSuperseded(discarded, res.remainingOps)) {
          const current = findNode(this.queryClient, discarded.targetId);
          const reverted: DriveNode = {
            id: discarded.targetId,
            name: discarded.previousName,
            kind: current?.kind ?? (discarded.kind === "rename_folder" ? "folder" : "markdown"),
            modifiedTime: current?.modifiedTime ?? nowIso(),
          };
          await renameCachedChild(discarded.targetId, reverted);
        }
      } else if (discarded.kind === "move_file" || discarded.kind === "move_folder") {
        if (
          discarded.previousParentId !== undefined &&
          !isSuperseded(discarded, res.remainingOps)
        ) {
          const current = findNode(this.queryClient, discarded.targetId);
          const reverted: DriveNode = current ?? {
            id: discarded.targetId,
            name: discarded.targetName,
            kind: discarded.kind === "move_folder" ? "folder" : "markdown",
            modifiedTime: nowIso(),
          };
          await moveCachedChild(reverted, discarded.previousParentId);
        }
      } else if (discarded.kind === "delete_file") {
        await restoreDeletedFileInDb(discarded);
      } else if (discarded.kind === "delete_folder") {
        await restoreDeletedSubtreeInDb(discarded);
      }

      return res;
    });

    if (!this.isEpochCurrent(epoch) || outcome.discarded === null) {
      return;
    }
    if (outcome.claimReleases.length > 0 && isOnline()) {
      void this.releaseClaims(epoch);
    }

    const discarded = outcome.discarded;
    if (discarded.kind === "create_file") {
      for (const fid of outcome.removedLocalFileIds) {
        void this.syncQueue.cancelDeletedFile(fid);
        removeChild(this.queryClient, fid);
        removeFromVaultIndex(this.queryClient, fid);
        this.queryClient.removeQueries({ queryKey: ["files", fid, "content"], exact: true });
        removeRecentFile(fid);
        setNoteLocked(fid, false);
      }
    } else if (discarded.kind === "create_folder") {
      for (const moved of outcome.restoredMoves) {
        const node: DriveNode = moved.node ??
          findNode(this.queryClient, moved.id) ?? {
            id: moved.id,
            name: moved.id,
            kind: moved.kind === "folder" ? "folder" : "markdown",
            modifiedTime: nowIso(),
          };
        moveChild(this.queryClient, node, moved.toParentId);
        moveInVaultIndex(this.queryClient, node.id, moved.toParentId);
      }
      removeChild(this.queryClient, discarded.targetId);
      removeFromVaultIndex(this.queryClient, discarded.targetId, {
        folderIds: outcome.removedLocalFolderIds,
        fileIds: outcome.removedLocalFileIds,
      });
      for (const fid of outcome.removedLocalFolderIds) {
        this.queryClient.removeQueries({ queryKey: childrenKey(fid), exact: true });
      }
      for (const fileId of outcome.removedLocalFileIds) {
        void this.syncQueue.cancelDeletedFile(fileId);
        this.queryClient.removeQueries({ queryKey: ["files", fileId, "content"], exact: true });
        removeRecentFile(fileId);
        setNoteLocked(fileId, false);
      }
    } else if (discarded.kind === "rename_file" || discarded.kind === "rename_folder") {
      if (!isSuperseded(discarded, outcome.remainingOps)) {
        const current = findNode(this.queryClient, discarded.targetId);
        const reverted: DriveNode = {
          id: discarded.targetId,
          name: discarded.previousName,
          kind: current?.kind ?? (discarded.kind === "rename_folder" ? "folder" : "markdown"),
          modifiedTime: current?.modifiedTime ?? nowIso(),
        };
        renameChild(this.queryClient, discarded.targetId, reverted);
        renameInVaultIndex(this.queryClient, discarded.targetId, reverted.name);
      }
    } else if (discarded.kind === "move_file" || discarded.kind === "move_folder") {
      if (isSuperseded(discarded, outcome.remainingOps)) {
        // The item stays where its later move puts it.
      } else if (discarded.previousParentId !== undefined) {
        const current = findNode(this.queryClient, discarded.targetId);
        const reverted: DriveNode = current ?? {
          id: discarded.targetId,
          name: discarded.targetName,
          kind: discarded.kind === "move_folder" ? "folder" : "markdown",
          modifiedTime: nowIso(),
        };
        moveChild(this.queryClient, reverted, discarded.previousParentId);
        moveInVaultIndex(this.queryClient, reverted.id, discarded.previousParentId);
      } else if (isOnline()) {
        void this.queryClient.invalidateQueries({ queryKey: ["folders"] });
      }
    } else if (discarded.kind === "delete_file") {
      if (discarded.previousParentId !== undefined && discarded.previousNode !== undefined) {
        addChild(this.queryClient, discarded.previousParentId, discarded.previousNode);
        upsertVaultIndexNode(this.queryClient, discarded.previousParentId, discarded.previousNode);
      }
      this.restoreFile(discarded.targetId, discarded.previousFile);
    } else if (discarded.kind === "delete_folder") {
      if (discarded.previousParentId !== undefined && discarded.previousNode !== undefined) {
        addChild(this.queryClient, discarded.previousParentId, discarded.previousNode);
        upsertVaultIndexNode(this.queryClient, discarded.previousParentId, discarded.previousNode);
      }
      if (discarded.previousSubtree !== undefined) {
        for (const folder of discarded.previousSubtree.folders) {
          this.queryClient.setQueryData<DriveNode[]>(childrenKey(folder.folderId), folder.nodes);
          for (const child of folder.nodes) {
            upsertVaultIndexNode(this.queryClient, folder.folderId, child);
          }
        }
        for (const file of discarded.previousSubtree.files) {
          this.restoreFile(file.fileId, file);
        }
      }
    }

    for (const cid of outcome.cancelledOpIds) {
      this.cancelRetry(cid);
      this.retryAttempts.delete(cid);
    }
    this.syncOpsFromDb(outcome.remainingOps);
    this.emit();
    this.onOpDiscarded?.(discarded, reason);

    if (isOnline() && this.ops.length > 0) {
      void this.flushAll();
    }
  }

  /** Shows a note again after its deletion was discarded, and uploads the edit it still had. */
  private restoreFile(fileId: string, snapshot: DeletedFileSnapshot | undefined): void {
    if (snapshot !== undefined) {
      this.queryClient.setQueryData(["files", fileId, "content"], {
        text: snapshot.text,
        revision: snapshot.revision,
      });
    }
    this.syncQueue.unmarkDeletedFile(fileId);
    if (snapshot?.pending !== undefined) {
      this.syncQueue.resumeSave(fileId);
    }
  }

  /**
   * Inserts `node` into `folderId`'s cached listing, or seeds a stale single-item listing when
   * `folderId` was never expanded/cached before going offline so optimistic moves/creates stay
   * visible in the tree and reconcile with Drive once online.
   */
  private addChildOrSeed(folderId: string, node: DriveNode): void {
    const existing = this.queryClient.getQueryData<DriveNode[]>(childrenKey(folderId));
    if (existing === undefined) {
      this.queryClient.setQueryData<DriveNode[]>(childrenKey(folderId), [node], {
        updatedAt: CACHE_STALE_TIMESTAMP,
      });
      return;
    }
    addChild(this.queryClient, folderId, node);
  }

  /**
   * Projects queued structural ops onto the hydrated TanStack Query folder caches (including
   * destination folders whose full remote listings were never cached before going offline)
   * using a stale timestamp so the next online fetch reconciles with Drive.
   */
  applyPendingOverlaysToCache = (): void => {
    if (this.ops.length === 0) {
      return;
    }
    const targetFolders = new Set<string>();
    const otherFolders = new Set<string>();
    for (const op of this.ops) {
      if (
        op.kind === "create_file" ||
        op.kind === "create_folder" ||
        op.kind === "move_file" ||
        op.kind === "move_folder"
      ) {
        targetFolders.add(op.parentId);
      }
      if (
        (op.kind === "move_file" ||
          op.kind === "move_folder" ||
          op.kind === "delete_file" ||
          op.kind === "delete_folder") &&
        op.previousParentId !== undefined &&
        !targetFolders.has(op.previousParentId)
      ) {
        otherFolders.add(op.previousParentId);
      }
    }
    for (const [key] of this.queryClient.getQueriesData<DriveNode[]>({ queryKey: ["folders"] })) {
      if (typeof key[1] === "string" && !targetFolders.has(key[1])) {
        otherFolders.add(key[1]);
      }
    }
    for (const folderId of [...targetFolders, ...otherFolders]) {
      const existing = this.queryClient.getQueryData<DriveNode[]>(childrenKey(folderId));
      const overlaid = this.overlayListing(folderId, existing ?? []);
      if (existing !== undefined || overlaid.length > 0) {
        this.queryClient.setQueryData<DriveNode[]>(childrenKey(folderId), overlaid, {
          updatedAt: CACHE_STALE_TIMESTAMP,
        });
      }
    }
    const cachedIndex = this.queryClient.getQueryData<VaultIndex>(VAULT_INDEX_KEY);
    if (cachedIndex !== undefined) {
      this.queryClient.setQueryData<VaultIndex>(
        VAULT_INDEX_KEY,
        this.overlayVaultIndex(cachedIndex),
        { updatedAt: CACHE_STALE_TIMESTAMP },
      );
    }
  };

  /** Whether `id` (a file or folder) is deleted by a pending `delete_file` or `delete_folder` op. */
  isPendingDeleted = (id: string): boolean => {
    for (const op of this.ops) {
      if ((op.kind === "delete_file" || op.kind === "delete_folder") && op.targetId === id) {
        return true;
      }
      if (op.kind === "delete_folder" && op.previousSubtree !== undefined) {
        if (
          op.previousSubtree.folders.some((f) => f.folderId === id) ||
          op.previousSubtree.files.some((f) => f.fileId === id)
        ) {
          return true;
        }
      }
    }
    return false;
  };

  /**
   * Replays queued structural ops in strict FIFO order on top of a remote folder listing so
   * stale Drive revalidations never clobber optimistic local creates, renames, moves, or deletes.
   */
  overlayListing = (folderId: string, nodes: DriveNode[]): DriveNode[] => {
    if (this.ops.length === 0) {
      return nodes;
    }
    if (this.isPendingDeleted(folderId)) {
      return [];
    }
    let result = [...nodes];
    for (const op of this.ops) {
      switch (op.kind) {
        case "create_file":
        case "create_folder": {
          const kind = op.kind === "create_folder" ? "folder" : "markdown";
          if (op.parentId === folderId) {
            const idx = result.findIndex((n) => n.id === op.targetId);
            const synthesized: DriveNode = {
              id: op.targetId,
              name: op.name,
              kind,
              modifiedTime: nowIso(op.updatedAt),
            };
            if (idx === -1) {
              result.push(synthesized);
            } else {
              result[idx] = { ...result[idx], name: op.name };
            }
          } else {
            result = result.filter((n) => n.id !== op.targetId);
          }
          break;
        }
        case "rename_file":
        case "rename_folder": {
          const idx = result.findIndex((n) => n.id === op.targetId);
          if (idx !== -1) {
            result[idx] = { ...result[idx], name: op.name };
          }
          break;
        }
        case "move_file":
        case "move_folder": {
          if (op.parentId === folderId) {
            if (!result.some((n) => n.id === op.targetId)) {
              const existing = findNode(this.queryClient, op.targetId);
              result.push(
                existing ?? {
                  id: op.targetId,
                  name: op.targetName,
                  kind: op.kind === "move_folder" ? "folder" : "markdown",
                  modifiedTime: nowIso(op.updatedAt),
                },
              );
            }
          } else {
            result = result.filter((n) => n.id !== op.targetId);
          }
          break;
        }
        case "delete_file":
        case "delete_folder": {
          result = result.filter((n) => n.id !== op.targetId);
          break;
        }
      }
    }
    return result;
  };

  /**
   * Replays queued structural ops in strict FIFO order on top of a remote `VaultIndex` so
   * `VaultSync` sees pending creates, renames, moves, and deletes consistently.
   */
  overlayVaultIndex = (index: VaultIndex): VaultIndex => {
    if (this.ops.length === 0) {
      return index;
    }
    let folders = [...index.folders];
    let files = [...index.files];
    let images = index.images !== undefined ? [...index.images] : undefined;

    for (const op of this.ops) {
      switch (op.kind) {
        case "create_folder": {
          folders = [
            ...folders.filter((f) => f.id !== op.targetId),
            {
              id: op.targetId,
              name: op.name,
              parentId: op.parentId,
              modifiedTime: nowIso(op.updatedAt),
            },
          ];
          break;
        }
        case "create_file": {
          files = [
            ...files.filter((f) => f.id !== op.targetId),
            {
              id: op.targetId,
              name: op.name,
              parentId: op.parentId,
              modifiedTime: nowIso(op.updatedAt),
            },
          ];
          break;
        }
        case "rename_folder": {
          folders = folders.map((f) => (f.id === op.targetId ? { ...f, name: op.name } : f));
          break;
        }
        case "rename_file": {
          files = files.map((f) => (f.id === op.targetId ? { ...f, name: op.name } : f));
          if (images !== undefined) {
            images = images.map((img) =>
              img.id === op.targetId ? { ...img, name: op.name } : img,
            );
          }
          break;
        }
        case "move_folder": {
          const hit = folders.some((f) => f.id === op.targetId);
          if (hit) {
            folders = folders.map((f) =>
              f.id === op.targetId ? { ...f, parentId: op.parentId } : f,
            );
          } else {
            folders.push({
              id: op.targetId,
              name: op.targetName,
              parentId: op.parentId,
              modifiedTime: nowIso(op.updatedAt),
            });
          }
          break;
        }
        case "move_file": {
          const hitFile = files.some((f) => f.id === op.targetId);
          const hitImage = images?.some((img) => img.id === op.targetId) ?? false;
          if (hitFile) {
            files = files.map((f) => (f.id === op.targetId ? { ...f, parentId: op.parentId } : f));
          } else if (hitImage && images !== undefined) {
            images = images.map((img) =>
              img.id === op.targetId ? { ...img, parentId: op.parentId } : img,
            );
          } else {
            files.push({
              id: op.targetId,
              name: op.targetName,
              parentId: op.parentId,
              modifiedTime: nowIso(op.updatedAt),
            });
          }
          break;
        }
        case "delete_file": {
          files = files.filter((f) => f.id !== op.targetId);
          if (images !== undefined) {
            images = images.filter((img) => img.id !== op.targetId);
          }
          break;
        }
        case "delete_folder": {
          const dropFolders = new Set<string>([op.targetId]);
          let grew = true;
          while (grew) {
            grew = false;
            for (const f of folders) {
              if (dropFolders.has(f.parentId) && !dropFolders.has(f.id)) {
                dropFolders.add(f.id);
                grew = true;
              }
            }
          }
          folders = folders.filter((f) => !dropFolders.has(f.id));
          files = files.filter((f) => !dropFolders.has(f.parentId));
          if (images !== undefined) {
            images = images.filter((img) => !dropFolders.has(img.parentId));
          }
          break;
        }
      }
    }

    return { ...index, folders, files, ...(images !== undefined ? { images } : {}) };
  };

  /** Cancels in-flight work and clears in-memory state on sign-out or vault switch. */
  resetAll(): void {
    this.globalEpoch += 1;
    this.cancelAllRetries();
    this.ops = [];
    this.states.clear();
    this.discardedOpIds.clear();
    this.activeOnlineOpIds.clear();
    this.inFlightOpId = null;
    this.flushing = null;
    this.flushAgain = false;
    this.hydrated = false;
    this.emit();
  }

  dispose(): void {
    this.disposed = true;
    this.globalEpoch += 1;
    this.cancelAllRetries();
    this.activeOnlineOpIds.clear();
    this.listeners.clear();
    this.remapListeners.clear();
  }
}

export const OpsQueueContext = createContext<OpsQueue | null>(null);

export function useOptionalOpsQueue(): OpsQueue | null {
  return useContext(OpsQueueContext);
}

export function useOpsQueue(): OpsQueue {
  const queue = useContext(OpsQueueContext);
  if (queue === null) {
    throw new Error("useOpsQueue must be used within OpsQueueContext.");
  }
  return queue;
}

const EMPTY_OPS_SNAPSHOT: OpsSnapshot = {
  ops: [],
  pendingCount: 0,
  failedCount: 0,
  syncing: false,
};
const noSubscribe = () => () => {};
const emptyOpsSnapshot = () => EMPTY_OPS_SNAPSHOT;

/** Snapshot of pending structural operations; gracefully empty when rendered without a provider. */
export function useOpsSnapshot(): OpsSnapshot {
  const queue = useOptionalOpsQueue();
  return useSyncExternalStore(
    queue?.subscribe ?? noSubscribe,
    queue?.getSnapshot ?? emptyOpsSnapshot,
    queue?.getSnapshot ?? emptyOpsSnapshot,
  );
}

export function usePendingOps(): readonly PendingOpView[] {
  return useOpsSnapshot().ops;
}

/** Renders its caller only when the number changes. */
export function usePendingOpsCount(): number {
  const queue = useOptionalOpsQueue();
  const getCount = () => (queue?.getSnapshot() ?? EMPTY_OPS_SNAPSHOT).pendingCount;
  return useSyncExternalStore(queue?.subscribe ?? noSubscribe, getCount, getCount);
}

/**
 * Combined deduplicated pending count across `OpsQueue` and `SyncQueue` (never double-counts a
 * `local:` note that is in both `db.ops` and `db.outbox`). Renders its caller only when the number
 * changes.
 */
export function useTotalPendingSyncCount(): number {
  const opsQueue = useOptionalOpsQueue();
  const syncQueue = useSyncQueue();
  const subscribe = useCallback(
    (listener: () => void) => {
      const stopOps = opsQueue?.subscribe(listener);
      const stopSync = syncQueue.subscribe(listener);
      return () => {
        stopOps?.();
        stopSync();
      };
    },
    [opsQueue, syncQueue],
  );
  const getCount = () =>
    countTotalPendingSync(
      (opsQueue?.getSnapshot() ?? EMPTY_OPS_SNAPSHOT).ops,
      syncQueue.getSnapshot().byFile,
    );
  return useSyncExternalStore(subscribe, getCount, getCount);
}
