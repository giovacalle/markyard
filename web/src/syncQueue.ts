import type { QueryClient } from "@tanstack/react-query";
import { createContext, useContext, useSyncExternalStore } from "react";
import {
  ApiError,
  fetchContent,
  isConflict,
  isNotFound,
  isPreconditionRequired,
  isRateLimited,
  isTooLarge,
  isTransientError,
  isUnauthenticated,
  moveFile as apiMoveFile,
  renameFile as apiRenameFile,
  saveContent,
  type DriveNode,
} from "./api";
import {
  completePendingWrite,
  deletePendingWrite,
  discardPendingWrite,
  isPendingWriteUnstored,
  ownPendingVersion,
  readAllPendingWrites,
  readPendingWrite,
  rebasePendingWrite,
  replacePendingWrite,
  upsertPendingWrite,
  type PendingWrite,
  type UpsertPendingOptions,
} from "./localCache";
import { isLocalId } from "./localIds";
import { RetryScheduler } from "./retryScheduler";

export type FileSyncState =
  | { status: "idle" }
  | { status: "pending" }
  | { status: "syncing" }
  | { status: "synced" }
  | {
      status: "error";
      error: unknown;
      /** Set while an automatic retry is scheduled: which attempt comes next, and when. */
      retry?: { attempt: number; maxAttempts: number; at: number };
      /** Set when the edit is only in memory: closing the page before it uploads loses it. */
      notStored?: true;
    };

/** A change made offline that this device could not store. */
export class NotStoredError extends Error {
  constructor() {
    super("This device could not store the change. Keep this page open until it syncs.");
    this.name = "NotStoredError";
  }
}

/** Automatic retries for transient failures (network, 408, 429, 5xx) before waiting for the user. */
export const MAX_AUTO_RETRIES = 4;
const RETRY_BASE_DELAY_MS = 1_000;
const RETRY_MAX_DELAY_MS = 30_000;
/** Notes uploaded at the same time by `flushAll` and by automatic retries. */
export const MAX_PARALLEL_UPLOADS = 4;
/** How long an upload keeps its slot: one that hangs must not hold back the other notes. */
export const UPLOAD_SLOT_MS = 30_000;

/** Exponential backoff with a little jitter; honours the server's `Retry-After` when it sends one. */
export function retryDelayMs(attempt: number, error: unknown): number {
  if (error instanceof ApiError && error.retryAfter !== undefined) {
    return Math.min(Math.max(error.retryAfter * 1000, RETRY_BASE_DELAY_MS), RETRY_MAX_DELAY_MS);
  }
  const exponential = RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
  const jitter = 1 + Math.random() * 0.25;
  return Math.min(Math.round(exponential * jitter), RETRY_MAX_DELAY_MS);
}

interface FlushOptions {
  /** Try again after a permanent error too. */
  force?: boolean;
  /** Not asked for by the user or the app: keeps counting towards `MAX_AUTO_RETRIES`. */
  automatic?: boolean;
}

const IDLE_STATE: FileSyncState = { status: "idle" };

function isOnline(): boolean {
  return typeof navigator === "undefined" ? true : navigator.onLine;
}

export function isPermanentSyncError(error: unknown): boolean {
  return isConflict(error) || isUnauthenticated(error) || isNotFound(error) || isTooLarge(error);
}

/** Drive's current copy, fetched to tell a false conflict from a real one. */
type RemoteSnapshot = { text: string; revision: string };

interface SyncSnapshot {
  byFile: ReadonlyMap<string, FileSyncState>;
  pendingCount: number;
  discardVersions: ReadonlyMap<string, number>;
}

interface EpochToken {
  global: number;
  file: number;
}

export class SyncQueue {
  private readonly queryClient: QueryClient;
  private readonly onNetworkError?: () => void;
  private readonly onNetworkSuccess?: () => void;
  private onLocalFileFlush?: (fileId: string) => void;
  private readonly listeners = new Set<() => void>();
  private readonly states = new Map<string, FileSyncState>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly inFlightControllers = new Map<string, AbortController>();
  private readonly renaming = new Map<string, Promise<void>>();
  /** The upload attempt running for a file. A rename waits for it, not for the whole flush. */
  private readonly uploading = new Map<string, Promise<unknown>>();
  private readonly writeChains = new Map<string, Promise<unknown>>();
  /** For each save not stored yet, oldest first, the text it was made from. */
  private readonly unstoredSaves = new Map<string, (string | undefined)[]>();
  private readonly syncedRevisions = new Map<string, string>();
  /** Drive text that `syncedRevisions` names, when known (it becomes a queued edit's base text). */
  private readonly syncedTexts = new Map<string, string>();
  /** Files whose `syncedRevisions` came from our own confirmed upload (safe for rapid chaining). */
  private readonly syncedBySelf = new Set<string>();
  /** Files explicitly deleted in this session; suppresses stale unmount flushes and late writes. */
  private readonly deletedFiles = new Set<string>();
  /** Bumped when a SyncInspector discard reverts a file so open sessions adopt the reverted text. */
  private readonly discardVersions = new Map<string, number>();
  /** Bumped by every local write and acknowledged upload: stale background reads compare it. */
  private readonly generations = new Map<string, number>();
  /** Global and per-file cancellation epochs: bumped by `resetAll`, `discardFile`, `cancelDeletedFile`. */
  private globalEpoch = 0;
  private readonly fileEpochs = new Map<string, number>();
  private readonly retries = new RetryScheduler();
  /** Files waiting for an upload slot with their flush options, and the workers uploading them. */
  private readonly drainQueue = new Map<string, FlushOptions>();
  private readonly drainWorkers = new Set<Promise<void>>();
  /** No worker starts an upload before this time: the server answered 429. */
  private pausedUntil = 0;
  private snapshot: SyncSnapshot = {
    byFile: new Map(),
    pendingCount: 0,
    discardVersions: new Map(),
  };
  private disposed = false;

