import type { QueryClient } from "@tanstack/react-query";
import Dexie, { type EntityTable, type ObservabilitySet, RangeSet, type Table } from "dexie";
import {
  isUnauthenticated,
  type DriveNode,
  type Session,
  type VaultImageEntry,
  type VaultIndex,
} from "./api";
import { clearCloudStateStamp } from "./cloudStateStamp";
import { clearCachedImages } from "./imageCache";
import { isLocalId, makeOpId } from "./localIds";
import { resetSettings } from "./settings";
import { childrenKey, mergeNodeLists, replaceNodesInList, VAULT_INDEX_KEY } from "./treeCache";
import { UnstoredRows, type Rows } from "./unstoredChanges";

/**
 * Timestamp in the past used when seeding React Query from IndexedDB so cached data renders
 * immediately while still triggering a background revalidation against Drive.
 */
export const CACHE_STALE_TIMESTAMP = 1;

export interface CachedAccount {
  key: "account";
  email: string;
  name?: string;
  /** Last seen `session.cloudSync`, so an offline start still tracks preference changes. */
  cloudSync?: boolean;
  root: DriveNode | null;
  updatedAt: number;
}

/** A note Drive reported as changed by someone else, for "Recently updated on Drive". */
export interface RecentDriveChange {
  id: string;
  name: string;
  parentId?: string;
  time: string;
}

/** The changes feed's place and what it last reported; scoped to the signed-in account. */
export interface CachedChangesState {
  key: "changes";
  startPageToken: string | null;
  recent: RecentDriveChange[];
  selfWrites: [string, number][];
  updatedAt: number;
}

/** Outcome of the last full-vault offline sync. */
export interface CachedVaultState {
  key: "vault";
  lastSyncedAt: number | null;
  total: number;
  cached: number;
  updatedAt: number;
}

/** Compiled custom CSS cached across reloads for instant boot without unstyled flash. */
export interface CachedCustomCss {
  key: "customCss";
  css: string;
  notes: string[];
  updatedAt: number;
}

/** Whole-vault index (folders, markdown notes, images) cached for offline attachment resolution. */
export interface CachedVaultIndex {
  key: "vaultIndex";
  index: VaultIndex;
  updatedAt: number;
}

/** Destination body of an S3 folder plan, exactly as sent (`{ name }` or `{ parentId }`). */
export type FolderPlanBody = { name: string } | { parentId: string };

/** The S3 folder plan a cursorless `rename_folder` / `move_folder` op sent at least once. */
export interface SentPlan {
  targetId: string;
  body: FolderPlanBody;
}

/** A destination claim an abandoned S3 folder plan left behind, waiting to be released. */
export interface ClaimRelease {
  opId: string;
  idempotencyKey: string;
  targetId: string;
  body: FolderPlanBody;
  createdAt: number;
}

interface CachedClaimReleases {
  key: "claimReleases";
  releases: ClaimRelease[];
  updatedAt: number;
}

type MetaRow =
  | CachedAccount
  | CachedChangesState
  | CachedVaultState
  | CachedCustomCss
  | CachedVaultIndex
  | CachedClaimReleases;

const ACCOUNT_SCOPED_META_KEYS = [
  "changes",
  "vault",
  "customCss",
  "vaultIndex",
  "claimReleases",
] as const;

let localCacheGeneration = 0;

/**
 * Monotonic generation token bumped on local/vault cache clears and account switches. Async
 * writers capture it before their work starts and drop the write when it changed meanwhile.
 */
export function localCacheToken(): number {
  return localCacheGeneration;
}

// Synchronous hint that IndexedDB holds non-empty custom CSS, so boot awaits the cache only
// when there is CSS to apply (no unstyled flash) and renders at once otherwise.
const CUSTOM_CSS_MARKER_KEY = "markyard:custom-css-cached";

/** Whether the last cached custom CSS was non-empty (read synchronously at boot). */
export function hasCachedCustomCssMarker(): boolean {
  try {
    return window.localStorage.getItem(CUSTOM_CSS_MARKER_KEY) === "1";
  } catch {
    return false;
  }
}

function setCustomCssMarker(present: boolean): void {
  try {
    if (present) {
      window.localStorage.setItem(CUSTOM_CSS_MARKER_KEY, "1");
    } else {
      window.localStorage.removeItem(CUSTOM_CSS_MARKER_KEY);
    }
  } catch {
    // Ignore storage errors.
  }
}

export interface CachedFolder {
  folderId: string;
  nodes: DriveNode[];
  updatedAt: number;
}

export interface CachedFile {
  fileId: string;
  text: string;
  revision: string;
  updatedAt: number;
}

/** One unsent text of a note, with the server version it was made from. */
interface PendingVersion {
  text: string;
  baseRevision: string;
  /**
   * The Drive text that `baseRevision` names, when known. Lets the sync queue tell a false
   * conflict (Drive's tag moved but its text did not, e.g. a metadata-only change) from a real one.
   */
  baseText?: string;
  seq: number;
  updatedAt: number;
  /** Stays the same however often this version is edited. Rows of older app versions have none. */
  versionId?: string;
  /** The text the version was started from, when that is not `baseText`. */
  madeFrom?: string;
}

/**
 * The unsent edit of a note. Tabs that edited the note without knowing of each other's edits each
 * have a version of it: the row itself is the first one, `rivals` are the others.
 */
export interface PendingWrite extends PendingVersion {
  fileId: string;
  rivals?: PendingVersion[];
  /** Set once tabs showed different edits, until they are merged or the row is gone. */
  diverged?: true;
}

/** Every unsent version of a note, as pending writes of their own. */
export function pendingVersions(row: PendingWrite): PendingWrite[] {
  const { rivals = [], ...first } = row;
  return [
    first,
    ...rivals.map((rival) => ({ ...rival, fileId: row.fileId, diverged: row.diverged })),
  ];
}

/**
 * The unsent version that belongs to a tab showing `ownText`. When tabs diverged and none is this
 * tab's, there is none: the other versions are not what the user sees here. Otherwise the first.
 */
export function ownPendingVersion(
  row: PendingWrite | undefined,
  ownText: string | undefined,
): PendingWrite | undefined {
  if (row === undefined) {
    return undefined;
  }
  const versions = pendingVersions(row);
  const own = versions.find((version) => version.text === ownText);
  return own ?? (row.diverged && ownText !== undefined ? undefined : versions[0]);
}

/** The row that holds `versions`, or `undefined` when none is left. */
function pendingRow(versions: PendingWrite[], diverged: boolean): PendingWrite | undefined {
  const [first, ...others] = versions.map(({ diverged: _diverged, ...version }) => version);
  if (first === undefined) {
    return undefined;
  }
  return {
    ...first,
    ...(others.length > 0 && { rivals: others.map(({ fileId: _fileId, ...rival }) => rival) }),
    ...(diverged && { diverged }),
  };
}

/**
 * `row` after `sent` was uploaded as `revision`: without that version, or with its newer edit based
 * on the upload. Versions not made from `sent` keep their base, so their upload meets a conflict.
 */
function rowAfterUpload(
  row: PendingWrite,
  sent: PendingVersion,
  revision: string,
): PendingWrite | undefined {
  const left = pendingVersions(row).flatMap((version) => {
    const isSameVersion = version.versionId === sent.versionId;
    // `seq` starts over once a row is moved to a new id, so a newer edit can have the same one.
    if (version.text === sent.text && (version.seq === sent.seq || !isSameVersion)) {
      return [];
    }
    if (!isSameVersion && (version.madeFrom ?? version.baseText) !== sent.text) {
      return [version];
    }
    const { madeFrom: _madeFrom, ...newer } = version;
    return [{ ...newer, baseRevision: revision, baseText: sent.text }];
  });
  return pendingRow(left, row.diverged === true);
}

/** The upload that created a file: its text, and the unsent edit that was, if any. */
export interface CreatedFile {
  sent: PendingWrite | undefined;
  sentText: string;
  revision: string;
}

/** `row`, stored under a file's local id, after the file was created. */
function rowAfterCreate(
  row: PendingWrite,
  { sent, sentText, revision }: CreatedFile,
): PendingWrite | undefined {
  // Without an unsent edit to send, one stored mid-POST was made from the text sent.
  return rowAfterUpload(row, sent ?? { ...row, text: sentText, seq: 0 }, revision);
}

interface PendingOpBase {
  seq?: number; // Dexie ++seq
  opId: string; // stable UUID for UI/retry/discard
  targetId: string; // `local:<uuid>` or real Drive ID
  targetName: string; // display name for SyncInspector (even after local delete)
  createdAt: number;
  updatedAt: number;
}

/** What was stored of a deleted note, to put back when the deletion is discarded. */
export interface DeletedFileSnapshot {
  text: string;
  revision: string;
  /** The edit that was waiting for upload. */
  pending?: Omit<PendingWrite, "fileId">;
}

export interface DeletedSubtreeSnapshot {
  folders: { folderId: string; nodes: DriveNode[] }[];
  files: ({ fileId: string } & DeletedFileSnapshot)[];
}

export type PendingOp =
  | (PendingOpBase & {
      kind: "create_file";
      parentId: string;
      name: string;
      initialContent: string; // fallback; flush reads latest text from db.outbox/db.files
      openExistingOnConflict?: boolean; // daily note / wikilink
      autoSuffixOnConflict?: boolean; // instant Untitled.md
    })
  | (PendingOpBase & {
      kind: "create_folder";
      parentId: string;
      name: string;
      adoptExistingOnConflict?: boolean; // ensureRootSubfolder (Daily)
    })
  | (PendingOpBase & { kind: "rename_file"; name: string; previousName: string })
  | (PendingOpBase & {
      kind: "rename_folder";
      name: string;
      previousName: string;
      /** S3 batched continuation cursor when the operation already started on the server. */
      cursor?: string;
      /** Per-operation key sent as `Idempotency-Key` on S3 plan and batch requests. */
      idempotencyKey?: string;
      /** The S3 plan this op sent while cursorless; its claim is released if the op is dropped. */
      sentPlan?: SentPlan;
    })
  | (PendingOpBase & { kind: "move_file"; parentId: string; previousParentId?: string })
  | (PendingOpBase & {
      kind: "move_folder";
      parentId: string;
      previousParentId?: string;
      /** S3 batched continuation cursor when the operation already started on the server. */
      cursor?: string;
      /** Per-operation key sent as `Idempotency-Key` on S3 plan and batch requests. */
      idempotencyKey?: string;
      /** The S3 plan this op sent while cursorless; its claim is released if the op is dropped. */
      sentPlan?: SentPlan;
    })
  | (PendingOpBase & {
      kind: "delete_file";
      previousParentId?: string;
      previousNode?: DriveNode;
      previousFile?: DeletedFileSnapshot;
    })
  | (PendingOpBase & {
      kind: "delete_folder";
      previousParentId?: string;
      previousNode?: DriveNode;
      previousSubtree?: DeletedSubtreeSnapshot;
      /** Trash only when Drive lists nothing in the folder at replay time. */
      onlyIfEmpty?: boolean;
      /**
       * Queued moves whose item is still inside this folder on the backend, or the deletes that
       * replaced them. The delete is held back while any of them is queued: it would trash the
       * item with the folder. Read it through `opsHoldingBack`.
       */
      waitsForOpIds?: string[];
      /** S3 batched continuation cursor when the operation already started on the server. */
      cursor?: string;
      /** Per-operation key sent as `Idempotency-Key` on S3 plan and batch requests. */
      idempotencyKey?: string;
    });

/** What the functions below need from the database: Dexie, or the changes it refused. */
interface CacheDb {
  meta: Rows<MetaRow, string>;
  folders: Rows<CachedFolder, string>;
  files: Rows<CachedFile, string>;
  outbox: Rows<PendingWrite, string>;
  ops: Rows<PendingOp, number>;
  transaction<T>(mode: "r" | "rw", tables: unknown, run: () => Promise<T>): PromiseLike<T>;
}

class MarkyardDB extends Dexie {
  meta!: Table<MetaRow, string>;
  folders!: EntityTable<CachedFolder, "folderId">;
  files!: EntityTable<CachedFile, "fileId">;
  outbox!: EntityTable<PendingWrite, "fileId">;
  ops!: Table<PendingOp, number>;

  constructor() {
    super("markyard");
    this.version(1).stores({
      meta: "key",
      folders: "folderId",
      files: "fileId",
    });
    this.version(2).stores({
      meta: "key",
      folders: "folderId",
      files: "fileId",
      outbox: "fileId",
    });
    this.version(3).stores({
      meta: "key",
      folders: "folderId",
      files: "fileId",
      outbox: "fileId",
      ops: "++seq, targetId, parentId",
    });
    // Earlier versions could store a note's old text under a newer revision (renaming a note that
    // was edited elsewhere). Without the revision, the text is compared with the server's again.
    this.version(4).upgrade(async (tx) => {
      await tx.table<CachedFile>("files").toCollection().modify({ revision: "" });
      await tx
        .table<PendingWrite>("outbox")
        .filter((entry) => entry.baseText !== undefined)
        .modify({ baseRevision: "" });
      // A queued deletion did not say whether the note's text was an unsent edit: upload it, after
      // comparing it with the server's, if the deletion is discarded.
      const asUnsent = (file: DeletedFileSnapshot): void => {
        file.revision = "";
        file.pending = { text: file.text, baseRevision: "", seq: 1, updatedAt: Date.now() };
      };
      await tx
        .table<PendingOp>("ops")
        .toCollection()
        .modify((op) => {
          if (op.kind === "delete_file" && op.previousFile !== undefined) {
            asUnsent(op.previousFile);
          } else if (op.kind === "delete_folder") {
            op.previousSubtree?.files.forEach(asUnsent);
          }
        });
    });
    // `updatedAt` is indexed so the stamps can be read without the notes' text.
    this.version(5).stores({ files: "fileId, updatedAt" });
  }
}

let dbInstance: MarkyardDB | null = null;
/** The last account signed in on this page: its changes kept in memory must not reach another. */
let sessionEmail: string | undefined;

