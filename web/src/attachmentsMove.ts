import type { QueryClient } from "@tanstack/react-query";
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

/**
 * Whether a change away from `fromPath` might have attachments to move, judged from cached
 * listings only: `false` when the old folder is known to be absent or empty, so Settings can save
 * at once without a dialog or a round trip.
 */
export function mayHaveAttachmentsToMove(queryClient: QueryClient, fromPath: string): boolean {
  const from = resolveVaultFolderSync(queryClient, fromPath);
  if (from.status === "missing") {
    return false;
  }
  if (from.status === "found") {
    const cached = queryClient.getQueryData<DriveNode[]>(childrenKey(from.folder.id));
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
    children = await loadFolderChildren(queryClient, folder.id, { opsQueue });
  } catch {
    const cached = queryClient.getQueryData<DriveNode[]>(childrenKey(folder.id));
    if (cached === undefined) {
      return null;
    }
    children = cached;
  }
  if (children.length === 0) {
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
    count: children.length,
    plan: planFor(to, toPath, children),
    nested,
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
  try {
    const parent = await ensureVaultFolder(queryClient, opsQueue, root, plan.parentPath);
    let queued = false;
    if (parent.folder.id !== offer.parentId) {
      const moved = await opsQueue.moveNode({
        id: offer.folder.id,
        kind: "folder",
        fromParentId: offer.parentId,
        toParentId: parent.folder.id,
        node: offer.folder,
      });
      queued = moved.status === "queued";
    }
    if (offer.folder.name !== plan.name) {
      const renamed = await opsQueue.renameFolder(offer.folder.id, plan.name, offer.folder.name);
      queued = queued || renamed.status === "queued";
    }
    return result(false, queued);
  } catch {
    return result(true, false);
  }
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
    return offer;
  }
  return {
    ...offer,
    count: result.failed.length,
    plan: { kind: "merge", children: result.failed },
  };
}

const plural = (n: number) => `${n} attachment${n === 1 ? "" : "s"}`;

/** The result notice: moved and failed counts, and why the old folder stayed. */
export function describeAttachmentsMove(result: AttachmentsMoveResult): string {
  if (result.failedCount > 0) {
    return `Moved ${plural(result.moved)}; ${result.failedCount} failed. The old folder was kept.`;
  }
  if (result.queued) {
    // Online but queued: Drive failed transiently and the operations queue keeps retrying.
    const when = result.offline === true ? "when you are back online" : "once Drive responds";
    return `${plural(result.moved)} will move to ${result.toPath} ${when}`;
  }
  const moved = `Moved ${plural(result.moved)} to ${result.toPath}`;
  return result.keptOldFolder === "not_empty"
    ? `${moved}. The old folder was kept: it is not empty.`
    : moved;
}