  constructor(
    queryClient: QueryClient,
    callbacks?: {
      onNetworkError?: () => void;
      onNetworkSuccess?: () => void;
      onLocalFileFlush?: (fileId: string) => void;
    },
  ) {
    this.queryClient = queryClient;
    this.onNetworkError = callbacks?.onNetworkError;
    this.onNetworkSuccess = callbacks?.onNetworkSuccess;
    this.onLocalFileFlush = callbacks?.onLocalFileFlush;
  }

  /** Registers (or clears) the hook invoked when `flushFile` is called on a `local:` file id. */
  setOnLocalFileFlush(callback: ((fileId: string) => void) | undefined): void {
    this.onLocalFileFlush = callback;
  }

  /** Whether `fileId` currently has an unsynced, syncing, or failed edit in the queue. */
  hasPendingForFile(fileId: string): boolean {
    const state = this.states.get(fileId);
    return state?.status === "pending" || state?.status === "syncing" || state?.status === "error";
  }

  /** Monotonic counter bumped on `resetAll()` (sign-out / vault switch). */
  get sessionEpoch(): number {
    return this.globalEpoch;
  }

  /** Whether `fileId` was explicitly deleted in the current session. */
  isDeleted(fileId: string): boolean {
    return this.deletedFiles.has(fileId);
  }

  /** Monotonic discard counter for `fileId`, bumped when SyncInspector discards local edits. */
  discardVersion(fileId: string): number {
    return this.discardVersions.get(fileId) ?? 0;
  }

  private captureEpoch(fileId: string): EpochToken {
    return { global: this.globalEpoch, file: this.fileEpochs.get(fileId) ?? 0 };
  }

  private isCurrent(fileId: string, token: EpochToken): boolean {
    return (
      !this.disposed &&
      this.globalEpoch === token.global &&
      (this.fileEpochs.get(fileId) ?? 0) === token.file
    );
  }

  private bumpFileEpoch(fileId: string): void {
    this.fileEpochs.set(fileId, (this.fileEpochs.get(fileId) ?? 0) + 1);
  }

  private abortInFlight(fileId: string): void {
    const controller = this.inFlightControllers.get(fileId);
    if (controller !== undefined) {
      this.inFlightControllers.delete(fileId);
      controller.abort();
    }
    this.inFlight.delete(fileId);
  }

  private abortAllInFlight(): void {
    for (const controller of this.inFlightControllers.values()) {
      controller.abort();
    }
    this.inFlightControllers.clear();
    this.inFlight.clear();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): SyncSnapshot => this.snapshot;

  getFileState(fileId: string): FileSyncState {
    return this.snapshot.byFile.get(fileId) ?? IDLE_STATE;
  }

  private emit(): void {
    if (this.disposed) {
      return;
    }
    let pendingCount = 0;
    for (const state of this.states.values()) {
      if (state.status === "pending" || state.status === "syncing" || state.status === "error") {
        pendingCount += 1;
      }
    }
    this.snapshot = {
      byFile: new Map(this.states),
      pendingCount,
      discardVersions: new Map(this.discardVersions),
    };
    for (const listener of this.listeners) {
      listener();
    }
  }

  private setFileState(fileId: string, state: FileSyncState): void {
    if (this.disposed) {
      return;
    }
    if (state.status === "idle") {
      if (!this.states.has(fileId)) {
        return;
      }
      this.states.delete(fileId);
    } else {
      this.states.set(fileId, state);
    }
    this.emit();
  }

  /**
   * A per-file counter that moves whenever a local edit is queued or an upload lands. A background
   * Drive read that started before it moved may carry text older than what is now saved, so its
   * result must not replace the local copy.
   */
  writeGeneration(fileId: string): number {
    return this.generations.get(fileId) ?? 0;
  }

  private bumpGeneration(fileId: string): void {
    this.generations.set(fileId, this.writeGeneration(fileId) + 1);
  }

  private setSynced(
    fileId: string,
    revision: string,
    text: string | undefined,
    bySelf = false,
  ): void {
    this.syncedRevisions.set(fileId, revision);
    if (text === undefined) {
      this.syncedTexts.delete(fileId);
    } else {
      this.syncedTexts.set(fileId, text);
    }
    if (bySelf) {
      this.syncedBySelf.add(fileId);
    } else {
      this.syncedBySelf.delete(fileId);
    }
  }