function getDb(): MarkyardDB | null {
  if (typeof indexedDB === "undefined") {
    return null;
  }
  if (dbInstance === null) {
    dbInstance = new MarkyardDB();
  }
  return dbInstance;
}

/**
 * Swallows IndexedDB errors (for example private browsing quotas or blocked storage):
 * the local cache degrades gracefully without breaking online editing. For cached copies and
 * reads only: a lost pending edit or operation is lost user data, so those writes go through
 * `keep`.
 */
async function safe<T>(fn: (db: CacheDb) => PromiseLike<T>, fallback: T): Promise<T> {
  if (hasUnstoredChanges()) {
    return runOnUnstored(fn, { keepNewCopies: false });
  }
  const db = getDb();
  if (db === null) {
    return fallback;
  }
  try {
    return await fn(db as CacheDb);
  } catch {
    return fallback;
  }
}

/**
 * Runs a change to the pending edits or operations. When IndexedDB refuses it, the change is made
 * in memory instead, and every function here sees it until it can be stored.
 */
async function keep<T>(fn: (db: CacheDb) => PromiseLike<T>): Promise<T> {
  const db = getDb();
  if (!hasUnstoredChanges() && db !== null) {
    try {
      return await fn(db as CacheDb);
    } catch {
      // Refused: redo it in memory.
    }
  }
  return runOnUnstored(fn, { keepNewCopies: true });
}

function storedRows<K extends "meta" | "folders" | "files" | "outbox" | "ops">(name: K) {
  return () => (getDb() as CacheDb | null)?.[name];
}

const unstored = {
  meta: new UnstoredRows<MetaRow, string>(storedRows("meta"), "key"),
  folders: new UnstoredRows<CachedFolder, string>(storedRows("folders"), "folderId"),
  files: new UnstoredRows<CachedFile, string>(storedRows("files"), "fileId"),
  outbox: new UnstoredRows<PendingWrite, string>(storedRows("outbox"), "fileId"),
  ops: new UnstoredRows<PendingOp, number>(storedRows("ops"), "seq"),
};
const unstoredTables = Object.values(unstored);
const unstoredDb: CacheDb = { ...unstored, transaction: (_mode, _tables, run) => run() };
/** Runs the functions on `unstoredDb` one at a time, as a transaction would. */
let unstoredTurn: Promise<unknown> = Promise.resolve();

function hasUnstoredChanges(): boolean {
  return unstoredTables.some((table) => !table.isEmpty);
}

/** Told of changes to notes and pending edits kept in memory, which IndexedDB does not report. */
const unstoredNoteListeners = new Set<(ids: string[] | null) => void>();

/** The notes changed in memory, or `null` when all of them were cleared. */
function unstoredNoteIds(): string[] | null {
  const { files, outbox } = unstored;
  return files.isCleared || outbox.isCleared
    ? null
    : [...files.changedKeys(), ...outbox.changedKeys()];
}

/**
 * Without `keepNewCopies`, listings and note copies that `fn` adds are dropped when IndexedDB
 * refuses them too: they can be read again, and a background sync would pile up the whole vault.
 */
function runOnUnstored<T>(
  fn: (db: CacheDb) => PromiseLike<T>,
  { keepNewCopies }: { keepNewCopies: boolean },
): Promise<T> {
  const version = () => unstoredTables.reduce((sum, table) => sum + table.version, 0);
  const run = unstoredTurn.then(async () => {
    const before = version();
    const [folderIds, fileIds] = [unstored.folders.changedKeys(), unstored.files.changedKeys()];
    const result = await fn(unstoredDb);
    if (version() !== before) {
      const noteIds = unstoredNoteIds();
      await storeUnstoredChanges();
      if (!keepNewCopies) {
        unstored.folders.forgetRowsExcept(folderIds);
        unstored.files.forgetRowsExcept(fileIds);
      }
      unstoredNoteListeners.forEach((listener) => listener(noteIds));
    }
    return result;
  });
  unstoredTurn = run.catch(() => undefined);
  return run;
}

/** Tries to move the changes kept in memory to IndexedDB, or at least the deletions. */
async function storeUnstoredChanges(): Promise<void> {
  const db = getDb();
  const store = async (write: (table: (typeof unstoredTables)[number]) => Promise<void>) => {
    if (db === null) {
      return false;
    }
    try {
      await db.transaction("rw", [db.meta, db.folders, db.files, db.outbox, db.ops], async () => {
        for (const table of unstoredTables) {
          await write(table);
        }
      });
      return true;
    } catch {
      return false;
    }
  };
  if (await store((table) => table.store())) {
    forgetUnstoredTables();
    return;
  }
  // Full storage still accepts deletions. Without them, a reload would send work already done.
  const deletionsStored = await store((table) => table.storeDeletions());
  if (deletionsStored) {
    unstoredTables.forEach((table) => table.forgetDeletions());
  }
  if (!hasUnstoredPendingWork() && (deletionsStored || db === null)) {
    // Only cached copies are left, which can be read again.
    forgetUnstoredTables();
  }
}

function forgetUnstoredTables(): void {
  unstoredTables.forEach((table) => table.forget());
}

/** Drops the edits and operations that exist only in memory. */
export function forgetUnstoredChanges(): void {
  forgetUnstoredTables();
  unstoredTurn = unstoredTurn.then(forgetUnstoredTables);
  unstoredNoteListeners.forEach((listener) => listener(null));
}

/** Whether any pending edit or operation exists only in memory. */
export function hasUnstoredPendingWork(): boolean {
  return unstored.outbox.hasRows || unstored.ops.hasRows;
}

/** Whether the latest edit of `fileId` exists only in memory, so closing the page loses it. */
export function isPendingWriteUnstored(fileId: string): boolean {
  return unstored.outbox.hasUnstored(fileId);
}

/** Whether `op` exists only in memory, so closing the page loses it. */
export function isPendingOpUnstored(op: PendingOp): boolean {
  return op.seq !== undefined && unstored.ops.hasUnstored(op.seq);
}

export function readCachedAccount(): Promise<CachedAccount | undefined> {
  return safe(async (db) => (await db.meta.get("account")) as CachedAccount | undefined, undefined);
}

export function readChangesState(): Promise<CachedChangesState | undefined> {
  return safe(
    async (db) => (await db.meta.get("changes")) as CachedChangesState | undefined,
    undefined,
  );
}

/** Merges `patch` into the stored changes state; a no-op once the account row is gone. */
export function updateChangesState(
  patch: Partial<Omit<CachedChangesState, "key" | "updatedAt">>,
): Promise<void> {
  return safe(async (db) => {
    await db.transaction("rw", db.meta, async () => {
      if ((await db.meta.get("account")) === undefined) {
        return;
      }
      const existing = (await db.meta.get("changes")) as CachedChangesState | undefined;
      await db.meta.put({
        key: "changes",
        startPageToken: existing?.startPageToken ?? null,
        recent: existing?.recent ?? [],
        selfWrites: existing?.selfWrites ?? [],
        ...patch,
        updatedAt: Date.now(),
      });
    });
  }, undefined);
}

export function readVaultState(): Promise<CachedVaultState | undefined> {
  return safe(
    async (db) => (await db.meta.get("vault")) as CachedVaultState | undefined,
    undefined,
  );
}

export function readCachedCustomCss(): Promise<CachedCustomCss | undefined> {
  return safe(
    async (db) => (await db.meta.get("customCss")) as CachedCustomCss | undefined,
    undefined,
  );
}

export function writeCachedCustomCss(
  row: { css: string; notes: readonly string[]; updatedAt?: number },
  token: number,
): Promise<void> {
  if (token !== localCacheGeneration) {
    return Promise.resolve();
  }
  return safe(async (db) => {
    await db.transaction("rw", db.meta, async () => {
      if (token !== localCacheGeneration) {
        return;
      }
      const cached = (await db.meta.get("customCss")) as CachedCustomCss | undefined;
      if (
        cached?.css === row.css &&
        cached.notes.length === row.notes.length &&
        cached.notes.every((name, index) => name === row.notes[index])
      ) {
        return;
      }
      await db.meta.put({
        key: "customCss",
        css: row.css,
        notes: [...row.notes],
        updatedAt: row.updatedAt ?? Date.now(),
      });
    });
    if (token === localCacheGeneration) {
      setCustomCssMarker(row.css.length > 0);
    }
  }, undefined);
}

export function writeVaultState(state: Omit<CachedVaultState, "key" | "updatedAt">): Promise<void> {
  return safe(async (db) => {
    await db.transaction("rw", db.meta, async () => {
      if ((await db.meta.get("account")) === undefined) {
        return;
      }
      await db.meta.put({ key: "vault", ...state, updatedAt: Date.now() });
    });
  }, undefined);
}

export function readCachedVaultIndex(): Promise<VaultIndex | undefined> {
  return safe(async (db) => {
    const row = (await db.meta.get("vaultIndex")) as CachedVaultIndex | undefined;
    return row?.index;
  }, undefined);
}

/** Persists the raw remote vault index; a no-op once the account row is gone. */
export function writeCachedVaultIndex(index: VaultIndex): Promise<void> {
  return safe(async (db) => {
    await db.transaction("rw", db.meta, async () => {
      if ((await db.meta.get("account")) === undefined) {
        return;
      }
      await db.meta.put({ key: "vaultIndex", index, updatedAt: Date.now() });
    });
  }, undefined);
}

/** Updates the persisted vault index in place when one is cached for the active account. */
export function updateCachedVaultIndex(update: (index: VaultIndex) => VaultIndex): Promise<void> {
  return safe(async (db) => {
    await db.transaction("rw", db.meta, async () => {
      if ((await db.meta.get("account")) === undefined) {
        return;
      }
      const row = (await db.meta.get("vaultIndex")) as CachedVaultIndex | undefined;
      if (row === undefined) {
        return;
      }
      const next = update(row.index);
      if (next === row.index) {
        return;
      }
      await db.meta.put({ key: "vaultIndex", index: next, updatedAt: Date.now() });
    });
  }, undefined);
}

/** Upserts an uploaded image entry in the persisted vault index when one is cached. */
export function upsertCachedVaultIndexImage(entry: VaultImageEntry): Promise<void> {
  return updateCachedVaultIndex((index) => {
    const existing = index.images ?? [];
    return {
      ...index,
      images: [...existing.filter((img) => img.id !== entry.id), entry],
    };
  });
}

/** Removes a deleted image entry from the persisted vault index when one is cached. */
export function removeCachedVaultIndexImage(id: string): Promise<void> {
  return updateCachedVaultIndex((index) =>
    index.images === undefined
      ? index
      : {
          ...index,
          images: index.images.filter((img) => img.id !== id),
        },
  );
}

/** When each cached note was stored locally, by file id (no note text is loaded). */
export function readCachedFileStamps(): Promise<Map<string, number>> {
  return safe(async (db) => {
    const stamps = new Map<string, number>();
    await db.files.orderBy("updatedAt").eachKey((updatedAt, { primaryKey }) => {
      stamps.set(primaryKey, updatedAt as number);
    });
    return stamps;
  }, new Map());
}

export function writeCachedFolders(entries: { folderId: string; nodes: DriveNode[] }[]) {
  return safe(async (db) => {
    const now = Date.now();
    await db.folders.bulkPut(entries.map((entry) => ({ ...entry, updatedAt: now })));
  }, undefined);
}

/** Takes `node` out of every cached listing and puts it into `toFolderId`'s, when cached. */
export function moveCachedChild(node: DriveNode, toFolderId: string): Promise<void> {
  return safe(async (db) => {
    await db.transaction("rw", db.folders, async () => {
      const folders = await db.folders.toArray();
      const now = Date.now();
      for (const folder of folders) {
        const without = folder.nodes.filter((n) => n.id !== node.id);
        if (folder.folderId === toFolderId) {
          await db.folders.put({ folderId: toFolderId, nodes: [...without, node], updatedAt: now });
        } else if (without.length !== folder.nodes.length) {
          await db.folders.put({ folderId: folder.folderId, nodes: without, updatedAt: now });
        }
      }
    });
  }, undefined);
}

export function writeCachedSession(
  email: string,
  name?: string,
  cloudSync?: boolean,
): Promise<boolean> {
  const profile = {
    ...(name !== undefined && name.trim().length > 0 ? { name } : {}),
    ...(cloudSync === true ? { cloudSync } : {}),
  };
  if (sessionEmail !== undefined && sessionEmail !== email) {
    forgetUnstoredChanges();
  }
  sessionEmail = email;
  return safe(async (db) => {
    return db.transaction("rw", [db.meta, db.folders, db.files, db.outbox, db.ops], async () => {
      const existing = (await db.meta.get("account")) as CachedAccount | undefined;
      if (existing !== undefined && existing.email !== email) {
        localCacheGeneration += 1;
        setCustomCssMarker(false);
        clearCloudStateStamp();
        resetSettings();
        await db.folders.clear();
        await db.files.clear();
        await db.outbox.clear();
        await db.ops.clear();
        await db.meta.bulkDelete([...ACCOUNT_SCOPED_META_KEYS]);
        await db.meta.put({ key: "account", email, ...profile, root: null, updatedAt: Date.now() });
        return true;
      }
      await db.meta.put({
        key: "account",
        email,
        ...profile,
        root: existing?.root ?? null,
        updatedAt: Date.now(),
      });
      return false;
    });
  }, false);
}

export function writeCachedRoot(root: DriveNode): Promise<void> {
  return safe(async (db) => {
    await db.transaction("rw", db.meta, async () => {
      const existing = (await db.meta.get("account")) as CachedAccount | undefined;
      if (existing === undefined) {
        return;
      }
      await db.meta.put({ ...existing, root, updatedAt: Date.now() });
    });
  }, undefined);
}

export function readAllCachedFolders(): Promise<CachedFolder[]> {
  return safe((db) => db.folders.toArray(), []);
}

export function readCachedFolder(folderId: string): Promise<CachedFolder | undefined> {
  return safe((db) => db.folders.get(folderId), undefined);
}

export function readCachedFolderIds(): Promise<string[]> {
  return safe((db) => db.folders.toCollection().primaryKeys(), []);
}

export function readAllCachedFiles(): Promise<CachedFile[]> {
  return safe((db) => db.files.toArray(), []);
}

