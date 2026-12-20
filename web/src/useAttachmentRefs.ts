import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { fetchVaultIndex, type UploadedAttachment, type VaultIndex } from "./api";
import {
  findFolderIdInIndex,
  hasImageEmbed,
  hasResolvableImageRef,
  type ImageResolver,
  indexFolderSegmentsOfNote,
  relativeReference,
  resolveAttachmentRef,
} from "./attachmentResolver";
import { folderPathSegments } from "./folderPath";
import { upsertCachedVaultIndexImage, writeCachedVaultIndex } from "./localCache";
import { type OpsQueue, useOptionalOpsQueue } from "./opsQueue";
import { useSettings } from "./settings";
import { upsertVaultIndexImage, useNodeFolderSegments, VAULT_INDEX_KEY } from "./treeCache";

export interface AttachmentHelpers {
  readonly resolve: ImageResolver;
  readonly referenceFor: (uploaded: UploadedAttachment) => string;
  readonly recordUpload: (uploaded: UploadedAttachment) => void;
}

/** Shared React Query options for the whole-vault index (persisted raw, overlaid with pending ops). */
export function vaultIndexQueryOptions(opsQueue: OpsQueue | null) {
  return queryOptions({
    queryKey: VAULT_INDEX_KEY,
    queryFn: async ({ signal }) => {
      const raw = await fetchVaultIndex(signal);
      void writeCachedVaultIndex(raw);
      return opsQueue === null ? raw : opsQueue.overlayVaultIndex(raw);
    },
    staleTime: 60_000,
    retry: false,
  });
}

/**
 * Resolves relative attachment references and Obsidian image embeds, and formats/records new image
 * uploads for an open note. Fetches `GET /api/vault/index` lazily only when the note contains a
 * non-legacy, non-external image reference or image embed (so plain notes and legacy-only notes
 * make zero extra requests).
 */
export function useAttachmentRefs(fileId: string, text: string): AttachmentHelpers {
  const queryClient = useQueryClient();
  const opsQueue = useOptionalOpsQueue();
  const settings = useSettings();
  const treeNoteDir = useNodeFolderSegments(fileId);
  const needsIndex = useMemo(() => hasResolvableImageRef(text) || hasImageEmbed(text), [text]);
  const {
    data: index,
    isError,
    fetchStatus,
  } = useQuery({
    ...vaultIndexQueryOptions(opsQueue),
    enabled: needsIndex,
  });
  const indexUnavailable =
    needsIndex && index === undefined && (isError || fetchStatus === "paused");
  const noteDir = useMemo(
    () => treeNoteDir ?? indexFolderSegmentsOfNote(index, fileId),
    [treeNoteDir, index, fileId],
  );
  const attachmentsFolder = settings.attachmentsFolder;

  return useMemo<AttachmentHelpers>(
    () => ({
      resolve: (ref) =>
        resolveAttachmentRef({
          ref,
          noteDir,
          index,
          indexUnavailable,
          attachmentsFolder,
        }),
      referenceFor: (uploaded) =>
        relativeReference(noteDir, [...folderPathSegments(attachmentsFolder), uploaded.name]),
      recordUpload: (uploaded) => {
        const cached = queryClient.getQueryData<VaultIndex>(VAULT_INDEX_KEY);
        if (cached === undefined) {
          return;
        }
        const parentId = findFolderIdInIndex(cached, folderPathSegments(attachmentsFolder));
        if (parentId !== undefined) {
          const now = new Date().toISOString();
          const entry = {
            id: uploaded.id,
            name: uploaded.name,
            parentId,
            modifiedTime: now,
            createdTime: now,
          };
          upsertVaultIndexImage(queryClient, entry);
          void upsertCachedVaultIndexImage(entry);
        } else {
          void queryClient.invalidateQueries({ queryKey: VAULT_INDEX_KEY });
        }
      },
    }),
    [noteDir, index, indexUnavailable, attachmentsFolder, queryClient],
  );
}