  /** Marks an edit as waiting for a connection, or warns when it is only in memory. */
  private wait(fileId: string): void {
    this.setFileState(
      fileId,
      !isOnline() && isPendingWriteUnstored(fileId)
        ? { status: "error", error: new NotStoredError(), notStored: true }
        : { status: "pending" },
    );
  }

  /** Records a failed upload; transient failures get a bounded, backed-off automatic retry. */
  private fail(fileId: string, error: unknown): void {
    this.retries.cancel(fileId);
    const attempt = this.retries.nextAttempt(fileId);
    if (isRateLimited(error)) {
      this.pausedUntil = Math.max(this.pausedUntil, Date.now() + retryDelayMs(attempt, error));
    }
    const notStored = isPendingWriteUnstored(fileId) ? { notStored: true as const } : {};
    if (!isTransientError(error) || attempt > MAX_AUTO_RETRIES) {
      this.retries.reset(fileId);
      this.setFileState(fileId, { status: "error", error, ...notStored });
      return;
    }
    const delay = retryDelayMs(attempt, error);
    const epoch = this.captureEpoch(fileId);
    this.setFileState(fileId, {
      status: "error",
      error,
      retry: { attempt, maxAttempts: MAX_AUTO_RETRIES, at: Date.now() + delay },
      ...notStored,
    });
    this.retries.schedule(fileId, attempt, delay, () => {
      if (this.isCurrent(fileId, epoch)) {
        this.drainQueue.set(fileId, { force: true, automatic: true });
        void this.startDrain();
      }
    });
  }

  /**
   * After a 412 or 428, reads Drive's copy: if it already holds our text (an earlier upload landed
   * but its answer was lost) the edit is done; if it still holds our base text (only the tag moved)
   * the edit is rebased onto the fresh tag. Anything else is a real conflict.
   */
  private async reconcile(
    entry: PendingWrite,
    epoch: EpochToken,
    signal?: AbortSignal,
  ): Promise<
    | { kind: "done"; remote: RemoteSnapshot }
    | { kind: "rebased" }
    | { kind: "conflict" }
    | { kind: "unreachable"; error: unknown }
  > {
    let remote: RemoteSnapshot;
    try {
      remote = await fetchContent(entry.fileId, signal);
    } catch (error) {
      return { kind: "unreachable", error };
    }
    if (!this.isCurrent(entry.fileId, epoch)) {
      return { kind: "conflict" };
    }
    if (remote.revision.length === 0) {
      return { kind: "conflict" };
    }
    if (remote.text === entry.text) {
      return { kind: "done", remote };
    }
    if (entry.baseText !== undefined && remote.text === entry.baseText) {
      await this.chainWrite(entry.fileId, async () => {
        if (!this.isCurrent(entry.fileId, epoch)) {
          return;
        }
        await rebasePendingWrite(entry.fileId, remote.revision, remote.text);
      });
      return { kind: "rebased" };
    }
    return { kind: "conflict" };
  }