export function readCachedFilesByIds(fileIds: readonly string[]): Promise<CachedFile[]> {
  if (fileIds.length === 0) {
    return Promise.resolve([]);
  }
  return safe(
    async (db) =>
      (await db.files.bulkGet([...fileIds])).filter((row): row is CachedFile => row !== undefined),
    [],
  );
}

/**
 * Stores `folderId`'s listing. With a `token` from `localCacheToken()`, skips the write when the
 * local cache was cleared since the token was taken (e.g. a Drive listing finishing after sign out).
 */
export function writeCachedFolder(
  folderId: string,
  nodes: DriveNode[],
  token?: number,
): Promise<void> {
  if (token !== undefined && token !== localCacheGeneration) {
    return Promise.resolve();
  }
  return safe(async (db) => {
    await db.transaction("rw", db.folders, async () => {
      if (token !== undefined && token !== localCacheGeneration) {
        return;
      }
      await db.folders.put({ folderId, nodes, updatedAt: Date.now() });
    });
  }, undefined);
}

export function addCachedChild(folderId: string, node: DriveNode): Promise<void> {
  return safe(async (db) => {
    await db.transaction("rw", db.folders, async () => {
      const existing = await db.folders.get(folderId);
      if (existing === undefined) {
        return;
      }
      const next = [...existing.nodes.filter((n) => n.id !== node.id), node];
      await db.folders.put({ folderId, nodes: next, updatedAt: Date.now() });
    });
  }, undefined);
}

export function renameCachedChild(fileId: string, updated: DriveNode): Promise<void> {
  return safe(async (db) => {
    await db.transaction("rw", db.folders, async () => {
      const folders = await db.folders.toArray();
      const now = Date.now();
      for (const folder of folders) {
        if (folder.nodes.some((n) => n.id === fileId)) {
          await db.folders.put({
            folderId: folder.folderId,
            nodes: folder.nodes.map((n) => (n.id === fileId ? updated : n)),
            updatedAt: now,
          });
        }
      }
    });
  }, undefined);
}

export function removeCachedChild(fileId: string): Promise<void> {
  return safe(async (db) => {
    await db.transaction("rw", db.folders, async () => {
      const folders = await db.folders.toArray();
      const now = Date.now();
      for (const folder of folders) {
        if (folder.nodes.some((n) => n.id === fileId)) {
          await db.folders.put({
            folderId: folder.folderId,
            nodes: folder.nodes.filter((n) => n.id !== fileId),
            updatedAt: now,
          });
        }
      }
    });
  }, undefined);
}

export function readCachedFile(
  fileId: string,
): Promise<{ text: string; revision: string } | undefined> {
  return safe(async (db) => {
    const pending = await db.outbox.get(fileId);
    if (pending !== undefined) {
      return { text: pending.text, revision: pending.baseRevision };
    }
    const row = await db.files.get(fileId);
    return row === undefined ? undefined : { text: row.text, revision: row.revision };
  }, undefined);
}

/** The stored copy of a note as the server has it: none while a local edit waits for upload. */
export function readSyncedFile(
  fileId: string,
): Promise<{ text: string; revision: string } | undefined> {
  return safe(async (db) => {
    return await db.transaction("r", [db.files, db.outbox], async () => {
      if ((await db.outbox.get(fileId)) !== undefined) {
        return undefined;
      }
      const row = await db.files.get(fileId);
      return row === undefined ? undefined : { text: row.text, revision: row.revision };
    });
  }, undefined);
}

export function writeCachedFile(fileId: string, text: string, revision: string): Promise<void> {
  const write = async (db: CacheDb) => {
    await db.files.put({ fileId, text, revision, updatedAt: Date.now() });
  };
  // A note not uploaded yet has no other copy to read again.
  return isLocalId(fileId) ? keep(write) : safe(write, undefined);
}

/** `row` with its versions that were made from the text `baseText` moved onto `revision`. */
function rebasedRow(row: PendingWrite, revision: string, baseText: string): PendingWrite {
  const versions = pendingVersions(row).map((version) =>
    version.baseText === baseText ? { ...version, baseRevision: revision } : version,
  );
  return pendingRow(versions, row.diverged === true)!;
}

/**
 * Rebases both `files` and `outbox` for `fileId` onto `revision` after confirming Drive's current
 * text still is the `baseText` of the queued edit (e.g. a metadata-only tag bump).
 */
export function rebasePendingWrite(
  fileId: string,
  revision: string,
  baseText: string,
): Promise<void> {
  return keep(async (db) => {
    await db.transaction("rw", [db.files, db.outbox], async () => {
      const now = Date.now();
      const existingPending = await db.outbox.get(fileId);
      const existingFile = await db.files.get(fileId);
      // Of a note that tabs edited apart, `files` may have the server's copy, not the edit.
      if (existingFile !== undefined && !existingPending?.diverged) {
        await db.files.put({ ...existingFile, revision, updatedAt: now });
      }
      if (existingPending !== undefined) {
        const rebased = rebasedRow(existingPending, revision, baseText);
        await db.outbox.put({ ...rebased, updatedAt: now });
      }
    });
  });
}

/**
 * Persists freshly fetched Drive content only when no unsynced local write is pending for the file.
 * Returns the pending write if one prevented overwriting the local copy: the version of the tab that
 * shows `ownText`, and none when the only ones are of other tabs that diverged from it.
 */
export function writeCachedRemoteFile(
  fileId: string,
  text: string,
  revision: string,
  ownText?: string,
): Promise<PendingWrite | undefined> {
  return safe(async (db) => {
    return await db.transaction("rw", [db.files, db.outbox], async () => {
      const pending = await db.outbox.get(fileId);
      if (pending !== undefined) {
        // Drive's tag moved while its text still equals our base (a metadata-only change):
        // rebase the queued edit so its upload does not hit a false 412.
        if (
          revision.length > 0 &&
          pending.baseRevision !== revision &&
          pending.baseText !== undefined &&
          pending.baseText === text
        ) {
          const rebased = rebasedRow(pending, revision, text);
          await db.outbox.put(rebased);
          return ownPendingVersion(rebased, ownText);
        }
        return ownPendingVersion(pending, ownText);
      }
      await db.files.put({ fileId, text, revision, updatedAt: Date.now() });
      return undefined;
    });
  }, undefined);
}

/**
 * Removes a cached file from `files` only when no unsynced local write is pending for it.
 * Returns the pending write if one prevented deletion.
 */
export function deleteCachedRemoteFile(fileId: string): Promise<PendingWrite | undefined> {
  return keep(async (db) => {
    return await db.transaction("rw", [db.files, db.outbox], async () => {
      const pending = await db.outbox.get(fileId);
      if (pending !== undefined) {
        return pending;
      }
      await db.files.delete(fileId);
      return undefined;
    });
  });
}

export function deleteCachedFile(fileId: string): Promise<void> {
  return keep(async (db) => {
    await db.transaction("rw", [db.files, db.outbox], async () => {
      await db.files.delete(fileId);
      await db.outbox.delete(fileId);
    });
  });
}

/**
 * Walks cached folder listings in IndexedDB starting from `rootFolderId` (and any `knownFolderIds`),
 * deletes the entire subtree's folders, cached files, and pending outbox entries atomically, and
 * returns all deleted folder and file ids.
 */
export function deleteCachedSubtree(
  rootFolderId: string,
  knownFolderIds: readonly string[] = [],
  knownFileIds: readonly string[] = [],
): Promise<{ folderIds: string[]; fileIds: string[] }> {
  return keep(async (db) => {
    return await db.transaction("rw", [db.folders, db.files, db.outbox], async () => {
      const cachedFolders = await db.folders.toArray();
      const byFolder = new Map<string, DriveNode[]>();
      for (const folder of cachedFolders) {
        byFolder.set(folder.folderId, folder.nodes);
      }

      const folderSet = new Set<string>();
      const fileSet = new Set<string>(knownFileIds);

      const walk = (id: string) => {
        if (folderSet.has(id)) {
          return;
        }
        folderSet.add(id);
        const nodes = byFolder.get(id);
        if (nodes === undefined) {
          return;
        }
        for (const child of nodes) {
          if (child.kind === "folder") {
            walk(child.id);
          } else {
            fileSet.add(child.id);
          }
        }
      };

      walk(rootFolderId);
      for (const id of knownFolderIds) {
        walk(id);
      }

      const folderIds = Array.from(folderSet);
      const fileIds = Array.from(fileSet);
      if (folderIds.length > 0) {
        await db.folders.bulkDelete(folderIds);
      }
      if (fileIds.length > 0) {
        await db.files.bulkDelete(fileIds);
        await db.outbox.bulkDelete(fileIds);
      }
      return { folderIds, fileIds };
    });
  });
}

export function readPendingWrite(fileId: string): Promise<PendingWrite | undefined> {
  return safe((db) => db.outbox.get(fileId), undefined);
}

export function readAllPendingWrites(): Promise<PendingWrite[]> {
  return safe((db) => db.outbox.toArray(), []);
}

export function readPendingWritesByIds(fileIds: readonly string[]): Promise<PendingWrite[]> {
  if (fileIds.length === 0) {
    return Promise.resolve([]);
  }
  return safe(
    async (db) =>
      (await db.outbox.bulkGet([...fileIds])).filter(
        (row): row is PendingWrite => row !== undefined,
      ),
    [],
  );
}

export interface UpsertPendingOptions {
  /**
   * The text the edit was made from. An unsent edit with another text comes from a tab this one
   * knows nothing about: both are kept. Without it, the edit replaces the first version.
   */
  knownText?: string;
  /** The text of another tab's version that this edit merges, and so replaces too. */
  mergedText?: string;
}

/**
 * Persists a local edit immediately into both `files` and `outbox`, coalescing repeated writes
 * to the same file while keeping its original Drive `baseRevision` until Drive acknowledges a sync.
 */
export function upsertPendingWrite(
  fileId: string,
  text: string,
  baseRevision: string,
  baseText?: string,
  { knownText, mergedText }: UpsertPendingOptions = {},
): Promise<PendingWrite> {
  return keep(async (db) => {
    return await db.transaction("rw", [db.files, db.outbox], async () => {
      const row = await db.outbox.get(fileId);
      const stored = row === undefined ? [] : pendingVersions(row);
      const versions = stored.filter(
        (version) => version.text !== mergedText || version.text === knownText,
      );
      const existing =
        knownText === undefined
          ? versions[0]
          : (versions.find((version) => version.text === knownText) ??
            versions.find((version) => version.text === text));
      const seq = Math.max(0, ...stored.map((version) => version.seq)) + 1;
      const updatedAt = Date.now();
      const entry: PendingWrite =
        existing !== undefined
          ? { ...existing, text, seq, updatedAt }
          : {
              fileId,
              text,
              baseRevision,
              baseText,
              seq,
              updatedAt,
              versionId: makeOpId(),
              ...(knownText !== baseText && { madeFrom: knownText }),
            };
      // Another version with this very text has nothing more to say.
      const next = versions.flatMap((version) =>
        version === existing ? [entry] : version.text === text ? [] : [version],
      );
      if (existing === undefined) {
        next.push(entry);
      }
      const diverged = next.length > 1 || (row?.diverged === true && mergedText === undefined);
      await db.outbox.put(pendingRow(next, diverged)!);
      if (!diverged) {
        await db.files.put({ fileId, text, revision: entry.baseRevision, updatedAt });
      }
      return entry;
    });
  });
}

/**
 * Marks a Drive sync of `sent` as complete, and answers what is left to send. If a newer edit
 * arrived while the PUT was in flight, chains `newRevision` onto that newer outbox entry.
 */
export function completePendingWrite(
  sent: PendingWrite,
  newRevision: string,
): Promise<PendingWrite | null> {
  return keep(async (db) => {
    return await db.transaction("rw", [db.files, db.outbox], async () => {
      const { fileId } = sent;
      const current = await db.outbox.get(fileId);
      const next = current && rowAfterUpload(current, sent, newRevision);
      if (next === undefined) {
        await db.outbox.delete(fileId);
      } else {
        await db.outbox.put(next);
      }
      const text = next !== undefined && !next.diverged ? next.text : sent.text;
      await db.files.put({ fileId, text, revision: newRevision, updatedAt: Date.now() });
      return next ?? null;
    });
  });
}

export function deletePendingWrite(fileId: string): Promise<void> {
  return keep(async (db) => {
    await db.outbox.delete(fileId);
  });
}

/**
 * Deletes the versions with one of `texts` from `row`. Answers the row left with the others, which
 * are of other tabs: the one that shows none of them is offered to merge them.
 */
async function deleteVersions(
  db: CacheDb,
  row: PendingWrite,
  texts: readonly string[],
): Promise<PendingWrite | undefined> {
  const others = pendingVersions(row).filter((version) => !texts.includes(version.text));
  const left = pendingRow(others, true);
  if (left === undefined) {
    await db.outbox.delete(row.fileId);
  } else {
    await db.outbox.put(left);
  }
  return left;
}

/**
 * Drops the unsent edit of a tab, which has one of `ownTexts`, and stores the server's copy it
 * takes. An edit with another text stays: this tab does not show it, so the user did not mean to
 * drop it.
 */
export function replacePendingWrite(
  fileId: string,
  ownTexts: readonly string[],
  remote: { text: string; revision: string } | undefined,
): Promise<void> {
  return keep(async (db) => {
    await db.transaction("rw", [db.files, db.outbox], async () => {
      const row = await db.outbox.get(fileId);
      if (row !== undefined) {
        await deleteVersions(db, row, ownTexts.length === 0 ? [row.text] : ownTexts);
      }
      if (remote !== undefined) {
        await db.files.put({ fileId, ...remote, updatedAt: Date.now() });
      }
    });
  });
}

/**
 * Deletes a pending write from `outbox` and reverts `files` back to its `baseText`/`baseRevision`
 * (or deletes the cached file row when no `baseText` was recorded). Only the version with one of
 * `ownTexts` goes, or the first without any: an edit another tab made stays, and the note reverts
 * to it.
 */
