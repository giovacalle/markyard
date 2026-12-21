// Which cached notes reference each attachment, resolved like the preview renders them (ADR 0008).

import type { VaultIndex } from "./api";
import { attachmentIdsIn } from "./attachmentRefs";
import {
  findMarkdownDestinations,
  indexFolderSegmentsOfFolder,
  parseImageEmbed,
  resolveAttachmentRef,
} from "./attachmentResolver";
import { parseFrontmatter } from "./frontmatter";
import type { VaultDocument } from "./vaultDocuments";
import { maskInlineCode, parseWikilinks, sourceLines } from "./wikilinks";

export interface AttachmentUsageOptions {
  /** Whole-vault index; without it only legacy `/api/files/<id>/blob` URLs resolve. */
  readonly index: VaultIndex | undefined;
  readonly attachmentsFolder: string;
}

/** Every image reference target in `text`: Markdown image destinations and `![[…]]` embeds. */
function imageRefsIn(text: string): string[] {
  const refs: string[] = [];
  if (text.includes("![")) {
    for (const line of sourceLines(text)) {
      if (line.inFence || !line.text.includes("![")) {
        continue;
      }
      const masked = maskInlineCode(line.text);
      for (const dest of findMarkdownDestinations(masked, line.text, "image")) {
        refs.push(dest.rawDest);
      }
    }
  }
  if (text.includes("![[")) {
    const fmEnd = parseFrontmatter(text)?.end ?? 0;
    for (const link of parseWikilinks(text)) {
      if (link.from === 0 || link.from - 1 < fmEnd || text[link.from - 1] !== "!") {
        continue;
      }
      const embed = parseImageEmbed(link.target, link.alias);
      if (embed !== null) {
        refs.push(embed.ref);
      }
    }
  }
  return refs;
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
    const refs = imageRefsIn(doc.text);
    if (refs.length > 0) {
      const parentId = parentOf.get(doc.id);
      const noteDir =
        (parentId === undefined ? null : indexFolderSegmentsOfFolder(index, parentId)) ?? doc.path;
      for (const ref of refs) {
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
