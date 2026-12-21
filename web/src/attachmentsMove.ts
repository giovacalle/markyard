import { onlineManager, type QueryClient } from "@tanstack/react-query";
import type { DriveNode } from "./api";
import { parseFolderPath } from "./folderPath";
import type { OpsQueue } from "./opsQueue";
import { childrenKey } from "./treeCache";
import {
  ensureVaultFolder,
  loadFolderChildren,
  resolveVaultFolder,
  resolveVaultFolderSync,
  type VaultFolderResolution,
} from "./vaultFolders";

/** How long a cached listing is trusted to skip asking Drive (matches the folder picker's index). */
const FRESH_LISTING_MS = 60_000;

function freshListing(queryClient: QueryClient, folderId: string): DriveNode[] | undefined {
  const state = queryClient.getQueryState<DriveNode[]>(childrenKey(folderId));
  if (
    state?.data === undefined ||
    state.isInvalidated ||
    Date.now() - state.dataUpdatedAt > FRESH_LISTING_MS
  ) {
    return undefined;
  }
  return state.data;
}

/**
 * Whether a change away from `fromPath` might have attachments to move, judged from cached
 * listings only: `false` when a fresh listing shows the old folder absent or empty, so Settings
 * can save at once without a dialog or a round trip. Stale listings defer to Drive.
 */
export function mayHaveAttachmentsToMove(queryClient: QueryClient, fromPath: string): boolean {
  const from = resolveVaultFolderSync(queryClient, fromPath);
  if (from.status === "missing") {
    // The listing that lacks the next segment decides; the root listing for a top-level path.
    const parentId = from.pathIds[from.pathIds.length - 1];
    return parentId === undefined || freshListing(queryClient, parentId) === undefined;
  }
  if (from.status === "found") {
    const cached = freshListing(queryClient, from.folder.id);
    return cached === undefined || cached.length > 0;
  }
  // Unresolved below a loaded root: ask Drive. No root at all: there is no vault to move within.
  return from.pathIds.length > 0;
}

/**
 * How the old attachments folder reaches the new path:
 * - `relocate`: the new path does not exist, so the old folder itself is moved under the new
 *   path's parent (created when missing) and renamed to its last segment.
 * - `merge`: the new path exists (or cannot be resolved offline), so each child moves into it and
 *   the old folder goes to the Drive trash once it is empty.
 */
export type AttachmentsMovePlan =
  | { kind: "relocate"; parentPath: string; name: string }
  | { kind: "merge"; children: readonly DriveNode[] };

/** What Settings offers when the Attachments path changes and the old folder has children. */
export interface AttachmentsMoveOffer {
  fromPath: string;
  toPath: string;
  /** The old resolved folder and its parent. */
  folder: DriveNode;
  parentId: string;
  /** Children of the old folder when the offer was made. */
  count: number;
  plan: AttachmentsMovePlan;
  /** The new path lies inside the old folder: moving would put the folder inside itself. */
  nested: boolean;
  /** Children left in place because another folder setting points inside them. */
  kept: readonly KeptChild[];
}

/** Another folder setting (Styles, Templates, Daily notes) whose path runs through the old folder. */
export interface PinnedFolder {
  /** Shown in the dialog, e.g. "Styles folder". */
  label: string;
  path: string;
}

export interface KeptChild {
  id: string;
  name: string;
  label: string;
}

/**
 * The old folder's children that hold another configured folder: `Styles` under
 * `_attachments/Styles` stays when attachments move, or the Styles setting would point nowhere.
 * Paths match case-insensitively, like folder resolution. A setting naming the old folder itself
 * pins every child.
 */
function pinnedChildren(
  fromPath: string,
  children: readonly DriveNode[],
  pinned: readonly PinnedFolder[],
): Map<string, KeptChild> {
  const kept = new Map<string, KeptChild>();
  const from = parseFolderPath(fromPath);
  if (!from.ok) {
    return kept;
  }
  const fromSegments = from.segments.map((segment) => segment.toLowerCase());
  for (const setting of pinned) {
    const parsed = parseFolderPath(setting.path);
    if (!parsed.ok || parsed.segments.length < fromSegments.length) {
      continue;
    }
    const segments = parsed.segments.map((segment) => segment.toLowerCase());
    if (!fromSegments.every((segment, index) => segments[index] === segment)) {
      continue;
    }
    const childName = segments[fromSegments.length];
    for (const child of children) {
      // The setting names the old folder itself: everything in it belongs to that setting too.
      const pinsChild =
        childName === undefined ||
        (child.kind === "folder" && child.name.toLowerCase() === childName);
      if (pinsChild && !kept.has(child.id)) {
        kept.set(child.id, { id: child.id, name: child.name, label: setting.label });
      }
    }
  }
  return kept;
}