export function discardPendingWrite(
  fileId: string,
  ownTexts: readonly string[] = [],
): Promise<{
  reverted: { text: string; revision: string } | null;
  hadPending: boolean;
  /** Set when `reverted` is an unsent edit too, made in another tab. */
  stillPending?: true;
}> {
  return keep(async (db) => {
    return await db.transaction("rw", [db.files, db.outbox], async () => {
      const row = await db.outbox.get(fileId);
      if (row === undefined) {
        return { reverted: null, hadPending: false };
      }
      const own = pendingVersions(row).find(
        (version) => ownTexts.length === 0 || ownTexts.includes(version.text),
      );
      const left = own === undefined ? row : await deleteVersions(db, row, [own.text, ...ownTexts]);
      if (left !== undefined) {
        const reverted = { text: left.text, revision: left.baseRevision };
        return { reverted, hadPending: true, stillPending: true };
      }
      if (own?.baseText !== undefined) {
        const reverted = { text: own.baseText, revision: own.baseRevision };
        await db.files.put({ fileId, ...reverted, updatedAt: Date.now() });
        return { reverted, hadPending: true };
      }
      await db.files.delete(fileId);
      return { reverted: null, hadPending: true };
    });
  });
}

/**
 * Forgets the current vault's cached folders, notes, pending edits and Drive cursors while keeping
 * the signed-in account (vault switch). The cloud state stamp goes too, so the new vault adopts the
 * cloud's state.
 */
export function clearVaultCache(): Promise<void> {
  localCacheGeneration += 1;
  forgetUnstoredChanges();
  setCustomCssMarker(false);
  clearCloudStateStamp();
  return safe(async (db) => {
    await db.transaction("rw", [db.meta, db.folders, db.files, db.outbox, db.ops], async () => {
      await db.folders.clear();
      await db.files.clear();
      await db.outbox.clear();
      await db.ops.clear();
      await db.meta.bulkDelete([...ACCOUNT_SCOPED_META_KEYS]);
      const existing = (await db.meta.get("account")) as CachedAccount | undefined;
      if (existing !== undefined) {
        await db.meta.put({ ...existing, root: null, updatedAt: Date.now() });
      }
    });
  }, undefined);
}

/** The part of `clearLocalCache` that is not in IndexedDB: what this page and `localStorage` hold. */
function clearOutsideDatabase(): void {
  localCacheGeneration += 1;
  forgetUnstoredChanges();
  setCustomCssMarker(false);
  clearCloudStateStamp();
}

/** `clearLocalCache`, without creating the database for a test that never used it. */
export async function resetLocalCacheForTests(): Promise<void> {
  if ((await indexedDB.databases()).length > 0) {
    await clearLocalCache();
  } else {
    clearOutsideDatabase();
  }
}

/** Empties the local note cache, and deletes the attachment images cached on this device. */
export function clearLocalCache(): Promise<void> {
  clearOutsideDatabase();
  void clearCachedImages();
  return safe(async (db) => {
    await db.transaction("rw", [db.meta, db.folders, db.files, db.outbox, db.ops], async () => {
      await db.meta.clear();
      await db.folders.clear();
      await db.files.clear();
      await db.outbox.clear();
      await db.ops.clear();
    });
  }, undefined);
}

/** Whether IndexedDB currently holds any unsynced edits (`outbox`) or structural operations (`ops`). */
export function hasPersistedPendingWork(): Promise<boolean> {
  return safe(async (db) => (await db.outbox.count()) + (await db.ops.count()) > 0, false);
}

/** Notes and pending edits stored on this device, by note id. */
export interface StoredNotes {
  files: Map<string, CachedFile>;
  pending: Map<string, PendingWrite>;
}

/** Reads the stored notes `ids`, or all of them; `undefined` when the read failed. */
export function readStoredNotes(ids?: readonly string[]): Promise<StoredNotes | undefined> {
  return safe(async (db) => {
    // One transaction: a note's text without its pending edit would pass for the latest text.
    const [files, pending] = await db.transaction("r", [db.files, db.outbox], () =>
      Promise.all(
        ids === undefined
          ? [db.files.toArray(), db.outbox.toArray()]
          : [db.files.bulkGet([...ids]), db.outbox.bulkGet([...ids])],
      ),
    );
    return {
      files: new Map(files.flatMap((file) => (file ? [[file.fileId, file]] : []))),
      pending: new Map(pending.flatMap((write) => (write ? [[write.fileId, write]] : []))),
    };
  }, undefined);
}

/**
 * Calls `onChange` after a write to the stored notes or pending edits, in this tab or another one,
 * with the ids written, or `null` when it may have touched any of them (a clear, a large write).
 */
export function onStoredNotesChange(onChange: (ids: string[] | null) => void): () => void {
  const listener = (parts: ObservabilitySet) => {
    // The page came back from the back/forward cache, where it heard nothing of other tabs.
    if (parts.all !== undefined) {
      onChange(null);
      return;
    }
    const ids: string[] = [];
    for (const table of ["files", "outbox"]) {
      const written = parts[`idb://markyard/${table}/`];
      if (written === undefined) {
        continue;
      }
      for (const { from, to } of new RangeSet().add(written)) {
        if (typeof from !== "string" || from !== to) {
          onChange(null);
          return;
        }
        ids.push(from);
      }
    }
    if (ids.length > 0) {
      onChange(ids);
    }
  };
  Dexie.on.storagemutated.subscribe(listener);
  unstoredNoteListeners.add(onChange);
  return () => {
    Dexie.on.storagemutated.unsubscribe(listener);
    unstoredNoteListeners.delete(onChange);
  };
}

/** Reads every persisted structural operation in strict FIFO `++seq` order. */
export function readAllPendingOps(): Promise<PendingOp[]> {
  return safe((db) => db.ops.orderBy("seq").toArray(), []);
}

/** Reads a single persisted structural operation by its stable `opId`. */
export function readPendingOp(opId: string): Promise<PendingOp | undefined> {
  return safe(async (db) => {
    const all = await db.ops.orderBy("seq").toArray();
    return all.find((op) => op.opId === opId);
  }, undefined);
}

/** Persists an in-flight folder op checkpoint so a reload mid-operation resumes from its cursor. */
export function putPendingOp(op: PendingOp): Promise<PendingOp[]> {
  return keep(async (db) => {
    return await db.transaction("rw", db.ops, async () => {
      await db.ops.add(op);
      return await db.ops.orderBy("seq").toArray();
    });
  });
}

/** Deletes a persisted structural operation by its stable `opId`, and answers the others. */
export function deletePendingOp(opId: string): Promise<PendingOp[]> {
  return keep(async (db) => {
    return await db.transaction("rw", db.ops, async () => {
      const all = await db.ops.orderBy("seq").toArray();
      const target = all.find((op) => op.opId === opId);
      if (target?.seq !== undefined) {
        await db.ops.delete(target.seq);
      }
      return all.filter((op) => op !== target);
    });
  });
}

/** Adds `patch` to the queued folder op `opId`, if it is one of `kinds`, and answers all ops. */
function patchFolderOp(
  opId: string,
  kinds: readonly PendingOp["kind"][],
  patch: { cursor: string } | { sentPlan: SentPlan },
): Promise<PendingOp[]> {
  return keep(async (db) => {
    return await db.transaction("rw", db.ops, async () => {
      const all = await db.ops.orderBy("seq").toArray();
      const at = all.findIndex((op) => op.opId === opId);
      if (at !== -1 && kinds.includes(all[at].kind)) {
        all[at] = { ...all[at], ...patch, updatedAt: Date.now() } as PendingOp;
        await db.ops.put(all[at]);
      }
      return all;
    });
  });
}

/** Saves the latest S3 continuation cursor onto a queued folder op so replay resumes safely. */
export function updatePendingOpCursor(opId: string, cursor: string): Promise<PendingOp[]> {
  return patchFolderOp(opId, ["rename_folder", "move_folder", "delete_folder"], { cursor });
}

/** Whether `op` still heads for the destination `plan` names (same target, same body). */
export function opHeadsFor(
  op: PendingOp,
  plan: { targetId: string; body: FolderPlanBody },
): boolean {
  if (op.targetId !== plan.targetId) {
    return false;
  }
  if ("name" in plan.body) {
    return op.kind === "rename_folder" && op.name === plan.body.name;
  }
  return op.kind === "move_folder" && op.parentId === plan.body.parentId;
}

type ReleaseIdentity = Pick<ClaimRelease, "opId" | "targetId" | "body">;

function sameRelease(a: ReleaseIdentity, b: ReleaseIdentity): boolean {
  return (
    a.opId === b.opId &&
    a.targetId === b.targetId &&
    JSON.stringify(a.body) === JSON.stringify(b.body)
  );
}

/**
 * Compares the ops before and after a transaction: every cursorless op that had sent its plan
 * and is now gone or heads elsewhere leaves a claim release, persisted in the `claimReleases`
 * meta row. A surviving retargeted op loses its stale `sentPlan`. Runs inside a `rw` transaction
 * that includes `db.ops` and `db.meta`.
 */
async function recordClaimReleasesInTx(
  db: CacheDb,
  before: readonly PendingOp[],
  now: number,
): Promise<ClaimRelease[]> {
  const after = await db.ops.orderBy("seq").toArray();
  const added: ClaimRelease[] = [];
  for (const prev of before) {
    if (
      (prev.kind !== "rename_folder" && prev.kind !== "move_folder") ||
      prev.sentPlan === undefined ||
      prev.cursor !== undefined
    ) {
      continue;
    }
    const next = after.find((o) => o.opId === prev.opId);
    if (next !== undefined && opHeadsFor(next, prev.sentPlan)) {
      continue;
    }
    added.push({
      opId: prev.opId,
      idempotencyKey: prev.idempotencyKey ?? prev.opId,
      targetId: prev.sentPlan.targetId,
      body: prev.sentPlan.body,
      createdAt: now,
    });
    if (
      next !== undefined &&
      next.seq !== undefined &&
      (next.kind === "rename_folder" || next.kind === "move_folder")
    ) {
      const { sentPlan: _stale, ...rest } = next;
      await db.ops.put(rest);
    }
  }
  if (added.length > 0) {
    const row = await db.meta.get("claimReleases");
    const existing = row?.key === "claimReleases" ? row.releases : [];
    const merged = [...existing];
    for (const release of added) {
      if (!merged.some((r) => sameRelease(r, release))) {
        merged.push(release);
      }
    }
    await db.meta.put({ key: "claimReleases", releases: merged, updatedAt: now });
  }
  return added;
}

/** Records the S3 plan a cursorless folder op is about to send, so dropping it releases the claim. */
export function markPendingOpPlanSent(opId: string, sentPlan: SentPlan): Promise<PendingOp[]> {
  return patchFolderOp(opId, ["rename_folder", "move_folder"], { sentPlan });
}

/** Reads the persisted claim releases still waiting to be sent. */
export function readClaimReleases(): Promise<ClaimRelease[]> {
  return safe(async (db) => {
    const row = await db.meta.get("claimReleases");
    return row?.key === "claimReleases" ? row.releases : [];
  }, []);
}

/**
 * Whether one claim release (matched by op, target and body) is still persisted. An unreadable
 * store answers false, so the caller skips the release, as `readClaimReleases` answers [].
 */
export function hasClaimRelease(release: ReleaseIdentity): Promise<boolean> {
  return safe(async (db) => {
    const row = await db.meta.get("claimReleases");
    return row?.key === "claimReleases" && row.releases.some((r) => sameRelease(r, release));
  }, false);
}

/** Removes one persisted claim release (matched by op, target and body). */
export function removeClaimRelease(release: ReleaseIdentity): Promise<void> {
  return safe(async (db) => {
    await db.transaction("rw", db.meta, async () => {
      const row = await db.meta.get("claimReleases");
      if (row?.key !== "claimReleases") {
        return;
      }
      const releases = row.releases.filter((r) => !sameRelease(r, release));
      if (releases.length === 0) {
        await db.meta.delete("claimReleases");
      } else {
        await db.meta.put({ key: "claimReleases", releases, updatedAt: Date.now() });
      }
    });
  }, undefined);
}

export interface EnqueueOrCoalesceOptions {
  /** Never mutate or fold into the op currently executing over HTTP. */
  inFlightOpId?: string | null;
  /** Additional descendant folder ids known from React Query (for `delete_folder`). */
  knownDescendantFolderIds?: readonly string[];
  /** Additional descendant file ids known from React Query (for `delete_folder`). */
  knownDescendantFileIds?: readonly string[];
}

export interface EnqueueOrCoalesceResult {
  /** All remaining pending ops in strict FIFO `seq` order after the transaction. */
  ops: PendingOp[];
  /** The inserted or updated op, or `null` when coalescing cancelled the op out (0 network calls). */
  activeOp: PendingOp | null;
  /** Op ids that were removed/cancelled during coalescing. */
  cancelledOpIds: string[];
  /** Unsynced `local:` file ids cancelled by a delete. */
  cancelledLocalFileIds: string[];
  /** Unsynced `local:` folder ids cancelled by a delete. */
  cancelledLocalFolderIds: string[];
  /** All file ids deleted from local storage by a `delete_file` / `delete_folder`. */
  deletedFileIds: string[];
  /** All folder ids deleted from local storage by a `delete_folder`. */
  deletedFolderIds: string[];
  /** New `delete_file` / `delete_folder` ops emitted for real items inside a deleted subtree. */
  emittedDeleteOps: PendingOp[];
  /** Claims of sent S3 plans this enqueue cancelled or retargeted, now persisted for release. */
  claimReleases: ClaimRelease[];
}

function opHasParentId(
  op: PendingOp,
): op is Extract<
  PendingOp,
  { kind: "create_file" | "create_folder" | "move_file" | "move_folder" }
> {
  return (
    op.kind === "create_file" ||
    op.kind === "create_folder" ||
    op.kind === "move_file" ||
    op.kind === "move_folder"
  );
}

/**
 * Op ids of the queued ops that put an item in `folderId`, take one out, or delete one there, at any
 * depth. An item can have several parents here: each place that a queued op moves it from or to.
 * `localParents` holds the parents known locally, which may disagree when a listing is out of date.
 */
