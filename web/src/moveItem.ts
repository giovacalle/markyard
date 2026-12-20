import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import {
  ApiError,
  fetchContent,
  isInvalidMove,
  isNameExists,
  isNotFound,
  isRateLimited,
  isUnauthenticated,
  moveFolder,
  type DriveNode,
  type VaultIndex,
} from "./api";
import {
  hasResolvableImageRef,
  indexFolderSegmentsOfFolder,
  indexFolderSegmentsOfNote,
  rewriteAttachmentRefs,
} from "./attachmentResolver";
import { moveCachedChild, readCachedFile, readPendingWrite } from "./localCache";
import { getOpenDocument } from "./openDocument";
import { type OpsQueue, useOptionalOpsQueue } from "./opsQueue";
import { getSettings } from "./settings";
import { type SyncQueue, useSyncQueue } from "./syncQueue";
import {
  knownFolderSegments,
  knownFolderSegmentsOfFolder,
  moveChild,
  moveInVaultIndex,
  VAULT_INDEX_KEY,
} from "./treeCache";
import { vaultIndexQueryOptions } from "./useAttachmentRefs";

export function moveErrorMessage(error: unknown): string {
  if (isNameExists(error)) {
    return "An item with this name already exists in that folder.";
  }
  if (isInvalidMove(error)) {
    return "A folder cannot be moved into itself or one of its subfolders.";
  }
  if (isUnauthenticated(error)) {
    return "Your session has ended. Sign in again.";
  }
  if (isRateLimited(error)) {
    return "Google Drive is busy. Try again shortly.";
  }
  if (isNotFound(error)) {
    return "The item or the destination folder could not be found.";
  }
  if (error instanceof TypeError) {
    return "Unable to reach the server. Moving needs a connection.";
  }
  if (error instanceof ApiError && error.message.length > 0) {
    return error.message;
  }
  return "Unable to move. Try again.";
}

function sameSegments(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((seg, i) => seg === b[i]);
}

function isOnline(): boolean {
  return typeof navigator === "undefined" ? true : navigator.onLine;
}

/**
 * Rewrites relative attachment references inside `noteId` after it moves from `fromDir` to `toDir`
 * and persists the rewrite through the normal `If-Match` save queue.
 */
export async function rewriteAttachmentRefsAfterMove(
  queryClient: QueryClient,
  syncQueue: SyncQueue,
  opsQueue: OpsQueue | null,
  noteId: string,
  fromDir: readonly string[],
  toDir: readonly string[],
  moveRevision?: string,
): Promise<number> {
  if (sameSegments(fromDir, toDir)) {
    return 0;
  }

  const openDoc = getOpenDocument(noteId);
  let text: string;
  let baseRevision = "";
  let baseText: string | undefined;

  if (openDoc !== undefined) {
    text = openDoc.getText();
  } else {
    const queryCached = queryClient.getQueryData<{ text: string; revision: string }>([
      "files",
      noteId,
      "content",
    ]);
    const pending = await readPendingWrite(noteId);
    if (pending !== undefined) {
      text = pending.text;
      baseRevision = pending.baseRevision;
      baseText = pending.baseText;
    } else if (queryCached !== undefined) {
      text = queryCached.text;
      baseRevision = queryCached.revision;
      baseText = queryCached.text;
    } else {
      const cached = await readCachedFile(noteId);
      if (cached !== undefined) {
        text = cached.text;
        baseRevision = cached.revision;
        baseText = cached.text;
      } else {
        if (!isOnline()) {
          return 0;
        }
        const remote = await fetchContent(noteId);
        text = remote.text;
        baseRevision = remote.revision;
        baseText = remote.text;
      }
    }
  }

  if (!hasResolvableImageRef(text)) {
    return 0;
  }

  const index =
    queryClient.getQueryData<VaultIndex>(VAULT_INDEX_KEY) ??
    (await queryClient.fetchQuery(vaultIndexQueryOptions(opsQueue)));

  const rewritten = rewriteAttachmentRefs(text, {
    fromDir,
    toDir,
    index,
    attachmentsFolder: getSettings().attachmentsFolder,
  });
  if (rewritten.count === 0) {
    return 0;
  }

  const liveOpenDoc = getOpenDocument(noteId);
  if (liveOpenDoc !== undefined) {
    const latestText = liveOpenDoc.getText();
    const finalRewrite =
      latestText === text
        ? rewritten
        : rewriteAttachmentRefs(latestText, {
            fromDir,
            toDir,
            index,
            attachmentsFolder: getSettings().attachmentsFolder,
          });
    if (finalRewrite.count === 0) {
      return 0;
    }
    liveOpenDoc.applyRewrite(finalRewrite.text, moveRevision);
    return finalRewrite.count;
  }

  const syncState = syncQueue.getFileState(noteId);
  const hasQueuedWrite =
    syncState.status === "pending" ||
    syncState.status === "syncing" ||
    syncState.status === "error";
  const effectiveRevision =
    moveRevision !== undefined && moveRevision.length > 0 && !hasQueuedWrite
      ? moveRevision
      : baseRevision;
  syncQueue.enqueueSave(noteId, rewritten.text, effectiveRevision, baseText);
  return rewritten.count;
}