export interface AttachmentsMoveResult {
  toPath: string;
  /** Children (or, for a relocate, the whole folder's children) moved or queued to move. */
  moved: number;
  /** How many attachments did not move. */
  failedCount: number;
  /** Children whose move failed; retrying moves only these. */
  failed: readonly DriveNode[];
  /** Whether any move waits in the offline queue. */
  queued: boolean;
  /** Whether the browser was offline when the run ended: queued moves wait for the network, not for Drive. */
  offline?: boolean;
  /** The old folder stays because a child failed or it was not empty. */
  keptOldFolder: "failed" | "not_empty" | null;
  /**
   * A relocate could not rename the folder (after moving it, if it had to move): where the folder
   * and its attachments are now. Retrying renames it from there.
   */
  renameFailed?: { path: string; name: string; folder: DriveNode; parentId: string };
}

/**
 * Compares the old and new Attachments paths and, when the old resolved folder has children,
 * answers the move to offer. Answers `null` when there is nothing to move: no old folder, an empty
 * one, the same folder under a new spelling, or a vault that cannot be read right now.
 */
export async function inspectAttachmentsMove(
  queryClient: QueryClient,
  opsQueue: OpsQueue,
  fromPath: string,
  toPath: string,
  options?: { pinned?: readonly PinnedFolder[] },
): Promise<AttachmentsMoveOffer | null> {
  const from = await resolveVaultFolder(queryClient, fromPath, { opsQueue });
  if (from.status !== "found") {
    return null;
  }
  const folder = from.folder;
  const parentId = from.pathIds[from.pathIds.length - 2];
  if (parentId === undefined) {
    return null;
  }
  let children: DriveNode[];
  try {
    // Count what Drive holds now when online (an offline forced fetch would pause, not fail).
    children = await loadFolderChildren(queryClient, folder.id, {
      opsQueue,
      force: onlineManager.isOnline(),
    });
  } catch {
    const cached = queryClient.getQueryData<DriveNode[]>(childrenKey(folder.id));
    if (cached === undefined) {
      return null;
    }
    children = cached;
  }
  const kept = pinnedChildren(fromPath, children, options?.pinned ?? []);
  const movable = children.filter((child) => !kept.has(child.id));
  if (movable.length === 0) {
    return null;
  }

  const to = await resolveVaultFolder(queryClient, toPath, { opsQueue });
  if (to.status === "found" && to.folder.id === folder.id) {
    return null;
  }
  const nested = to.pathIds.includes(folder.id);
  return {
    fromPath,
    toPath,
    folder,
    parentId,
    count: movable.length,
    // Kept children stay in the old folder, so it cannot move as a whole.
    plan: kept.size > 0 ? { kind: "merge", children: movable } : planFor(to, toPath, children),
    nested,
    kept: [...kept.values()],
  };
}

function planFor(
  to: VaultFolderResolution,
  toPath: string,
  children: readonly DriveNode[],
): AttachmentsMovePlan {
  if (to.status === "missing") {
    const parsed = parseFolderPath(toPath);
    if (parsed.ok) {
      const segments = parsed.segments;
      return {
        kind: "relocate",
        parentPath: segments.slice(0, -1).join("/"),
        name: segments[segments.length - 1],
      };
    }
  }
  // An unresolved path (offline, unloaded listing) merges into whatever `ensureVaultFolder`
  // finds or creates, which never clobbers a folder that turns out to exist.
  return { kind: "merge", children };
}

/**
 * Carries out an offer through the offline operations queue, so it runs offline and survives
 * reloads. Notes embed attachments by Drive file id, so no note is rewritten. Never throws for a
 * failed child move: the result reports it and keeps the old folder.
 */
export async function runAttachmentsMove(
  queryClient: QueryClient,
  opsQueue: OpsQueue,
  offer: AttachmentsMoveOffer,
): Promise<AttachmentsMoveResult> {
  const root = queryClient.getQueryData<DriveNode>(["root"]);
  if (root === undefined) {
    throw new Error("The vault is not loaded.");
  }
  const result =
    offer.plan.kind === "relocate"
      ? await relocate(queryClient, opsQueue, root, offer, offer.plan)
      : await merge(queryClient, opsQueue, root, offer, offer.plan.children);
  return { ...result, offline: typeof navigator !== "undefined" && navigator.onLine === false };
}