function opsMovingThrough(
  folderId: string,
  ops: readonly PendingOp[],
  localParents: Iterable<readonly [id: string, parentId: string]>,
): string[] {
  const parents = new Map<string, Set<string>>();
  const addParent = (id: string, parentId: string | undefined) => {
    if (parentId !== undefined) {
      parents.set(id, (parents.get(id) ?? new Set()).add(parentId));
    }
  };
  const placesOf = (o: PendingOp) => [
    "parentId" in o ? o.parentId : undefined,
    "previousParentId" in o ? o.previousParentId : undefined,
  ];
  for (const [id, parentId] of localParents) {
    addParent(id, parentId);
  }
  for (const o of ops) {
    for (const place of placesOf(o)) {
      addParent(o.targetId, place);
    }
    for (const folder of o.kind === "delete_folder" ? (o.previousSubtree?.folders ?? []) : []) {
      for (const child of folder.nodes) {
        addParent(child.id, folder.folderId);
      }
    }
  }
  const isInside = (start: string): boolean => {
    const reached = new Set([start]);
    for (const id of reached) {
      if (id === folderId) {
        return true;
      }
      for (const parentId of parents.get(id) ?? []) {
        reached.add(parentId);
      }
    }
    return false;
  };
  return ops
    .filter(
      (o) =>
        !("onlyIfEmpty" in o && o.onlyIfEmpty === true) &&
        // A move with no recorded source could come from anywhere.
        (((o.kind === "move_file" || o.kind === "move_folder") &&
          o.previousParentId === undefined) ||
          placesOf(o).some((place) => place !== undefined && isInside(place))),
    )
    .map((o) => o.opId);
}

/**
 * Ids of the queued ops that must be sent before `op`. Only a folder delete waits, and not one
 * that runs only on an empty folder: that one checks the backend itself.
 */
export function opsHoldingBack(op: PendingOp, ops: readonly PendingOp[]): string[] {
  if (op.kind !== "delete_folder" || op.onlyIfEmpty === true) {
    return [];
  }
  if (op.waitsForOpIds !== undefined) {
    const recorded = op.waitsForOpIds;
    return ops.filter((o) => recorded.includes(o.opId)).map((o) => o.opId);
  }
  // Queued by an earlier version, which recorded nothing and could queue the move after the delete.
  const moves = ops.filter(
    (o) =>
      (o.kind === "move_file" || o.kind === "move_folder") &&
      (o.previousParentId !== undefined || (o.seq ?? 0) < (op.seq ?? 0)),
  );
  return opsMovingThrough(op.targetId, [...moves, op], []).filter((id) => id !== op.opId);
}

/**
 * Whether a folder delete in `ops` still holds `name` on the backend, in `parentId` or, when the
 * parent is unknown, in any folder.
 */
export function holdsFolderName(
  ops: readonly PendingOp[],
  parentId: string | undefined,
  name: string,
): boolean {
  return ops.some(
    (o) =>
      o.kind === "delete_folder" &&
      o.previousParentId !== undefined &&
      (parentId === undefined || o.previousParentId === parentId) &&
      (o.previousNode?.name ?? o.targetName).toLowerCase() === name.toLowerCase(),
  );
}

/**
 * Whether an op queued after `op`, on an item outside `deletedIds`, may need `op` to be sent first:
 * a folder delete that waits for it, or an op that reuses the name or place it frees.
 */
function isNeededLater(
  op: PendingOp,
  ops: readonly PendingOp[],
  deletedIds: ReadonlySet<string>,
): boolean {
  return ops.some(
    (o) => (o.seq ?? 0) > (op.seq ?? 0) && o.kind !== "delete_file" && !deletedIds.has(o.targetId),
  );
}

function parentCreatedAfter(all: readonly PendingOp[], parentId: string, seq: number): boolean {
  return all.some(
    (o) => o.kind === "create_folder" && o.targetId === parentId && (o.seq ?? 0) > seq,
  );
}

function hasChildOpsAfter(all: readonly PendingOp[], folderId: string, seq: number): boolean {
  return all.some((o) => (o.seq ?? 0) > seq && opHasParentId(o) && o.parentId === folderId);
}

function hasInterveningNameClash(
  all: readonly PendingOp[],
  afterSeq: number,
  targetParentId: string,
  targetName: string,
  selfTargetId: string,
): boolean {
  const lower = targetName.toLowerCase();
  for (const o of all) {
    if ((o.seq ?? 0) <= afterSeq || o.targetId === selfTargetId) {
      continue;
    }
    if (opHasParentId(o) && o.parentId === targetParentId) {
      const opName = o.kind === "create_file" || o.kind === "create_folder" ? o.name : o.targetName;
      if (opName.toLowerCase() === lower) {
        return true;
      }
    }
    if (
      (o.kind === "rename_file" || o.kind === "rename_folder") &&
      o.name.toLowerCase() === lower
    ) {
      return true;
    }
  }
  return false;
}

async function removeIdsFromDbFolders(
  db: CacheDb,
  removeIds: ReadonlySet<string>,
  now: number,
): Promise<void> {
  if (removeIds.size === 0) {
    return;
  }
  const folders = await db.folders.toArray();
  for (const folder of folders) {
    const filtered = folder.nodes.filter((n) => !removeIds.has(n.id));
    if (filtered.length !== folder.nodes.length) {
      await db.folders.put({ folderId: folder.folderId, nodes: filtered, updatedAt: now });
    }
  }
}

async function readFileSnapshotInTx(
  db: CacheDb,
  fileId: string,
): Promise<DeletedFileSnapshot | undefined> {
  const outbox = await db.outbox.get(fileId);
  if (outbox !== undefined) {
    const { fileId: _fileId, ...pending } = outbox;
    return { text: outbox.text, revision: outbox.baseRevision, pending };
  }
  const file = await db.files.get(fileId);
  return file === undefined ? undefined : { text: file.text, revision: file.revision };
}

async function restoreFileSnapshotInTx(
  db: CacheDb,
  fileId: string,
  { text, revision, pending }: DeletedFileSnapshot,
  now: number,
): Promise<void> {
  await db.files.put({ fileId, text, revision, updatedAt: now });
  if (pending !== undefined) {
    await db.outbox.put({ ...pending, fileId });
  }
}

async function readSubtreeSnapshotInTx(
  db: CacheDb,
  folderIds: readonly string[],
  fileIds: readonly string[],
): Promise<DeletedSubtreeSnapshot> {
  const folders: { folderId: string; nodes: DriveNode[] }[] = [];
  for (const fid of folderIds) {
    const row = await db.folders.get(fid);
    if (row !== undefined) {
      folders.push({ folderId: row.folderId, nodes: row.nodes });
    }
  }
  const files: DeletedSubtreeSnapshot["files"] = [];
  for (const fileId of fileIds) {
    const snap = await readFileSnapshotInTx(db, fileId);
    if (snap !== undefined) {
      files.push({ fileId, ...snap });
    }
  }
  return { folders, files };
}

/**
 * Enqueues a structural operation into `db.ops`, coalescing or cancelling against existing
 * mutable queued operations inside a single Dexie `rw` transaction.
 */
