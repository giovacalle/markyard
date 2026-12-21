// Which cached notes reference each attachment, resolved like the preview renders them (ADR 0008).

import type { VaultIndex } from "./api";
import { attachmentIdsIn } from "./attachmentRefs";
import {
  findImageReferences,
  indexFolderSegmentsOfFolder,
  resolveAttachmentRef,
} from "./attachmentResolver";
import type { VaultDocument } from "./vaultDocuments";

export interface AttachmentUsageOptions {
  /** Whole-vault index; without it only legacy `/api/files/<id>/blob` URLs resolve. */
  readonly index: VaultIndex | undefined;
  readonly attachmentsFolder: string;
}

/**
 * For each referenced attachment id, the cached notes that reference it (in `docs` order). Image
 * references and embeds go through the preview's resolver from the note's folder (relative,
 * vault-rooted and fallback forms); legacy blob URLs count in any form (image, link, bare text).
 */
export function attachmentUsage(
  docs: readonly VaultDocument[],
  { index, attachmentsFolder }: AttachmentUsageOptions,
): Map<string, VaultDocument[]> {
  const parentOf = new Map(index?.files.map((file) => [file.id, file.parentId]));
  const usage = new Map<string, VaultDocument[]>();
  for (const doc of docs) {
    const ids = attachmentIdsIn(doc.text);
    const refs = findImageReferences(doc.text);
    if (refs.length > 0) {
      const parentId = parentOf.get(doc.id);
      const noteDir =
        (parentId === undefined ? null : indexFolderSegmentsOfFolder(index, parentId)) ?? doc.path;
      for (const { ref } of refs) {
        const resolution = resolveAttachmentRef({ ref, noteDir, index, attachmentsFolder });
        if (resolution.status === "resolved") {
          ids.add(resolution.id);
        }
      }
    }
    for (const id of ids) {
      const notes = usage.get(id);
      if (notes === undefined) {
        usage.set(id, [doc]);
      } else {
        notes.push(doc);
      }
    }
  }
  return usage;
}
