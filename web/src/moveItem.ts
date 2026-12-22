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
  sameSegments,
} from "./attachmentResolver";
import { remapRecentFile } from "./commandSearch";
import { useBackend } from "./capabilities";
import { showMoveQueued } from "./components/MoveAttachmentsDialog";
import { remapFolderSubtreeIds } from "./folderRemap";
import { makeOpId } from "./localIds";
import { remapLockedNote } from "./lockedNotes";
import { knownVaultNotes, updateNoteLinksAfterMove } from "./linkIndex";
import {
  moveCachedChild,
  readCachedFile,
  readPendingWrite,
  remapItemIdInDb,
  updateCachedVaultIndex,
} from "./localCache";
import { hasRelativeNoteLink, rewriteOutgoingNoteLinks } from "./noteLinks";
import { getOpenDocument, remapOpenFileId } from "./openDocument";
import { FolderMutationBlockedError, type OpsQueue, useOptionalOpsQueue } from "./opsQueue";
import { getSettings } from "./settings";
import { type SyncQueue, useSyncQueue } from "./syncQueue";
import {
  knownFolderSegments,
  knownFolderSegmentsOfFolder,
  moveChild,
  moveInVaultIndex,
  movedInIndex,
  remapNodeId,
  remappedInIndex,
  VAULT_INDEX_KEY,
} from "./treeCache";
import { vaultIndexQueryOptions } from "./useAttachmentRefs";

export function moveErrorMessage(error: unknown, driveWording = true): string {
  if (error instanceof FolderMutationBlockedError) {
    return error.message;
  }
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
    return driveWording
      ? "Google Drive is busy. Try again shortly."
      : "Storage is busy. Try again shortly.";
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

function isOnline(): boolean {
  return typeof navigator === "undefined" ? true : navigator.onLine;
}

/**
 * Rewrites relative attachment references and relative note links inside `noteId` after it moves
 * from `fromDir` to `toDir` and persists the rewrite in a single save through the normal `If-Match`
 * save queue.
 */
export async function rewriteAttachmentRefsAfterMove(
  queryClient: QueryClient,
  syncQueue: SyncQueue,
  opsQueue: OpsQueue | null,
  noteId: string,
  fromDir: readonly string[],
  toDir: readonly string[],
  moveRevision?: string,
  noteName?: string,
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

  const needsImageRewrite = hasResolvableImageRef(text);
  const needsNoteLinkRewrite = hasRelativeNoteLink(text);
  if (!needsImageRewrite && !needsNoteLinkRewrite) {
    return 0;
  }

  const index = needsImageRewrite
    ? (queryClient.getQueryData<VaultIndex>(VAULT_INDEX_KEY) ??
      (await queryClient.fetchQuery(vaultIndexQueryOptions(opsQueue))))
    : queryClient.getQueryData<VaultIndex>(VAULT_INDEX_KEY);

  const notes = needsNoteLinkRewrite
    ? (() => {
        const known = knownVaultNotes(queryClient, index);
        if (noteName !== undefined && !known.some((note) => note.id === noteId)) {
          return [...known, { id: noteId, name: noteName, path: toDir }];
        }
        return known;
      })()
    : [];

  const applyAllRewrites = (sourceText: string) => {
    let nextText = sourceText;
    let count = 0;
    if (index !== undefined && hasResolvableImageRef(nextText)) {
      const imgRewrite = rewriteAttachmentRefs(nextText, {
        fromDir,
        toDir,
        index,
        attachmentsFolder: getSettings().attachmentsFolder,
      });
      nextText = imgRewrite.text;
      count += imgRewrite.count;
    }
    if (hasRelativeNoteLink(nextText)) {
      const linkRewrite = rewriteOutgoingNoteLinks(nextText, {
        noteId,
        fromDir,
        toDir,
        notes,
      });
      nextText = linkRewrite.text;
      count += linkRewrite.count;
    }
    return { text: nextText, count };
  };

  const rewritten = applyAllRewrites(text);
  if (rewritten.count === 0) {
    return 0;
  }

  const liveOpenDoc = getOpenDocument(noteId);
  if (liveOpenDoc !== undefined) {
    const latestText = liveOpenDoc.getText();
    const finalRewrite = latestText === text ? rewritten : applyAllRewrites(latestText);
    if (finalRewrite.count === 0) {
      return 0;
    }
    liveOpenDoc.applyRewrite(finalRewrite.text, moveRevision);
    return finalRewrite.count;
  }

  const effectiveRevision =
    moveRevision !== undefined && moveRevision.length > 0 && !syncQueue.hasPendingForFile(noteId)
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
  const backend = useBackend();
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
        if (result.status === "queued") {
          showMoveQueued(opsQueue, result.opId, updated.name);
        }
      } else if (node.kind === "folder") {
        updated = await moveFolder(
          node.id,
          targetId,
          backend === "s3" ? { idempotencyKey: makeOpId() } : undefined,
        );
        if (updated.id !== node.id) {
          await remapFolderSubtreeIds({
            queryClient,
            syncQueue,
            oldFolderId: node.id,
            updatedFolder: updated,
          });
        }
        moveChild(queryClient, updated, targetId);
        void moveCachedChild(updated, targetId);
        moveInVaultIndex(queryClient, updated.id, targetId);
        void updateCachedVaultIndex((index) => movedInIndex(index, updated.id, targetId));
      } else {
        const res = await syncQueue.moveFile(node.id, targetId);
        updated = res.node;
        moveRevision = res.revision;
        if (updated.id !== node.id) {
          await remapItemIdInDb(node.id, updated, { revision: res.revision });
          remapNodeId(queryClient, node.id, updated);
          await updateCachedVaultIndex((index) => remappedInIndex(index, node.id, updated));
          remapLockedNote(node.id, updated.id);
          remapOpenFileId(node.id, updated.id);
          remapRecentFile(node.id, updated.id);
        }
        moveChild(queryClient, updated, targetId);
        void moveCachedChild(updated, targetId);
        moveInVaultIndex(queryClient, updated.id, targetId);
        void updateCachedVaultIndex((index) => movedInIndex(index, updated.id, targetId));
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
              updated.name,
            );
          } catch {
            onNotice?.(`Moved “${updated.name}”, but image links inside it could not be updated.`);
          }
          try {
            await updateNoteLinksAfterMove(
              queryClient,
              syncQueue,
              updated.id,
              updated.name,
              fromDir,
              toDir,
            );
          } catch {
            onNotice?.(
              `Moved “${updated.name}”, but links to it in other notes could not be updated.`,
            );
          }
        }
      }
      return updated;
    },
    [backend, queryClient, syncQueue, opsQueue, onNotice],
  );
}