export function enqueueOrCoalesceOp(
  incoming: PendingOp,
  options?: EnqueueOrCoalesceOptions,
): Promise<EnqueueOrCoalesceResult> {
  return keep(async (db) => {
    return await db.transaction(
      "rw",
      [db.meta, db.folders, db.files, db.outbox, db.ops],
      async () => {
        const inFlightOpId = options?.inFlightOpId ?? null;
        const isMutable = (o: PendingOp) =>
          o.opId !== inFlightOpId && !("cursor" in o && o.cursor !== undefined);
        const now = incoming.updatedAt;
        const all = await db.ops.orderBy("seq").toArray();

        const cancelledOpIds: string[] = [];
        const cancelledLocalFileIds: string[] = [];
        const cancelledLocalFolderIds: string[] = [];
        const deletedFileIds: string[] = [];
        const deletedFolderIds: string[] = [];
        const emittedDeleteOps: PendingOp[] = [];
        let activeOp: PendingOp | null = null;

        // Index of the last in-flight op for `targetId`, if any; mutable ops before it cannot be folded.
        const lastInFlightSeqFor = (targetId: string): number => {
          if (inFlightOpId === null) {
            return -1;
          }
          const hit = all.find((o) => o.opId === inFlightOpId && o.targetId === targetId);
          return hit?.seq ?? -1;
        };

        /**
         * Whether changing the queued `op` in place would make it take a folder name before the
         * delete that frees it, queued later. The change then needs an op of its own.
         */
        const takesNameTooEarly = (op: PendingOp, parentId: string | undefined, name: string) =>
          op.kind.endsWith("_folder") &&
          holdsFolderName(
            all.filter((o) => (o.seq ?? 0) > (op.seq ?? 0)),
            parentId,
            name,
          );

        const cancelOps = async (ops: readonly PendingOp[]): Promise<void> => {
          for (const op of ops) {
            if (op.seq !== undefined) {
              await db.ops.delete(op.seq);
              cancelledOpIds.push(op.opId);
            }
          }
        };

        const addOp = async (opToAdd: PendingOp): Promise<PendingOp> => {
          const { seq: _ignored, ...withoutSeq } = opToAdd;
          const seq = await db.ops.add(withoutSeq as PendingOp);
          return { ...(withoutSeq as PendingOp), seq };
        };

        if (incoming.kind === "create_file" || incoming.kind === "create_folder") {
          activeOp = await addOp(incoming);
        } else if (incoming.kind === "rename_file" || incoming.kind === "rename_folder") {
          const createKind = incoming.kind === "rename_file" ? "create_file" : "create_folder";
          const barrier = lastInFlightSeqFor(incoming.targetId);
          const mutableCreate = all.find(
            (o): o is Extract<PendingOp, { kind: "create_file" | "create_folder" }> =>
              o.kind === createKind &&
              o.targetId === incoming.targetId &&
              isMutable(o) &&
              (o.seq ?? 0) > barrier,
          );
          const mutableRenames = all.filter(
            (o): o is Extract<PendingOp, { kind: "rename_file" | "rename_folder" }> =>
              o.kind === incoming.kind &&
              o.targetId === incoming.targetId &&
              isMutable(o) &&
              (o.seq ?? 0) > barrier,
          );
          const existing = mutableRenames[mutableRenames.length - 1];
          if (
            mutableCreate !== undefined &&
            mutableCreate.seq !== undefined &&
            !takesNameTooEarly(mutableCreate, undefined, incoming.name)
          ) {
            await cancelOps(mutableRenames);
            const updated: PendingOp =
              mutableCreate.kind === "create_file"
                ? {
                    ...mutableCreate,
                    name: incoming.name,
                    targetName: incoming.name,
                    autoSuffixOnConflict: false,
                    updatedAt: now,
                  }
                : {
                    ...mutableCreate,
                    name: incoming.name,
                    targetName: incoming.name,
                    updatedAt: now,
                  };
            await db.ops.put(updated);
            // Keep `targetName` fresh on any subsequent mutable ops for the same item.
            for (const other of all) {
              if (
                other.seq !== undefined &&
                other.seq > mutableCreate.seq &&
                other.targetId === incoming.targetId &&
                other.kind !== incoming.kind &&
                isMutable(other)
              ) {
                await db.ops.put({ ...other, targetName: incoming.name, updatedAt: now });
              }
            }
            activeOp = updated;
          } else {
            if (existing !== undefined && existing.seq !== undefined) {
              if (incoming.name === existing.previousName) {
                await db.ops.delete(existing.seq);
                cancelledOpIds.push(existing.opId);
                activeOp = null;
              } else if (takesNameTooEarly(existing, undefined, incoming.name)) {
                activeOp = await addOp(incoming);
              } else {
                const updated: PendingOp = {
                  ...existing,
                  name: incoming.name,
                  targetName: incoming.name,
                  updatedAt: now,
                };
                await db.ops.put(updated);
                activeOp = updated;
              }
            } else {
              activeOp = await addOp(incoming);
            }
            // Keep `targetName` fresh on any subsequent mutable ops (e.g. move) for the same item.
            for (const other of all) {
              if (
                other.seq !== undefined &&
                other.seq > barrier &&
                other.targetId === incoming.targetId &&
                other.kind !== incoming.kind &&
                isMutable(other)
              ) {
                await db.ops.put({ ...other, targetName: incoming.name, updatedAt: now });
              }
            }
          }
        } else if (incoming.kind === "move_file" || incoming.kind === "move_folder") {
          const createKind = incoming.kind === "move_file" ? "create_file" : "create_folder";
          const barrier = lastInFlightSeqFor(incoming.targetId);
          const mutableCreate = all.find(
            (o): o is Extract<PendingOp, { kind: "create_file" | "create_folder" }> =>
              o.kind === createKind &&
              o.targetId === incoming.targetId &&
              isMutable(o) &&
              (o.seq ?? 0) > barrier,
          );
          const mutableMoves = all.filter(
            (o): o is Extract<PendingOp, { kind: "move_file" | "move_folder" }> =>
              o.kind === incoming.kind &&
              o.targetId === incoming.targetId &&
              isMutable(o) &&
              (o.seq ?? 0) > barrier,
          );
          const existing = mutableMoves[mutableMoves.length - 1];
          const parentAfterCreate =
            mutableCreate?.seq !== undefined &&
            parentCreatedAfter(all, incoming.parentId, mutableCreate.seq);
          // A rename kept apart from the create, or a name still held, keeps the move apart too.
          const createKeepsPlace =
            mutableCreate !== undefined &&
            (takesNameTooEarly(mutableCreate, incoming.parentId, incoming.targetName) ||
              all.some((o) => o.kind === "rename_folder" && o.targetId === incoming.targetId));
          if (
            mutableCreate !== undefined &&
            mutableCreate.seq !== undefined &&
            (existing === undefined || (!createKeepsPlace && !parentAfterCreate))
          ) {
            if (createKeepsPlace) {
              activeOp = await addOp(incoming);
            } else if (!parentAfterCreate) {
              await cancelOps(mutableMoves);
              const updated: PendingOp = {
                ...mutableCreate,
                parentId: incoming.parentId,
                updatedAt: now,
              };
              await db.ops.put(updated);
              activeOp = updated;
            } else if (
              mutableCreate.kind === "create_file" ||
              !hasChildOpsAfter(all, mutableCreate.targetId, mutableCreate.seq)
            ) {
              await db.ops.delete(mutableCreate.seq);
              activeOp = await addOp({
                ...mutableCreate,
                parentId: incoming.parentId,
                updatedAt: now,
              });
            } else {
              // `create_folder` already has child ops referencing its id: keep it before children
              // and append a follow-up `move_folder` instead.
              activeOp = await addOp(incoming);
            }
          } else {
            if (existing !== undefined && existing.seq !== undefined) {
              const returnsHome =
                existing.previousParentId !== undefined &&
                incoming.parentId === existing.previousParentId;
              if (
                returnsHome &&
                !hasInterveningNameClash(
                  all,
                  existing.seq,
                  incoming.parentId,
                  incoming.targetName,
                  incoming.targetId,
                )
              ) {
                await db.ops.delete(existing.seq);
                cancelledOpIds.push(existing.opId);
                activeOp = null;
              } else {
                const parentAfter = parentCreatedAfter(all, incoming.parentId, existing.seq);
                const updated: PendingOp = {
                  ...existing,
                  parentId: incoming.parentId,
                  targetName: incoming.targetName,
                  updatedAt: now,
                };
                if (
                  takesNameTooEarly(existing, incoming.parentId, incoming.targetName) ||
                  (parentAfter && all.some((o) => opsHoldingBack(o, all).includes(existing.opId)))
                ) {
                  // The new folder may reuse the name of the folder whose delete waits for this
                  // move, so the move cannot wait for the new folder: send it, then move again.
                  activeOp = await addOp(incoming);
                } else if (parentAfter) {
                  await db.ops.delete(existing.seq);
                  activeOp = await addOp(updated);
                } else {
                  await db.ops.put(updated);
                  activeOp = updated;
                }
              }
            } else {
              activeOp = await addOp(incoming);
            }
          }
        } else if (incoming.kind === "delete_file") {
          const targetId = incoming.targetId;
          const createOp = all.find((o) => o.kind === "create_file" && o.targetId === targetId);
          const snapshotFile = (await readFileSnapshotInTx(db, targetId)) ?? incoming.previousFile;

          if (createOp !== undefined && isMutable(createOp)) {
            // Rule 3: deleting an un-flushed local file cancels it with 0 network calls.
            for (const o of all) {
              if (o.targetId === targetId && isMutable(o) && o.seq !== undefined) {
                await db.ops.delete(o.seq);
                cancelledOpIds.push(o.opId);
              }
            }
            await db.outbox.delete(targetId);
            await db.files.delete(targetId);
            await removeIdsFromDbFolders(db, new Set([targetId]), now);
            cancelledLocalFileIds.push(targetId);
            deletedFileIds.push(targetId);
            activeOp = null;
          } else {
            // Real file OR create_file is currently in-flight.
            const deletedIds = new Set([targetId]);
            const mutableOps = all.filter(
              (o) =>
                o.targetId === targetId &&
                isMutable(o) &&
                (o.kind === "delete_file" || !isNeededLater(o, all, deletedIds)),
            );
            let previousParentId = incoming.previousParentId;
            let previousNode = incoming.previousNode;
            let alreadyHasDelete = false;
            for (const o of mutableOps) {
              if (o.kind === "rename_file" && previousNode !== undefined) {
                // Earliest rename holds the original Drive name for Discard rollback.
                previousNode = { ...previousNode, name: o.previousName };
                break;
              }
            }
            for (const o of mutableOps) {
              if (o.kind === "move_file" && o.previousParentId !== undefined) {
                previousParentId = o.previousParentId;
                break;
              }
            }
            for (const o of mutableOps) {
              if (o.kind === "delete_file") {
                alreadyHasDelete = true;
                activeOp = o;
                continue;
              }
              if (o.seq !== undefined) {
                await db.ops.delete(o.seq);
                cancelledOpIds.push(o.opId);
              }
            }
            await db.outbox.delete(targetId);
            await db.files.delete(targetId);
            await removeIdsFromDbFolders(db, new Set([targetId]), now);
            deletedFileIds.push(targetId);
            if (!alreadyHasDelete) {
              activeOp = await addOp({
                ...incoming,
                previousParentId,
                previousNode,
                previousFile: snapshotFile,
              });
            }
          }
        } else if (incoming.kind === "delete_folder") {
          const rootFolderId = incoming.targetId;
          const cachedFolders = await db.folders.toArray();
          const childrenByFolder = new Map<string, DriveNode[]>();
          const nodeById = new Map<string, DriveNode>();
          const cachedParentById = new Map<string, string>();
          for (const row of cachedFolders) {
            childrenByFolder.set(row.folderId, row.nodes);
            for (const child of row.nodes) {
              nodeById.set(child.id, child);
              cachedParentById.set(child.id, row.folderId);
            }
          }

          // Track each item's latest effective parent from `db.ops` in FIFO order.
          const latestOpParent = new Map<string, string>();
          const earliestMoveByTarget = new Map<
            string,
            Extract<PendingOp, { kind: "move_file" | "move_folder" }>
          >();
          const earliestRenameByTarget = new Map<
            string,
            Extract<PendingOp, { kind: "rename_file" | "rename_folder" }>
          >();
          for (const o of all) {
            if (opHasParentId(o)) {
              latestOpParent.set(o.targetId, o.parentId);
            } else if (o.kind === "delete_file" || o.kind === "delete_folder") {
              latestOpParent.delete(o.targetId);
            }
            if (
              (o.kind === "move_file" || o.kind === "move_folder") &&
              isMutable(o) &&
              !earliestMoveByTarget.has(o.targetId)
            ) {
              earliestMoveByTarget.set(o.targetId, o);
            }
            if (
              (o.kind === "rename_file" || o.kind === "rename_folder") &&
              isMutable(o) &&
              !earliestRenameByTarget.has(o.targetId)
            ) {
              earliestRenameByTarget.set(o.targetId, o);
            }
          }

          // Compute transitive descendant folders & files currently inside `rootFolderId`.
          const folderSet = new Set<string>([rootFolderId]);
          const fileSet = new Set<string>();
          const walkFolder = (fid: string) => {
            const children = childrenByFolder.get(fid);
            if (children === undefined) {
              return;
            }
            for (const child of children) {
              const effectiveParent = latestOpParent.get(child.id);
              if (
                effectiveParent !== undefined &&
                effectiveParent !== fid &&
                !folderSet.has(effectiveParent)
              ) {
                // Item was moved out of this folder in a queued op.
                continue;
              }
              if (child.kind === "folder") {
                if (!folderSet.has(child.id)) {
                  folderSet.add(child.id);
                  walkFolder(child.id);
                }
              } else {
                fileSet.add(child.id);
              }
            }
          };

          walkFolder(rootFolderId);
          let grew = true;
          while (grew) {
            grew = false;
            for (const o of all) {
              if (!opHasParentId(o)) {
                continue;
              }
              if (latestOpParent.get(o.targetId) !== o.parentId) {
                continue;
              }
              if (!folderSet.has(o.parentId)) {
                continue;
              }
              if (o.kind === "create_folder" || o.kind === "move_folder") {
                if (!folderSet.has(o.targetId)) {
                  folderSet.add(o.targetId);
                  walkFolder(o.targetId);
                  grew = true;
                }
              } else if (!fileSet.has(o.targetId)) {
                fileSet.add(o.targetId);
                grew = true;
              }
            }
            for (const fid of options?.knownDescendantFolderIds ?? []) {
              const eff = latestOpParent.get(fid);
              if (eff !== undefined && !folderSet.has(eff)) {
                continue;
              }
              if (!folderSet.has(fid)) {
                folderSet.add(fid);
                walkFolder(fid);
                grew = true;
              }
            }
          }
          for (const fileId of options?.knownDescendantFileIds ?? []) {
            const eff = latestOpParent.get(fileId);
            if (eff !== undefined && !folderSet.has(eff)) {
              continue;
            }
            fileSet.add(fileId);
          }

          const createRootOp = all.find(
            (o) => o.kind === "create_folder" && o.targetId === rootFolderId,
          );
          const deletedIds = new Set([...folderSet, ...fileSet]);
          // A folder never sent is dropped with its ops, unless something queued later needs them.
          const isUnflushedLocalRoot =
            createRootOp !== undefined &&
            isMutable(createRootOp) &&
            !all.some(
              (o) =>
                deletedIds.has(o.targetId) &&
                /^(move|rename)_/.test(o.kind) &&
                isNeededLater(o, all, deletedIds),
            );
          const isUnsentLocalFile = (id: string) =>
            all.some((o) => o.kind === "create_file" && o.targetId === id && isMutable(o));
          // Otherwise the ops that build the folder stay queued before its delete, so that other
          // deletes can rely on them, and discarding this one leaves nothing out.
          const isDropped = (o: PendingOp): boolean => {
            if (!isMutable(o) || !deletedIds.has(o.targetId)) {
              return false;
            }
            if (isUnflushedLocalRoot || isUnsentLocalFile(o.targetId)) {
              return true;
            }
            const isRename = o.kind === "rename_file" || o.kind === "rename_folder";
            const isRootMove = o.kind === "move_folder" && o.targetId === rootFolderId;
            return (isRename || isRootMove) && !isNeededLater(o, all, deletedIds);
          };

          const folderIdsArr = Array.from(folderSet);
          const fileIdsArr = Array.from(fileSet);

          // Capture full subtree snapshot before deleting local rows (for Discard rollback on real folders).
          const subtreeSnapshot =
            incoming.previousSubtree ??
            (await readSubtreeSnapshotInTx(db, folderIdsArr, fileIdsArr));
          // The items whose rename is dropped still have their old name if this delete is discarded.
          const oldNames = new Map<string, string>();
          for (const o of all.toReversed()) {
            if ((o.kind === "rename_file" || o.kind === "rename_folder") && isDropped(o)) {
              oldNames.set(o.targetId, o.previousName);
            }
          }
          const withOldName = (n: DriveNode) => ({ ...n, name: oldNames.get(n.id) ?? n.name });
          for (const folder of subtreeSnapshot.folders) {
            folder.nodes = folder.nodes.map(withOldName);
          }

          // Identify real items that must receive their own `delete_file` / `delete_folder` op
          // because they live outside any real folder being deleted on Drive (either moved into a
          // deleted `local:` folder, or moved from outside into this folder via a queued `move_*`).
          const realIdsNeedingDelete = new Map<string, "file" | "folder">();
          const isCoveredByParentRealDelete = (itemId: string): boolean => {
            let cur = latestOpParent.get(itemId) ?? cachedParentById.get(itemId);
            const seen = new Set<string>();
            while (cur !== undefined && !seen.has(cur)) {
              seen.add(cur);
              if (realIdsNeedingDelete.has(cur)) {
                return true;
              }
              if (!folderSet.has(cur)) {
                return false;
              }
              cur = latestOpParent.get(cur) ?? cachedParentById.get(cur);
            }
            return false;
          };

          // First check real folders inside `folderSet` (excluding rootFolderId), then real files.
          for (const fid of isUnflushedLocalRoot ? folderIdsArr : []) {
            if (fid === rootFolderId || isLocalId(fid)) {
              continue;
            }
            const earliestMove = earliestMoveByTarget.get(fid);
            const movedFromOutside =
              earliestMove !== undefined &&
              (earliestMove.previousParentId === undefined ||
                !folderSet.has(earliestMove.previousParentId));
            const parentId = latestOpParent.get(fid) ?? cachedParentById.get(fid);
            const insideLocalFolder = parentId !== undefined && isLocalId(parentId);
            if (insideLocalFolder || movedFromOutside) {
              realIdsNeedingDelete.set(fid, "folder");
            }
          }
          for (const fileId of isUnflushedLocalRoot ? fileIdsArr : []) {
            if (isLocalId(fileId)) {
              continue;
            }
            const earliestMove = earliestMoveByTarget.get(fileId);
            const movedFromOutside =
              earliestMove !== undefined &&
              (earliestMove.previousParentId === undefined ||
                !folderSet.has(earliestMove.previousParentId));
            const parentId = latestOpParent.get(fileId) ?? cachedParentById.get(fileId);
            const insideLocalFolder = parentId !== undefined && isLocalId(parentId);
            if (insideLocalFolder || movedFromOutside) {
              realIdsNeedingDelete.set(fileId, "file");
            }
          }
          // Drop any item whose ancestor is already in `realIdsNeedingDelete` (Drive deletes recursively).
          for (const itemId of Array.from(realIdsNeedingDelete.keys())) {
            if (isCoveredByParentRealDelete(itemId)) {
              realIdsNeedingDelete.delete(itemId);
            }
          }

          // Also check if any descendant has an in-flight `create_*` op: keep that in-flight op
          // and emit a follow-up `delete_*` for it so Drive trashes it once it remaps.
          for (const o of all) {
            if (
              isUnflushedLocalRoot &&
              !isMutable(o) &&
              o.targetId !== rootFolderId &&
              (o.kind === "create_file" || o.kind === "create_folder") &&
              (folderSet.has(o.targetId) || fileSet.has(o.targetId))
            ) {
              realIdsNeedingDelete.set(o.targetId, o.kind === "create_folder" ? "folder" : "file");
            }
          }

          // Build emitted delete ops BEFORE deleting db rows so their rollback snapshots are intact.
          for (const [id, kind] of realIdsNeedingDelete) {
            const earliestMove = earliestMoveByTarget.get(id);
            const earliestRename = earliestRenameByTarget.get(id);
            const existingNode = nodeById.get(id);
            const restoredNode =
              existingNode !== undefined && earliestRename !== undefined
                ? { ...existingNode, name: earliestRename.previousName }
                : existingNode;
            const targetName = existingNode?.name ?? earliestMove?.targetName ?? id;
            const previousParentId = earliestMove?.previousParentId ?? cachedParentById.get(id);
            if (kind === "file") {
              const snapFile = await readFileSnapshotInTx(db, id);
              emittedDeleteOps.push({
                opId: makeOpId(),
                kind: "delete_file",
                targetId: id,
                targetName,
                previousParentId,
                previousNode: restoredNode,
                previousFile: snapFile,
                createdAt: now,
                updatedAt: now,
              });
            } else {
              // Collect sub-subtree for this real folder.
              const subFolders = new Set<string>([id]);
              const subFiles = new Set<string>();
              const walkSub = (sfid: string) => {
                for (const child of childrenByFolder.get(sfid) ?? []) {
                  if (child.kind === "folder") {
                    if (!subFolders.has(child.id)) {
                      subFolders.add(child.id);
                      walkSub(child.id);
                    }
                  } else {
                    subFiles.add(child.id);
                  }
                }
              };
              walkSub(id);
              const subSnap = await readSubtreeSnapshotInTx(
                db,
                Array.from(subFolders),
                Array.from(subFiles),
              );
              emittedDeleteOps.push({
                opId: makeOpId(),
                kind: "delete_folder",
                targetId: id,
                targetName,
                previousParentId,
                previousNode: restoredNode,
                previousSubtree: subSnap,
                createdAt: now,
                updatedAt: now,
              });
            }
          }

          // Preserve original pre-rename/move snapshot for `rootFolderId` if deleting a real folder.
          let rootPreviousParentId = incoming.previousParentId;
          let rootPreviousNode = incoming.previousNode;
          if (rootPreviousNode !== undefined) {
            rootPreviousNode = withOldName(rootPreviousNode);
          }
          const rootMove = all.find(
            (o) => o.kind === "move_folder" && o.targetId === rootFolderId && isDropped(o),
          );
          if (rootMove?.kind === "move_folder" && rootMove.previousParentId !== undefined) {
            rootPreviousParentId = rootMove.previousParentId;
          }

          let alreadyHasRootDelete = false;
          let conditionalDelete: PendingOp | undefined;
          for (const o of all) {
            if (!isMutable(o) || o.seq === undefined) {
              continue;
            }
            if (
              o.targetId === rootFolderId &&
              o.kind === "delete_folder" &&
              !isUnflushedLocalRoot
            ) {
              if (o.onlyIfEmpty === true && incoming.onlyIfEmpty !== true) {
                // An explicit delete outranks a trash-only-if-empty one queued earlier.
                const { onlyIfEmpty: _conditional, ...unconditional } = o;
                conditionalDelete = unconditional;
                await db.ops.delete(o.seq);
              } else {
                alreadyHasRootDelete = true;
                activeOp = o;
              }
              continue;
            }
            if (isDropped(o)) {
              await db.ops.delete(o.seq);
              cancelledOpIds.push(o.opId);
            }
          }

          for (const fid of folderIdsArr) {
            deletedFolderIds.push(fid);
            if (isLocalId(fid)) {
              cancelledLocalFolderIds.push(fid);
            }
          }
          for (const fileId of fileIdsArr) {
            deletedFileIds.push(fileId);
            if (isLocalId(fileId)) {
              cancelledLocalFileIds.push(fileId);
            }
          }

          // Delete cached folders, files, outbox entries, and remove rootFolderId from its parent.
          if (folderIdsArr.length > 0) {
            await db.folders.bulkDelete(folderIdsArr);
          }
          if (fileIdsArr.length > 0) {
            await db.files.bulkDelete(fileIdsArr);
            await db.outbox.bulkDelete(fileIdsArr);
          }
          await removeIdsFromDbFolders(db, new Set([rootFolderId]), now);

          const remainingOps = await db.ops.orderBy("seq").toArray();
          const localParents = [
            ...cachedParentById,
            ...(options?.knownDescendantFolderIds ?? []).map((id) => [id, rootFolderId] as const),
          ];
          const withWaits = (op: PendingOp): PendingOp => {
            if (op.kind !== "delete_folder") {
              return op;
            }
            return {
              ...op,
              waitsForOpIds: opsMovingThrough(op.targetId, remainingOps, localParents),
            };
          };

          // Insert emitted delete ops for real items moved into the deleted subtree.
          const addedEmitted: PendingOp[] = [];
          for (const emitted of emittedDeleteOps) {
            addedEmitted.push(await addOp(withWaits(emitted)));
          }
          emittedDeleteOps.length = 0;
          emittedDeleteOps.push(...addedEmitted);

          if (!isUnflushedLocalRoot && !alreadyHasRootDelete) {
            activeOp = await addOp(
              withWaits(
                conditionalDelete ?? {
                  ...incoming,
                  previousParentId: rootPreviousParentId,
                  previousNode: rootPreviousNode,
                  previousSubtree: subtreeSnapshot,
                },
              ),
            );
          }
        }

        const claimReleases = await recordClaimReleasesInTx(db, all, now);
        const ops = await db.ops.orderBy("seq").toArray();
        const freshActive =
          activeOp === null ? null : (ops.find((o) => o.opId === activeOp!.opId) ?? activeOp);
        return {
          ops,
          activeOp: freshActive,
          cancelledOpIds,
          cancelledLocalFileIds,
          cancelledLocalFolderIds,
          deletedFileIds,
          deletedFolderIds,
          emittedDeleteOps,
          claimReleases,
        };
      },
    );
  });
}