async function relocate(
  queryClient: QueryClient,
  opsQueue: OpsQueue,
  root: DriveNode,
  offer: AttachmentsMoveOffer,
  plan: Extract<AttachmentsMovePlan, { kind: "relocate" }>,
): Promise<AttachmentsMoveResult> {
  const result = (failed: boolean, queued: boolean): AttachmentsMoveResult => ({
    toPath: offer.toPath,
    moved: failed ? 0 : offer.count,
    failedCount: failed ? offer.count : 0,
    failed: failed ? [offer.folder] : [],
    queued,
    keptOldFolder: failed ? "failed" : null,
  });
  let parentId: string;
  // Path backends (S3) give a moved folder a new id: the rename must use the one the move answers.
  let folder = offer.folder;
  let queued = false;
  try {
    parentId = (await ensureVaultFolder(queryClient, opsQueue, root, plan.parentPath)).folder.id;
    if (parentId !== offer.parentId) {
      const moved = await opsQueue.moveNode({
        id: folder.id,
        kind: "folder",
        fromParentId: offer.parentId,
        toParentId: parentId,
        node: folder,
      });
      folder = moved.node;
      queued = moved.status === "queued";
    }
  } catch {
    return result(true, false);
  }
  if (folder.name !== plan.name) {
    try {
      const renamed = await opsQueue.renameFolder(folder.id, plan.name, folder.name);
      queued = queued || renamed.status === "queued";
    } catch {
      const path = plan.parentPath === "" ? folder.name : `${plan.parentPath}/${folder.name}`;
      return {
        ...result(true, false),
        failed: [folder],
        keptOldFolder: null,
        renameFailed: { path, name: plan.name, folder, parentId },
      };
    }
  }
  return result(false, queued);
}

async function merge(
  queryClient: QueryClient,
  opsQueue: OpsQueue,
  root: DriveNode,
  offer: AttachmentsMoveOffer,
  children: readonly DriveNode[],
): Promise<AttachmentsMoveResult> {
  const failedAll = (): AttachmentsMoveResult => ({
    toPath: offer.toPath,
    moved: 0,
    failedCount: children.length,
    failed: children,
    queued: false,
    keptOldFolder: "failed",
  });
  let target: DriveNode;
  try {
    target = (await ensureVaultFolder(queryClient, opsQueue, root, offer.toPath)).folder;
  } catch {
    return failedAll();
  }

  let moved = 0;
  let queued = false;
  const failed: DriveNode[] = [];
  for (const child of children) {
    try {
      const res = await opsQueue.moveNode({
        id: child.id,
        kind: child.kind,
        name: child.name,
        fromParentId: offer.folder.id,
        toParentId: target.id,
        node: child,
      });
      moved += 1;
      queued = queued || res.status === "queued";
    } catch {
      failed.push(child);
    }
  }

  let keptOldFolder: AttachmentsMoveResult["keptOldFolder"] = null;
  if (failed.length > 0) {
    keptOldFolder = "failed";
  } else if (offer.kept.length > 0) {
    // Another configured folder lives in it, so it can never be empty.
    keptOldFolder = "not_empty";
  } else {
    try {
      const trashed = await opsQueue.deleteFolder(offer.folder.id, offer.parentId, offer.folder, {
        onlyIfEmpty: true,
      });
      queued = queued || trashed.status === "queued";
    } catch {
      keptOldFolder = "not_empty";
    }
  }
  return { toPath: offer.toPath, moved, failedCount: failed.length, failed, queued, keptOldFolder };
}

/** The same offer, narrowed to the children that failed last time. */
export function retryOffer(
  offer: AttachmentsMoveOffer,
  result: AttachmentsMoveResult,
): AttachmentsMoveOffer {
  if (offer.plan.kind === "relocate") {
    const at = result.renameFailed;
    return at === undefined
      ? offer
      : { ...offer, fromPath: at.path, folder: at.folder, parentId: at.parentId };
  }
  return {
    ...offer,
    count: result.failed.length,
    plan: { kind: "merge", children: result.failed },
  };
}

const plural = (n: number) => `${n} attachment${n === 1 ? "" : "s"}`;

/**
 * The result notice: moved and failed counts and why the old folder stayed, or where the folder
 * is when only its rename failed.
 */
export function describeAttachmentsMove(
  result: AttachmentsMoveResult,
  driveWording: boolean,
): string {
  if (result.renameFailed !== undefined) {
    const { path, name } = result.renameFailed;
    return `The attachments are in ${path}: renaming the folder to ${name} failed.`;
  }
  if (result.failedCount > 0) {
    return `Moved ${plural(result.moved)}; ${result.failedCount} failed. The old folder was kept.`;
  }
  if (result.queued) {
    // Online but queued: storage failed transiently and the operations queue keeps retrying.
    const when =
      result.offline === true
        ? "when you are back online"
        : `once ${driveWording ? "Drive" : "storage"} responds`;
    return `${plural(result.moved)} will move to ${result.toPath} ${when}`;
  }
  const moved = `Moved ${plural(result.moved)} to ${result.toPath}`;
  return result.keptOldFolder === "not_empty"
    ? `${moved}. The old folder was kept: it is not empty.`
    : moved;
}