  private chainWrite<T>(fileId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.writeChains.get(fileId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    this.writeChains.set(fileId, next);
    void next.finally(() => {
      if (this.writeChains.get(fileId) === next) {
        this.writeChains.delete(fileId);
      }
    });
    return next;
  }

  /** Settles once the edits of `fileIds` that are now being stored are. */
  async settleWrites(fileIds: readonly string[]): Promise<void> {
    await Promise.allSettled(fileIds.flatMap((id) => this.writeChains.get(id) ?? []));
  }

  /**
   * Loads any edits persisted in IndexedDB's outbox from a previous session and triggers a
   * background sync if online.
   */
  async hydrate(canSyncNow: boolean): Promise<void> {
    const globalEpoch = this.globalEpoch;
    const entries = await readAllPendingWrites();
    if (this.disposed || this.globalEpoch !== globalEpoch || entries.length === 0) {
      return;
    }
    let changed = false;
    for (const entry of entries) {
      if (this.deletedFiles.has(entry.fileId)) {
        continue;
      }
      if (!this.states.has(entry.fileId)) {
        this.states.set(entry.fileId, { status: "pending" });
        changed = true;
      }
    }
    if (changed) {
      this.emit();
    }
    if (canSyncNow && isOnline()) {
      void this.flushAll();
    }
  }

  /** The text this tab shows, or last saved: which unsent version of the note is this tab's. */
  private ownText(fileId: string): string | undefined {
    return this.queryClient.getQueryData<RemoteSnapshot>(["files", fileId, "content"])?.text;
  }

  private queueOutboxWrite(
    fileId: string,
    text: string,
    fallbackRevision: string,
    fallbackBaseText?: string,
    { knownText = this.ownText(fileId) ?? fallbackBaseText, mergedText }: UpsertPendingOptions = {},
  ): { epoch: EpochToken; writePromise: Promise<PendingWrite | undefined> } {
    const synced = this.syncedRevisions.get(fileId);
    const syncedText = this.syncedTexts.get(fileId);
    // Only inherit `syncedRevisions` when the caller knows neither a tag nor its base text, already
    // names that tag, is chaining on our own confirmed upload, or proves its base text matches the
    // observed remote revision. Otherwise keep the caller's tag so an unrelated background GET, or
    // this tab's upload of an edit made in another one, never masks a 412.
    const canInheritSynced =
      synced !== undefined &&
      ((fallbackRevision.length === 0 && fallbackBaseText === undefined) ||
        synced === fallbackRevision ||
        (this.syncedBySelf.has(fileId) && (knownText === undefined || knownText === syncedText)) ||
        (fallbackBaseText !== undefined && syncedText === fallbackBaseText));
    const revision = canInheritSynced ? synced : fallbackRevision;
    const baseText = canInheritSynced ? (syncedText ?? fallbackBaseText) : fallbackBaseText;
    const epoch = this.captureEpoch(fileId);
    this.bumpGeneration(fileId);
    this.retries.reset(fileId);
    this.queryClient.setQueryData(["files", fileId, "content"], { text, revision });
    this.setFileState(
      fileId,
      isLocalId(fileId) || !isOnline() ? { status: "pending" } : { status: "syncing" },
    );

    this.unstoredSaves.set(fileId, [...(this.unstoredSaves.get(fileId) ?? []), knownText]);
    const writePromise = this.chainWrite(fileId, async () => {
      const [, ...later] = this.unstoredSaves.get(fileId) ?? [];
      if (later.length > 0) {
        this.unstoredSaves.set(fileId, later);
      } else {
        this.unstoredSaves.delete(fileId);
      }
      if (!this.isCurrent(fileId, epoch)) {
        return undefined;
      }
      return upsertPendingWrite(fileId, text, revision, baseText, { knownText, mergedText });
    });
    return { epoch, writePromise };
  }

  /**
   * Saves a note locally in IndexedDB immediately and pushes it to Google Drive in the background.
   * `knownText` defaults to the text this tab last loaded or saved.
   */
  enqueueSave(
    fileId: string,
    text: string,
    fallbackRevision: string,
    fallbackBaseText?: string,
    options?: UpsertPendingOptions,
  ): void {
    if (this.disposed || this.deletedFiles.has(fileId)) {
      return;
    }
    const { epoch, writePromise } = this.queueOutboxWrite(
      fileId,
      text,
      fallbackRevision,
      fallbackBaseText,
      options,
    );
    void writePromise.then((written) => {
      if (written === undefined || !this.isCurrent(fileId, epoch)) {
        return;
      }
      if (isLocalId(fileId)) {
        this.wait(fileId);
        if (isOnline()) {
          this.onLocalFileFlush?.(fileId);
        }
        return;
      }
      if (isOnline()) {
        void this.flushFile(fileId, { force: true });
      } else {
        this.wait(fileId);
      }
    });
  }

  /**
   * Enqueues a save through the normal outbox and awaits its flush cycle, returning the settled
   * `FileSyncState`: `synced` on upload (including 412 rebase), `error` on conflict or first
   * failed attempt (keeping any transient failure queued in the outbox), `pending` when offline
   * or for `local:` files, or `idle` if cancelled/discarded concurrently.
   */
  async saveAndSettle(
    fileId: string,
    text: string,
    fallbackRevision: string,
    fallbackBaseText?: string,
    options?: UpsertPendingOptions,
  ): Promise<FileSyncState> {
    if (this.disposed || this.deletedFiles.has(fileId)) {
      return this.getFileState(fileId);
    }
    const { epoch, writePromise } = this.queueOutboxWrite(
      fileId,
      text,
      fallbackRevision,
      fallbackBaseText,
      options,
    );
    const written = await writePromise;
    if (written === undefined || !this.isCurrent(fileId, epoch)) {
      return this.getFileState(fileId);
    }
    if (isLocalId(fileId)) {
      this.wait(fileId);
      if (isOnline()) {
        this.onLocalFileFlush?.(fileId);
      }
      return this.getFileState(fileId);
    }
    if (!isOnline()) {
      this.wait(fileId);
      return this.getFileState(fileId);
    }
    while (this.isCurrent(fileId, epoch) && isOnline()) {
      await this.flushFile(fileId, { force: true });
      const state = this.getFileState(fileId);
      if (state.status === "error" || state.status === "pending") {
        return state;
      }
      const remaining = ownPendingVersion(await readPendingWrite(fileId), this.ownText(fileId));
      if (remaining === undefined) {
        return this.getFileState(fileId);
      }
    }
    return this.getFileState(fileId);
  }

  /**
   * Records a freshly loaded remote revision (e.g. from GET /content or POST /files) when no
   * local save is currently in progress, preventing an older in-memory revision from
   * overriding it later.
   */
  observeRemoteRevision(fileId: string, revision: string, text?: string): void {
    if (this.disposed || this.deletedFiles.has(fileId) || revision.length === 0) {
      return;
    }
    if (this.inFlight.has(fileId)) {
      return;
    }
    const state = this.states.get(fileId);
    if (state?.status === "pending" || state?.status === "syncing" || state?.status === "error") {
      return;
    }
    this.setSynced(fileId, revision, text, false);
  }

  /**
   * Renames a file while serialized against any in-flight content upload for the same file.
   * `place` stores the answer, and calls `transferFileId` when the id changed: no edit is sent
   * before it is done. Without `place` only this queue takes up the new id.
   */
  renameFile(
    fileId: string,
    name: string,
    place?: (node: DriveNode) => Promise<void>,
  ): Promise<{ node: DriveNode; revision: string }> {
    return this.patchMetadata(fileId, () => apiRenameFile(fileId, name), place);
  }

  /** Moves a file to another folder, serialized like a rename. */
  moveFile(
    fileId: string,
    parentId: string,
    place?: (node: DriveNode) => Promise<void>,
  ): Promise<{ node: DriveNode; revision: string }> {
    return this.patchMetadata(fileId, () => apiMoveFile(fileId, parentId), place);
  }

  private async patchMetadata(
    fileId: string,
    call: () => Promise<{ node: DriveNode; revision: string }>,
    place?: (node: DriveNode) => Promise<void>,
  ): Promise<{ node: DriveNode; revision: string }> {
    // Wait for any previous rename or move on the same file to settle.
    let prevRename = this.renaming.get(fileId);
    while (prevRename !== undefined) {
      await prevRename.catch(() => undefined);
      prevRename = this.renaming.get(fileId);
    }

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.renaming.set(fileId, gate);

    try {
      // Wait for any active PUT to finish so PATCH never invalidates its If-Match mid-flight. The
      // flush it belongs to waits for this rename before it sends more.
      await this.uploading.get(fileId)?.catch(() => undefined);

      const result = await call();
      const nextId = result.node.id;

      // The answer carries a new revision but not Drive's text, which may have changed since this
      // device read it. The known text keeps its own revision, so the next save checks it first.
      if (place !== undefined) {
        await place(result.node);
      } else if (nextId !== fileId) {
        this.transferFileId(fileId, nextId);
        const contentKey = (id: string) => ["files", id, "content"];
        const content = this.queryClient.getQueryData(contentKey(fileId));
        if (content !== undefined) {
          this.queryClient.setQueryData(contentKey(nextId), content);
          this.queryClient.removeQueries({ queryKey: contentKey(fileId), exact: true });
        }
      }
      return result;
    } finally {
      if (this.renaming.get(fileId) === gate) {
        this.renaming.delete(fileId);
      }
      release();
    }
  }

  /**
   * Flushes a single file's queued outbox entry to Google Drive, serializing concurrent saves
   * for the same file and chaining ETags when newer edits arrive mid-upload.
   */
  flushFile(
    fileId: string,
    { force = false, automatic = false }: FlushOptions = {},
  ): Promise<void> {
    if (this.disposed || this.deletedFiles.has(fileId)) {
      return Promise.resolve();
    }
    if (isLocalId(fileId)) {
      // Never PUT `local:*` directly; delegate to `OpsQueue` which creates the file with the
      // latest local text and then remaps `localId -> realId`.
      if (isOnline()) {
        this.onLocalFileFlush?.(fileId);
      }
      return Promise.resolve();
    }
    if (!automatic) {
      // A user- or app-driven flush starts a fresh round of automatic retries.
      this.retries.reset(fileId);
    }
    const existing = this.inFlight.get(fileId);
    if (existing !== undefined) {
      return existing;
    }

    const epoch = this.captureEpoch(fileId);
    const controller = new AbortController();
    this.inFlightControllers.set(fileId, controller);

    const run = (async () => {
      const reconciled: { seq: number | null } = { seq: null };
      while (this.isCurrent(fileId, epoch)) {
        const pendingRename = this.renaming.get(fileId);
        if (pendingRename !== undefined) {
          await pendingRename.catch(() => undefined);
          // The rename moved the revision, so the next save may have to be checked again.
          reconciled.seq = null;
          continue;
        }
        const pendingWrite = this.writeChains.get(fileId);
        if (pendingWrite !== undefined) {
          await pendingWrite.catch(() => undefined);
        }
        if (!this.isCurrent(fileId, epoch)) {
          return;
        }
        // Re-check rename gate in case a rename started while awaiting IndexedDB writes.
        if (this.renaming.has(fileId)) {
          continue;
        }
        const upload = this.uploadOnce(fileId, epoch, controller.signal, force, reconciled);
        this.uploading.set(fileId, upload);
        const outcome = await upload.finally(() => {
          if (this.uploading.get(fileId) === upload) {
            this.uploading.delete(fileId);
          }
        });
        if (outcome === "stop") {
          return;
        }
      }
    })().finally(() => {
      if (this.inFlight.get(fileId) === run) {
        this.inFlight.delete(fileId);
      }
      if (this.inFlightControllers.get(fileId) === controller) {
        this.inFlightControllers.delete(fileId);
      }
    });

    this.inFlight.set(fileId, run);
    return run;
  }

  /** One upload attempt of the queued text: `again` when there is more to send, else `stop`. */
  private async uploadOnce(
    fileId: string,
    epoch: EpochToken,
    signal: AbortSignal,
    force: boolean,
    reconciled: { seq: number | null },
  ): Promise<"again" | "stop"> {
    const ownText = this.ownText(fileId);
    const row = await readPendingWrite(fileId);
    if (row === undefined || !this.isCurrent(fileId, epoch)) {
      return "stop";
    }
    const entry = ownPendingVersion(row, ownText);
    const currentState = this.states.get(fileId);
    if (entry === undefined) {
      if (this.ownText(fileId) !== ownText || this.writeChains.has(fileId)) {
        return "again";
      }
      // Only versions of other tabs are left. They conflict with this one: each is uploaded by the
      // tab that shows it, or once the note is opened with it.
      if (currentState?.status === "pending" || currentState?.status === "syncing") {
        this.setFileState(fileId, IDLE_STATE);
      }
      return "stop";
    }
    if (!force && currentState?.status === "error" && isPermanentSyncError(currentState.error)) {
      return "stop";
    }
    if (!isOnline()) {
      this.wait(fileId);
      return "stop";
    }

    this.setFileState(fileId, { status: "syncing" });
    try {
      let newRevision: string;
      let syncedText = entry.text;
      try {
        if (entry.baseRevision.length === 0) {
          // No usable tag (the BFF would answer 428): reconcile against Drive instead.
          throw new ApiError(428, "precondition_required", "Missing revision tag.");
        }
        newRevision = await saveContent(entry.fileId, entry.text, entry.baseRevision, signal);
      } catch (error) {
        if (!this.isCurrent(fileId, epoch)) {
          return "stop";
        }
        if (reconciled.seq === entry.seq || !(isConflict(error) || isPreconditionRequired(error))) {
          throw error;
        }
        reconciled.seq = entry.seq;
        const outcome = await this.reconcile(entry, epoch, signal);
        if (!this.isCurrent(fileId, epoch)) {
          return "stop";
        }
        if (outcome.kind === "rebased") {
          return "again";
        }
        if (outcome.kind === "unreachable") {
          // Propagate the read error (401, 404, 429, 5xx, network) instead of masking it as 412.
          throw outcome.error;
        }
        if (outcome.kind !== "done") {
          throw isConflict(error)
            ? error
            : new ApiError(
                412,
                "conflict",
                "The vault did not confirm which version this edit is based on.",
              );
        }
        newRevision = outcome.remote.revision;
        syncedText = outcome.remote.text;
      }
      if (!this.isCurrent(fileId, epoch)) {
        return "stop";
      }
      this.onNetworkSuccess?.();
      this.retries.reset(fileId);
      this.bumpGeneration(fileId);
      this.setSynced(fileId, newRevision, syncedText, true);
      const generation = this.writeGeneration(fileId);
      const left = await this.chainWrite(fileId, async () => {
        if (!this.isCurrent(fileId, epoch)) {
          return undefined;
        }
        return completePendingWrite(entry, newRevision);
      });
      if (left === undefined || !this.isCurrent(fileId, epoch)) {
        return "stop";
      }
      if (this.writeGeneration(fileId) !== generation) {
        // An edit made during the write above already is what this tab shows.
        return "again";
      }
      const next = ownPendingVersion(left ?? undefined, this.ownText(fileId));
      this.queryClient.setQueryData(["files", fileId, "content"], {
        text: next?.text ?? entry.text,
        revision: next?.baseRevision ?? newRevision,
      });
      if (next === undefined) {
        this.setFileState(fileId, { status: "synced" });
        return "stop";
      }
      // A newer local edit arrived while the PUT was in flight: go again at once with the new ETag.
      return "again";
    } catch (error) {
      if (!this.isCurrent(fileId, epoch)) {
        return "stop";
      }
      if (error instanceof TypeError) {
        this.onNetworkError?.();
      }
      if (isUnauthenticated(error)) {
        void this.queryClient.invalidateQueries({ queryKey: ["session"] });
      }
      this.fail(fileId, error);
      return "stop";
    }
  }

  retryFile(fileId: string): Promise<void> {
    return this.flushFile(fileId, { force: true });
  }

  async flushAll(): Promise<void> {
    if (this.disposed || !isOnline()) {
      return;
    }
    const globalEpoch = this.globalEpoch;
    const entries = await readAllPendingWrites();
    if (this.disposed || this.globalEpoch !== globalEpoch) {
      return;
    }
    for (const entry of entries) {
      this.drainQueue.set(entry.fileId, {});
    }
    await this.startDrain();
  }

  /** Puts enough workers on `drainQueue`; resolves once it is empty and no slot is taken. */
  private async startDrain(): Promise<void> {
    // A file queued just as the last workers end finds no free slot: go round again for it.
    while (this.drainQueue.size > 0) {
      const missing = Math.min(MAX_PARALLEL_UPLOADS - this.drainWorkers.size, this.drainQueue.size);
      for (let i = 0; i < missing; i += 1) {
        const worker = this.drain().finally(() => this.drainWorkers.delete(worker));
        this.drainWorkers.add(worker);
      }
      await Promise.all(this.drainWorkers);
    }
  }

  /**
   * Uploads the files in `drainQueue` one at a time, waiting while the server asks for a pause. An
   * upload that outlasts its slot goes on by itself.
   */
  private async drain(): Promise<void> {
    const globalEpoch = this.globalEpoch;
    while (this.globalEpoch === globalEpoch) {
      const wait = this.pausedUntil - Date.now();
      if (wait > 0) {
        await new Promise((resolve) => setTimeout(resolve, wait));
        continue;
      }
      const [next] = this.drainQueue;
      if (next === undefined) {
        return;
      }
      const [fileId, options] = next;
      this.drainQueue.delete(fileId);
      let slotTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.flushFile(fileId, options),
        new Promise((resolve) => {
          slotTimer = setTimeout(resolve, UPLOAD_SLOT_MS);
        }),
      ]).finally(() => clearTimeout(slotTimer));
    }
  }

  /**
   * Discards any queued local write for `fileId`, cancelling any in-flight PUT.
   * When `confirmedRevision` is omitted (SyncInspector "Discard"), reverts `db.files` and React
   * Query to the outbox entry's `baseText`/`baseRevision` (or removes the cached file if unknown)
   * and signals any open session to adopt the reverted content. An edit that another tab made
   * without knowing of this one stays queued. An open note passes the text it last loaded or saved,
   * `ownText`: the query can already hold another tab's edit that the note does not show.
   */
  discardFile(
    fileId: string,
    confirmedRevision?: string,
    confirmedText?: string,
    ownText = this.ownText(fileId),
  ): Promise<void> {
    this.bumpFileEpoch(fileId);
    this.abortInFlight(fileId);
    this.retries.reset(fileId);
    this.bumpGeneration(fileId);
    const epoch = this.captureEpoch(fileId);
    const generation = this.writeGeneration(fileId);
    // A save not stored yet is cancelled here: the edit it was to replace goes with it.
    const ownTexts = [ownText, ...(this.unstoredSaves.get(fileId) ?? [])].filter(
      (text) => text !== undefined,
    );
    if (confirmedRevision !== undefined) {
      this.setSynced(fileId, confirmedRevision, confirmedText, false);
      this.setFileState(fileId, IDLE_STATE);
      return this.chainWrite(fileId, async () => {
        if (!this.isCurrent(fileId, epoch)) {
          return;
        }
        await replacePendingWrite(
          fileId,
          ownTexts,
          confirmedText === undefined
            ? undefined
            : { text: confirmedText, revision: confirmedRevision },
        );
      });
    }
    this.syncedBySelf.delete(fileId);
    this.setFileState(fileId, IDLE_STATE);
    return this.chainWrite(fileId, async () => {
      if (!this.isCurrent(fileId, epoch)) {
        return;
      }
      const { reverted, hadPending, stillPending } = await discardPendingWrite(fileId, ownTexts);
      if (!this.isCurrent(fileId, epoch) || this.writeGeneration(fileId) !== generation) {
        return;
      }
      if (reverted !== null) {
        if (reverted.revision.length > 0 && !stillPending) {
          this.setSynced(fileId, reverted.revision, reverted.text, false);
        } else {
          this.syncedRevisions.delete(fileId);
          this.syncedTexts.delete(fileId);
        }
        this.queryClient.setQueryData(["files", fileId, "content"], reverted);
        this.discardVersions.set(fileId, (this.discardVersions.get(fileId) ?? 0) + 1);
        this.emit();
        if (stillPending) {
          this.resumeSave(fileId);
        } else if (isOnline()) {
          void this.queryClient.invalidateQueries({
            queryKey: ["files", fileId, "content"],
            exact: true,
          });
        }
      } else if (hadPending) {
        this.syncedRevisions.delete(fileId);
        this.syncedTexts.delete(fileId);
        this.discardVersions.set(fileId, (this.discardVersions.get(fileId) ?? 0) + 1);
        this.emit();
        this.queryClient.removeQueries({
          queryKey: ["files", fileId, "content"],
          exact: true,
        });
      }
    });
  }

  /**
   * Permanently cancels any queued or in-flight sync for a deleted file so neither an in-flight
   * PUT nor an unmounting editor can resurrect it in the cache or outbox.
   */
  cancelDeletedFile(fileId: string): Promise<void> {
    this.deletedFiles.add(fileId);
    this.bumpFileEpoch(fileId);
    this.abortInFlight(fileId);
    this.retries.reset(fileId);
    this.bumpGeneration(fileId);
    this.syncedRevisions.delete(fileId);
    this.syncedTexts.delete(fileId);
    this.syncedBySelf.delete(fileId);
    this.setFileState(fileId, IDLE_STATE);
    return this.chainWrite(fileId, () => deletePendingWrite(fileId));
  }

  /**
   * Re-allows local saves for a file whose queued deletion was discarded (rolled back), or for a
   * new file that got a deleted one's id: on S3 the id is the path.
   */
  unmarkDeletedFile(fileId: string): void {
    this.deletedFiles.delete(fileId);
  }

  /** Takes up an edit that is in the outbox again: the deletion of its file was discarded. */
  resumeSave(fileId: string): void {
    this.setFileState(fileId, { status: "pending" });
    if (isOnline()) {
      void this.flushFile(fileId);
    }
  }

  /**
   * Transfers in-memory revision/state tracking from a temporary `local:` id to Drive's real id
   * after `create_file` succeeds, and immediately flushes any mid-POST chained outbox edit.
   */
  remapFileId(
    localId: string,
    realId: string,
    revision: string,
    sentText: string,
    hasChainedOutbox: boolean,
  ): void {
    if (this.disposed) {
      return;
    }
    this.bumpFileEpoch(localId);
    this.retries.reset(localId);
    this.fileEpochs.delete(localId);

    const nextGen = Math.max(this.writeGeneration(localId), this.writeGeneration(realId)) + 1;
    this.generations.delete(localId);
    this.generations.set(realId, nextGen);
    this.unmarkDeletedFile(realId);

    const discardVer = this.discardVersions.get(localId);
    if (discardVer !== undefined) {
      this.discardVersions.delete(localId);
      this.discardVersions.set(realId, discardVer);
    }

    this.syncedRevisions.delete(localId);
    this.syncedTexts.delete(localId);
    this.syncedBySelf.delete(localId);
    if (revision.length > 0) {
      this.setSynced(realId, revision, sentText, true);
    }

    this.states.delete(localId);
    if (hasChainedOutbox) {
      this.states.set(realId, { status: "pending" });
    } else if (revision.length > 0) {
      this.states.set(realId, { status: "synced" });
    }
    this.emit();

    if (hasChainedOutbox && isOnline()) {
      void this.flushFile(realId, { force: true });
    }
  }

  /**
   * Transfers in-memory tracking from `oldId` to `newId` when a backend rename or move changes the
   * file's ID, preserving status (a pending note stays pending to flush under `newId`). Idempotent.
   */
  transferFileId(oldId: string, newId: string): void {
    if (this.disposed || oldId === newId) {
      return;
    }
    // The epoch stays: starting over from zero would let a save still waiting go on under `oldId`.
    this.bumpFileEpoch(oldId);
    this.retries.moveAttempts(oldId, newId);
    const queued = this.drainQueue.get(oldId);
    if (queued !== undefined) {
      this.drainQueue.delete(oldId);
      this.drainQueue.set(newId, queued);
    }

    if (this.generations.has(oldId)) {
      const nextGen = Math.max(this.writeGeneration(oldId), this.writeGeneration(newId)) + 1;
      this.generations.delete(oldId);
      this.generations.set(newId, nextGen);
    }

    const discardVer = this.discardVersions.get(oldId);
    if (discardVer !== undefined) {
      this.discardVersions.delete(oldId);
      this.discardVersions.set(newId, discardVer);
    }

    if (this.deletedFiles.delete(oldId)) {
      this.deletedFiles.add(newId);
    } else {
      this.deletedFiles.delete(newId);
    }

    const syncedRev = this.syncedRevisions.get(oldId);
    if (syncedRev !== undefined) {
      this.syncedRevisions.delete(oldId);
      this.syncedRevisions.set(newId, syncedRev);
    }

    const syncedText = this.syncedTexts.get(oldId);
    if (syncedText !== undefined) {
      this.syncedTexts.delete(oldId);
      this.syncedTexts.set(newId, syncedText);
    }

    if (this.syncedBySelf.delete(oldId)) {
      this.syncedBySelf.add(newId);
    }

    const prevState = this.states.get(oldId);
    if (prevState !== undefined) {
      this.states.delete(oldId);
      this.states.set(newId, prevState);
    }

    this.emit();
  }

  resetAll(): void {
    this.globalEpoch += 1;
    this.fileEpochs.clear();
    this.drainQueue.clear();
    this.drainWorkers.clear();
    this.pausedUntil = 0;
    this.abortAllInFlight();
    this.retries.resetAll();
    this.states.clear();
    this.syncedRevisions.clear();
    this.syncedTexts.clear();
    this.syncedBySelf.clear();
    this.deletedFiles.clear();
    this.discardVersions.clear();
    this.emit();
  }

  dispose(): void {
    this.disposed = true;
    this.globalEpoch += 1;
    this.drainQueue.clear();
    this.abortAllInFlight();
    this.retries.resetAll();
    this.listeners.clear();
  }
}

export const SyncQueueContext = createContext<SyncQueue | null>(null);

export function useSyncQueue(): SyncQueue {
  const queue = useContext(SyncQueueContext);
  if (queue === null) {
    throw new Error("useSyncQueue must be used within SyncQueueContext.");
  }
  return queue;
}

export function useFileSyncState(fileId: string): FileSyncState {
  const queue = useSyncQueue();
  const snapshot = useSyncExternalStore(queue.subscribe, queue.getSnapshot, queue.getSnapshot);
  return snapshot.byFile.get(fileId) ?? IDLE_STATE;
}

export function useFileDiscardVersion(fileId: string): number {
  const queue = useSyncQueue();
  const snapshot = useSyncExternalStore(queue.subscribe, queue.getSnapshot, queue.getSnapshot);
  return snapshot.discardVersions.get(fileId) ?? 0;
}

/** Every file the queue tracks, by id: pending, syncing, failed, or just synced. */
export function useSyncStates(): ReadonlyMap<string, FileSyncState> {
  const queue = useSyncQueue();
  return useSyncExternalStore(queue.subscribe, queue.getSnapshot, queue.getSnapshot).byFile;
}