export interface RemapLocalIdOptions {
  completedOpId: string;
  localId: string;
  realNode: DriveNode;
  revision?: string;
  sentText?: string;
  /** The unsent edit that was uploaded with the new note, if it had one. */
  sent?: PendingWrite;
  /** The text this tab shows, to tell its edit from the ones of other tabs. */
  ownText?: string;
  adoptedExisting?: boolean;
}

export interface RemapLocalIdResult {
  hasChainedOutbox: boolean;
  chainedText?: string;
  hasFollowUpRename: boolean;
  displayNode: DriveNode;
  rewrittenOps: PendingOp[];
}

/** `op` with the new nodes' ids in place of the old ones (the keys); `op` itself if it has none. */
function rewriteOpIdReferences(op: PendingOp, nodes: ReadonlyMap<string, DriveNode>): PendingOp {
  let changed = false;
  const newId = (id: string): string => {
    const node = nodes.get(id);
    changed ||= node !== undefined;
    return node?.id ?? id;
  };
  const next: Record<string, unknown> = { ...op, targetId: newId(op.targetId) };
  if ("parentId" in op) {
    next.parentId = newId(op.parentId);
  }
  if ("previousParentId" in op && op.previousParentId !== undefined) {
    next.previousParentId = newId(op.previousParentId);
  }
  if ("previousNode" in op && op.previousNode !== undefined) {
    next.previousNode = { ...op.previousNode, id: newId(op.previousNode.id) };
  }
  if ("previousSubtree" in op && op.previousSubtree !== undefined) {
    next.previousSubtree = {
      folders: op.previousSubtree.folders.map((f) => ({
        folderId: newId(f.folderId),
        nodes: f.nodes.map((n) => ({ ...n, id: newId(n.id) })),
      })),
      files: op.previousSubtree.files.map((f) => ({ ...f, fileId: newId(f.fileId) })),
    };
  }
  return changed ? (next as unknown as PendingOp) : op;
}

interface RemappedItem {
  hasFollowUpRename: boolean;
  displayNode: DriveNode;
}

/**
 * Inside a transaction: deletes the completed op, then points the other ops, the listings and the
 * folders' own rows from the old ids (the keys of `nodes`) to the new nodes. Reads each table once.
 * The listings show a rename still queued.
 */
async function remapOpsAndFolders(
  db: CacheDb,
  nodes: ReadonlyMap<string, DriveNode>,
  completedOpId: string | undefined,
  now: number,
): Promise<{ items: Map<string, RemappedItem>; rewrittenOps: PendingOp[] }> {
  const queuedNames = new Map<string, string>();
  const rewrittenOps: PendingOp[] = [];
  for (const op of await db.ops.orderBy("seq").toArray()) {
    if (completedOpId !== undefined && op.opId === completedOpId) {
      if (op.seq !== undefined) {
        await db.ops.delete(op.seq);
      }
      continue;
    }
    if (op.kind === "rename_file" || op.kind === "rename_folder") {
      queuedNames.set(op.targetId, op.name);
    }
    const rewritten = rewriteOpIdReferences(op, nodes);
    if (rewritten !== op) {
      await db.ops.put(rewritten);
    }
    rewrittenOps.push(rewritten);
  }

  const items = new Map<string, RemappedItem>();
  const displayNodes = new Map<string, DriveNode>();
  for (const [oldId, node] of nodes) {
    const name = queuedNames.get(oldId);
    const displayNode = name === undefined ? node : { ...node, name };
    items.set(oldId, { hasFollowUpRename: name !== undefined, displayNode });
    displayNodes.set(oldId, displayNode);
  }

  const listings = new Map<string, DriveNode[]>();
  for (const { folderId, nodes: list } of await db.folders.toArray()) {
    listings.set(folderId, list);
  }
  const changed = new Set<string>();
  // Merged before the ids change, so that a queued rename also shows where both lists have the node.
  for (const [oldId, { id, kind }] of nodes) {
    const list = listings.get(oldId);
    if (kind === "folder" && list !== undefined && id !== oldId) {
      listings.delete(oldId);
      listings.set(id, mergeNodeLists(listings.get(id) ?? [], list));
      changed.add(oldId).add(id);
    }
  }
  for (const [folderId, list] of listings) {
    const next = replaceNodesInList(list, displayNodes);
    if (next !== list) {
      listings.set(folderId, next);
      changed.add(folderId);
    }
  }
  for (const folderId of changed) {
    const list = listings.get(folderId);
    if (list === undefined) {
      await db.folders.delete(folderId);
    } else {
      await db.folders.put({ folderId, nodes: list, updatedAt: now });
    }
  }
  return { items, rewrittenOps };
}

/**
 * Atomically remaps a temporary `local:<uuid>` to Drive's real id across `folders`, `files`,
 * `outbox`, and `ops` inside a single Dexie `rw` transaction.
 */
export function remapLocalIdInDb(options: RemapLocalIdOptions): Promise<RemapLocalIdResult> {
  return keep(async (db) => {
    return await db.transaction("rw", [db.folders, db.files, db.outbox, db.ops], async () => {
      const {
        completedOpId,
        localId,
        realNode,
        revision = "",
        sentText = "",
        sent,
        ownText,
        adoptedExisting = false,
      } = options;
      const now = Date.now();

      const { items, rewrittenOps } = await remapOpsAndFolders(
        db,
        new Map([[localId, realNode]]),
        completedOpId,
        now,
      );

      // Update `db.files` and `db.outbox` (for files).
      let hasChainedOutbox = false;
      let chainedText: string | undefined;
      if (realNode.kind !== "folder") {
        await db.files.delete(localId);
        const outbox = await db.outbox.get(localId);
        if (adoptedExisting) {
          if (outbox !== undefined) {
            await db.outbox.delete(localId);
          }
        } else {
          let left = outbox;
          if (outbox !== undefined) {
            await db.outbox.delete(localId);
            left = rowAfterCreate(outbox, { sent, sentText, revision });
          }
          if (left !== undefined) {
            await db.outbox.put({ ...left, fileId: realNode.id, updatedAt: now });
            hasChainedOutbox = true;
            chainedText = ownPendingVersion(left, ownText)?.text;
          }
          const text = left !== undefined && !left.diverged ? left.text : sentText;
          await db.files.put({ fileId: realNode.id, text, revision, updatedAt: now });
        }
      }

      return { hasChainedOutbox, chainedText, ...items.get(localId)!, rewrittenOps };
    });
  });
}

export interface RemapItemIdResult extends RemappedItem {
  hasOutbox: boolean;
  rewrittenOps: PendingOp[];
}

/**
 * Atomically remaps the ids of existing items (for example after an S3 copy+delete rename or move
 * of a folder), from the keys of `nodes` to the new nodes, across `folders`, `files`, `outbox`, and
 * `ops` in a single Dexie `rw` transaction. Any pending outbox entry is moved unchanged (preserving
 * its text and base revision).
 */
export function remapItemIdsInDb(
  nodes: ReadonlyMap<string, DriveNode>,
  options?: { completedOpId?: string },
): Promise<{
  items: Map<string, RemappedItem>;
  /** The old ids of the notes with a pending edit. */
  withOutbox: Set<string>;
  rewrittenOps: PendingOp[];
}> {
  return keep(async (db) => {
    return await db.transaction("rw", [db.folders, db.files, db.outbox, db.ops], async () => {
      const result = await remapOpsAndFolders(db, nodes, options?.completedOpId, Date.now());

      // Move the rows of `db.files` and `db.outbox` to the new ids.
      const newId = (fileId: string) => nodes.get(fileId)!.id;
      const fileIds = Array.from(nodes.keys()).filter((id) => nodes.get(id)!.kind !== "folder");
      const outbox = (await db.outbox.bulkGet(fileIds)).filter((row) => row !== undefined);
      const files = (await db.files.bulkGet(fileIds)).filter((row) => row !== undefined);
      await db.outbox.bulkDelete(outbox.map((row) => row.fileId));
      await db.outbox.bulkPut(outbox.map((row) => ({ ...row, fileId: newId(row.fileId) })));
      await db.files.bulkDelete(files.map((row) => row.fileId));
      await db.files.bulkPut(files.map((row) => ({ ...row, fileId: newId(row.fileId) })));
      return { ...result, withOutbox: new Set(outbox.map((row) => row.fileId)) };
    });
  });
}

/** `remapItemIdsInDb` for one item. */
export async function remapItemIdInDb(
  oldId: string,
  node: DriveNode,
  options?: { completedOpId?: string },
): Promise<RemapItemIdResult> {
  const { items, withOutbox, rewrittenOps } = await remapItemIdsInDb(
    new Map([[oldId, node]]),
    options,
  );
  return { ...items.get(oldId)!, hasOutbox: withOutbox.has(oldId), rewrittenOps };
}

/**
 * `earlier`, a row moved to its new id, with an edit that was stored under the old id meanwhile. It
 * replaces the version it was made from, and keeps that one's base unless that was uploaded
 * meanwhile. Made from none of them, it is another tab's: all are kept.
 */