/**
 * Moves a note or folder into `targetId` on Drive, then updates every cache: the folder listings
 * (old parent out, destination in), Dexie, and the vault index. File moves go through the sync
 * queue so a save in flight and the move's new ETag never race into a false 412, and relative
 * attachment links inside moved Markdown notes are rewritten through the normal save queue.
 */
export function useMoveNode(options?: {
  onNotice?: (message: string) => void;
}): (node: DriveNode, targetId: string) => Promise<DriveNode> {
  const queryClient = useQueryClient();
  const syncQueue = useSyncQueue();
  const opsQueue = useOptionalOpsQueue();
  const onNotice = options?.onNotice;
  return useCallback(
    async (node: DriveNode, targetId: string) => {
      const cachedIndex = queryClient.getQueryData<VaultIndex>(VAULT_INDEX_KEY);
      const fromDir =
        node.kind === "markdown"
          ? (knownFolderSegments(queryClient, node.id) ??
            indexFolderSegmentsOfNote(cachedIndex, node.id))
          : null;

      let updated: DriveNode;
      let moveRevision: string | undefined;
      if (opsQueue !== null) {
        const result = await opsQueue.moveNode({
          id: node.id,
          kind: node.kind,
          name: node.name,
          toParentId: targetId,
          node,
        });
        updated = result.node;
        moveRevision = result.revision;
      } else if (node.kind === "folder") {
        updated = await moveFolder(node.id, targetId);
        moveChild(queryClient, updated, targetId);
        void moveCachedChild(updated, targetId);
        moveInVaultIndex(queryClient, updated.id, targetId);
      } else {
        const res = await syncQueue.moveFile(node.id, targetId);
        updated = res.node;
        moveRevision = res.revision;
        moveChild(queryClient, updated, targetId);
        void moveCachedChild(updated, targetId);
        moveInVaultIndex(queryClient, updated.id, targetId);
      }

      if (node.kind === "markdown" && fromDir !== null) {
        const postIndex = queryClient.getQueryData<VaultIndex>(VAULT_INDEX_KEY);
        const toDir =
          knownFolderSegmentsOfFolder(queryClient, targetId) ??
          indexFolderSegmentsOfFolder(postIndex, targetId);
        if (toDir !== null) {
          try {
            await rewriteAttachmentRefsAfterMove(
              queryClient,
              syncQueue,
              opsQueue,
              updated.id,
              fromDir,
              toDir,
              moveRevision,
            );
          } catch {
            onNotice?.(`Moved “${updated.name}”, but image links inside it could not be updated.`);
          }
        }
      }
      return updated;
    },
    [queryClient, syncQueue, opsQueue, onNotice],
  );
}