function withLateVersion(earlier: PendingWrite, late: PendingWrite): PendingWrite {
  const versions = pendingVersions(earlier);
  const { fileId } = earlier;
  const { text, updatedAt, madeFrom = late.baseText } = late;
  // Another tab may be sending the earlier edit: the new `seq` keeps this one queued.
  const seq = Math.max(...versions.map((version) => version.seq)) + 1;
  const from =
    versions.find((version) => version.text === madeFrom) ??
    versions.find((version) => version.text === text);
  if (from === undefined) {
    return pendingRow([...versions, { ...late, fileId, seq }], true)!;
  }
  const { baseRevision, baseText } = late.baseText === from.text ? late : from;
  const next = versions.map((version) =>
    version === from ? { ...from, text, baseRevision, baseText, seq, updatedAt } : version,
  );
  return pendingRow(next, earlier.diverged === true)!;
}

/**
 * Moves the edits that were stored under an old id (the keys of `nodes`) while
 * `remapItemIdsInDb`, or `remapLocalIdInDb` for a file just `created`, was running to the new ids,
 * and answers those.
 */
export function moveLatePendingWrites(
  nodes: ReadonlyMap<string, DriveNode>,
  created?: CreatedFile,
): Promise<string[]> {
  return keep(async (db) => {
    return await db.transaction("rw", [db.files, db.outbox], async () => {
      const moved: string[] = [];
      for (const late of await db.outbox.bulkGet(Array.from(nodes.keys()))) {
        if (late === undefined) {
          continue;
        }
        const fileId = nodes.get(late.fileId)!.id;
        await db.outbox.delete(late.fileId);
        await db.files.delete(late.fileId);
        const earlier = await db.outbox.get(fileId);
        const row =
          earlier !== undefined
            ? pendingVersions(late).reduce(withLateVersion, earlier)
            : created === undefined
              ? late
              : rowAfterCreate(late, created);
        if (row === undefined) {
          continue;
        }
        await db.outbox.put({ ...row, fileId });
        if (!row.diverged) {
          const { text, baseRevision: revision, updatedAt } = row;
          await db.files.put({ fileId, text, revision, updatedAt });
        }
        moved.push(fileId);
      }
      return moved;
    });
  });
}

/** Restores a locally deleted file back into IndexedDB, with its unsent edit, on Discard. */
export function restoreDeletedFileInDb(
  op: Extract<PendingOp, { kind: "delete_file" }>,
): Promise<void> {
  return keep(async (db) => {
    await db.transaction("rw", [db.folders, db.files, db.outbox], async () => {
      const now = Date.now();
      if (op.previousParentId !== undefined && op.previousNode !== undefined) {
        const parent = await db.folders.get(op.previousParentId);
        if (parent !== undefined) {
          const next = [
            ...parent.nodes.filter((n) => n.id !== op.previousNode!.id),
            op.previousNode,
          ];
          await db.folders.put({ folderId: op.previousParentId, nodes: next, updatedAt: now });
        }
      }
      if (op.previousFile !== undefined) {
        await restoreFileSnapshotInTx(db, op.targetId, op.previousFile, now);
      }
    });
  });
}

/** Restores a locally deleted folder subtree back into IndexedDB, with its unsent edits, on Discard. */
export function restoreDeletedSubtreeInDb(
  op: Extract<PendingOp, { kind: "delete_folder" }>,
): Promise<void> {
  return keep(async (db) => {
    await db.transaction("rw", [db.folders, db.files, db.outbox], async () => {
      const now = Date.now();
      if (op.previousParentId !== undefined && op.previousNode !== undefined) {
        const parent = await db.folders.get(op.previousParentId);
        if (parent !== undefined) {
          const next = [
            ...parent.nodes.filter((n) => n.id !== op.previousNode!.id),
            op.previousNode,
          ];
          await db.folders.put({ folderId: op.previousParentId, nodes: next, updatedAt: now });
        }
      }
      if (op.previousSubtree !== undefined) {
        for (const folder of op.previousSubtree.folders) {
          await db.folders.put({
            folderId: folder.folderId,
            nodes: folder.nodes,
            updatedAt: now,
          });
        }
        for (const file of op.previousSubtree.files) {
          await restoreFileSnapshotInTx(db, file.fileId, file, now);
        }
      }
    });
  });
}

/**
 * Discards a pending op from `db.ops` and returns the removed op along with any dependent
 * cancelled ops (e.g. discarding a `create_file` or `create_folder` also drops its children's ops).
 */
export function discardPendingOpInDb(opId: string): Promise<{
  discarded: PendingOp | null;
  cancelledOpIds: string[];
  removedLocalFileIds: string[];
  removedLocalFolderIds: string[];
  restoredMoves: { id: string; kind: "file" | "folder"; toParentId: string; node?: DriveNode }[];
  remainingOps: PendingOp[];
  claimReleases: ClaimRelease[];
}> {
  const nothingDiscarded = {
    discarded: null,
    cancelledOpIds: [],
    removedLocalFileIds: [],
    removedLocalFolderIds: [],
    restoredMoves: [],
    remainingOps: [],
    claimReleases: [],
  };

  return keep(async (db) => {
    return await db.transaction(
      "rw",
      [db.meta, db.folders, db.files, db.outbox, db.ops],
      async () => {
        const all = await db.ops.orderBy("seq").toArray();
        const target = all.find((o) => o.opId === opId);
        if (target === undefined || target.seq === undefined) {
          return { ...nothingDiscarded, remainingOps: all };
        }

        const now = Date.now();
        const cancelledOpIds: string[] = [target.opId];
        const removedLocalFileIds: string[] = [];
        const removedLocalFolderIds: string[] = [];
        const restoredMoves: {
          id: string;
          kind: "file" | "folder";
          toParentId: string;
          node?: DriveNode;
        }[] = [];

        if (target.kind === "create_file") {
          for (const o of all) {
            if (o.targetId === target.targetId && o.seq !== undefined) {
              await db.ops.delete(o.seq);
              if (o.opId !== target.opId) {
                cancelledOpIds.push(o.opId);
              }
            }
          }
          await db.files.delete(target.targetId);
          await db.outbox.delete(target.targetId);
          await removeIdsFromDbFolders(db, new Set([target.targetId]), now);
          removedLocalFileIds.push(target.targetId);
        } else if (target.kind === "create_folder") {
          const cachedFolders = await db.folders.toArray();
          const childrenByFolder = new Map<string, DriveNode[]>();
          const nodeById = new Map<string, DriveNode>();
          for (const row of cachedFolders) {
            childrenByFolder.set(row.folderId, row.nodes);
            for (const child of row.nodes) {
              nodeById.set(child.id, child);
            }
          }
          const folderSet = new Set<string>([target.targetId]);
          const fileSet = new Set<string>();
          const walk = (fid: string) => {
            for (const child of childrenByFolder.get(fid) ?? []) {
              if (child.kind === "folder") {
                if (!folderSet.has(child.id)) {
                  folderSet.add(child.id);
                  walk(child.id);
                }
              } else {
                fileSet.add(child.id);
              }
            }
          };
          walk(target.targetId);
          let grew = true;
          while (grew) {
            grew = false;
            for (const o of all) {
              if (opHasParentId(o) && folderSet.has(o.parentId)) {
                if (o.kind === "create_folder" || o.kind === "move_folder") {
                  if (!folderSet.has(o.targetId)) {
                    folderSet.add(o.targetId);
                    walk(o.targetId);
                    grew = true;
                  }
                } else if (!fileSet.has(o.targetId)) {
                  fileSet.add(o.targetId);
                  grew = true;
                }
              }
            }
          }

          // Cancel ops for local descendants; roll back moves of real items back to previousParentId.
          for (const o of all) {
            if (o.seq === undefined) {
              continue;
            }
            if (
              (o.kind === "move_file" || o.kind === "move_folder") &&
              !isLocalId(o.targetId) &&
              folderSet.has(o.parentId)
            ) {
              await db.ops.delete(o.seq);
              cancelledOpIds.push(o.opId);
              if (o.previousParentId !== undefined) {
                const node = nodeById.get(o.targetId);
                restoredMoves.push({
                  id: o.targetId,
                  kind: o.kind === "move_folder" ? "folder" : "file",
                  toParentId: o.previousParentId,
                  node,
                });
                if (node !== undefined) {
                  const dest = await db.folders.get(o.previousParentId);
                  if (dest !== undefined) {
                    await db.folders.put({
                      folderId: o.previousParentId,
                      nodes: [...dest.nodes.filter((n) => n.id !== node.id), node],
                      updatedAt: now,
                    });
                  }
                }
              }
              continue;
            }
            if (
              (folderSet.has(o.targetId) && isLocalId(o.targetId)) ||
              (fileSet.has(o.targetId) && isLocalId(o.targetId)) ||
              o.opId === target.opId
            ) {
              await db.ops.delete(o.seq);
              if (o.opId !== target.opId) {
                cancelledOpIds.push(o.opId);
              }
            }
          }

          const localFolders = Array.from(folderSet).filter(
            (id) => isLocalId(id) || id === target.targetId,
          );
          const localFiles = Array.from(fileSet).filter((id) => isLocalId(id));
          if (localFolders.length > 0) {
            await db.folders.bulkDelete(localFolders);
            removedLocalFolderIds.push(...localFolders);
          }
          if (localFiles.length > 0) {
            await db.files.bulkDelete(localFiles);
            await db.outbox.bulkDelete(localFiles);
            removedLocalFileIds.push(...localFiles);
          }
          await removeIdsFromDbFolders(db, new Set([target.targetId]), now);
        } else {
          await db.ops.delete(target.seq);
          if (target.kind === "rename_file" || target.kind === "rename_folder") {
            const laterRename = all.find(
              (o) =>
                o.seq !== undefined &&
                o.seq > target.seq! &&
                o.targetId === target.targetId &&
                o.kind === target.kind,
            );
            const laterDelete = all.find(
              (o) => o.targetId === target.targetId && o.kind.startsWith("delete_"),
            );
            if (laterRename !== undefined) {
              await db.ops.put({ ...laterRename, previousName: target.previousName } as PendingOp);
            } else if (laterDelete !== undefined && "previousNode" in laterDelete) {
              const node = laterDelete.previousNode && {
                ...laterDelete.previousNode,
                name: target.previousName,
              };
              await db.ops.put({ ...laterDelete, previousNode: node });
            }
          } else if (target.kind === "move_file" || target.kind === "move_folder") {
            const laterMove = all.find(
              (o) =>
                o.seq !== undefined &&
                o.seq > target.seq! &&
                o.targetId === target.targetId &&
                (o.kind === target.kind || o.kind.startsWith("delete_")),
            );
            if (laterMove !== undefined) {
              await db.ops.put({
                ...laterMove,
                previousParentId: target.previousParentId,
              } as PendingOp);
            }
          }
        }

        const claimReleases = await recordClaimReleasesInTx(db, all, now);
        const remainingOps = await db.ops.orderBy("seq").toArray();
        return {
          discarded: target,
          cancelledOpIds,
          removedLocalFileIds,
          removedLocalFolderIds,
          restoredMoves,
          remainingOps,
          claimReleases,
        };
      },
    );
  });
}

/**
 * Seeds React Query with locally cached data (marked stale via `CACHE_STALE_TIMESTAMP`) without
 * overwriting any data that has already arrived from the network, so the UI opens immediately
 * from IndexedDB while still revalidating against Drive in the background.
 * Returns the cached `Session` when one exists, or `null` otherwise.
 */
export async function hydrateQueryClient(
  queryClient: QueryClient,
  openFileId: string | null,
  options?: {
    preserveOnUnauthenticated?: boolean;
    isStale?: () => boolean;
    expectedEmail?: () => string | null;
  },
): Promise<Session | null> {
  const account = await readCachedAccount();
  const isMismatched = (email: string) => {
    const expected = options?.expectedEmail?.() ?? null;
    return expected !== null && expected !== email;
  };
  if (account === undefined || options?.isStale?.() === true || isMismatched(account.email)) {
    return null;
  }

  const preserveOnUnauthenticated = options?.preserveOnUnauthenticated === true;

  const seedIfEmpty = <T>(
    key: readonly unknown[],
    value: T,
    allowWhenUnauthenticated = preserveOnUnauthenticated,
  ) => {
    const state = queryClient.getQueryState(key);
    if (
      state?.data !== undefined ||
      (!allowWhenUnauthenticated && isUnauthenticated(state?.error))
    ) {
      return;
    }
    queryClient.setQueryData(key, value, { updatedAt: CACHE_STALE_TIMESTAMP });
  };

  const session: Session = {
    email: account.email,
    ...(account.name !== undefined ? { name: account.name } : {}),
    ...(account.cloudSync === true ? { cloudSync: true } : {}),
  };
  // Never clear an already-recorded 401 error on `["session"]`: the caller receives `session`
  // directly so it can keep unsynced work visible while still showing the session-ended banner.
  seedIfEmpty(["session"], session, false);
  if (account.root !== null) {
    seedIfEmpty(["root"], account.root);
  }

  const [folders, file, vaultIndex] = await Promise.all([
    readAllCachedFolders(),
    openFileId !== null ? readCachedFile(openFileId) : Promise.resolve(undefined),
    readCachedVaultIndex(),
  ]);

  if (options?.isStale?.() === true || isMismatched(account.email)) {
    return null;
  }

  for (const folder of folders) {
    seedIfEmpty(childrenKey(folder.folderId), folder.nodes);
  }
  if (openFileId !== null && file !== undefined) {
    seedIfEmpty(["files", openFileId, "content"], file);
  }
  if (vaultIndex !== undefined) {
    seedIfEmpty(VAULT_INDEX_KEY, vaultIndex);
  }

  return session;
}

/**
 * Requests persistent browser storage (important for installed iOS PWAs, where Safari may evict
 * IndexedDB after ~7 days of inactivity without persistent storage).
 */
export async function requestPersistentStorage(): Promise<boolean> {
  if (typeof navigator === "undefined" || typeof navigator.storage?.persist !== "function") {
    return false;
  }
  try {
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}
