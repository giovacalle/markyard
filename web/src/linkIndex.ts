import type { QueryClient } from "@tanstack/react-query";
import type { VaultIndex } from "./api";
import { indexFolderSegmentsOfFolder, sameSegments } from "./attachmentResolver";
import { extractHeadings, type HeadingItem } from "./commandSearch";
import { rewriteIncomingNoteLinks } from "./noteLinks";
import { getOpenDocument } from "./openDocument";
import type { SyncQueue } from "./syncQueue";
import { VAULT_INDEX_KEY } from "./treeCache";
import {
  readVaultDocuments,
  saveVaultDocument,
  type VaultDocument,
  vaultNotes,
} from "./vaultDocuments";
import {
  backlinkContexts,
  type BacklinkContext,
  canNameInWikilink,
  noteStem,
  resolveWikilink,
  rewriteWikilinks,
  type VaultNote,
  type Wikilink,
} from "./wikilinks";

export interface Backlink {
  note: VaultDocument;
  contexts: BacklinkContext[];
}

function pointsAt(
  targetId: string,
  doc: VaultNote,
  notes: readonly VaultNote[],
): (link: Wikilink) => boolean {
  return (link) =>
    link.target.length > 0 && resolveWikilink(link.target, notes, doc.path)?.id === targetId;
}

/** Notes (other than the target itself) whose wikilinks resolve to `targetId`, with context lines. */
export function findBacklinks(
  targetId: string,
  docs: readonly VaultDocument[],
  notes: readonly VaultNote[],
): Backlink[] {
  // A link only ever resolves to a note with the stem it names, so no other note has to be compared.
  const stemOf = (note: VaultNote) => noteStem(note.name).toLowerCase();
  const target = notes.find((note) => note.id === targetId);
  if (target === undefined) {
    return [];
  }
  const targetStem = stemOf(target);
  const sameStem = notes.filter((note) => stemOf(note) === targetStem);
  const out: Backlink[] = [];
  for (const doc of docs) {
    if (doc.id === targetId || !doc.text.includes("[[")) {
      continue;
    }
    const contexts = backlinkContexts(doc.text, pointsAt(targetId, doc, sameStem));
    if (contexts.length > 0) {
      out.push({ note: doc, contexts });
    }
  }
  return out.sort((a, b) => noteStem(a.note.name).localeCompare(noteStem(b.note.name)));
}

/**
 * Combines cached tree notes with any additional notes present in the vault index so relative note
 * link rewrites can resolve targets even in unexpanded folders.
 */
export function knownVaultNotes(queryClient: QueryClient, index?: VaultIndex): VaultNote[] {
  const fromTree: VaultNote[] = vaultNotes(queryClient);
  const vaultIndex = index ?? queryClient.getQueryData<VaultIndex>(VAULT_INDEX_KEY);
  if (vaultIndex === undefined) {
    return fromTree;
  }
  const seen = new Set(fromTree.map((note) => note.id));
  const merged = [...fromTree];
  for (const file of vaultIndex.files) {
    if (seen.has(file.id)) {
      continue;
    }
    const path = indexFolderSegmentsOfFolder(vaultIndex, file.parentId);
    if (path !== null) {
      seen.add(file.id);
      merged.push({ id: file.id, name: file.name, path });
    }
  }
  return merged;
}

/**
 * The edits that keep links (wikilinks and relative Markdown note links) pointing at a renamed
 * note: `notesBefore` still holds its old name, so links resolve as they did before. Each document
 * produces at most one edit. The renamed note itself is skipped (it is open). Wikilinks stay as
 * they are when they cannot hold the new name.
 */
export function planLinkRewrites(
  renamedId: string,
  newName: string,
  docs: readonly VaultDocument[],
  notesBefore: readonly VaultNote[],
): { doc: VaultDocument; text: string }[] {
  const newStem = noteStem(newName);
  const notesAfter = notesBefore.map((note) =>
    note.id === renamedId ? { ...note, name: newName } : note,
  );
  const out: { doc: VaultDocument; text: string }[] = [];
  for (const doc of docs) {
    if (doc.id === renamedId) {
      continue;
    }
    let text = doc.text;
    let changed = false;
    if (canNameInWikilink(newStem) && text.includes("[[")) {
      const result = rewriteWikilinks(text, pointsAt(renamedId, doc, notesBefore), newStem);
      if (result.count > 0) {
        text = result.text;
        changed = true;
      }
    }
    if (text.includes("](")) {
      const result = rewriteIncomingNoteLinks(text, {
        targetId: renamedId,
        docDir: doc.path,
        notesBefore,
        notesAfter,
      });
      if (result.count > 0) {
        text = result.text;
        changed = true;
      }
    }
    if (changed) {
      out.push({ doc, text });
    }
  }
  return out;
}

/**
 * The edits in other cached notes that keep relative note links pointing at a moved note:
 * `notesBefore` holds its old folder path and `notesAfter` holds its new folder path.
 */
export function planMoveLinkRewrites(
  movedId: string,
  docs: readonly VaultDocument[],
  notesBefore: readonly VaultNote[],
  notesAfter: readonly VaultNote[],
): { doc: VaultDocument; text: string }[] {
  const out: { doc: VaultDocument; text: string }[] = [];
  for (const doc of docs) {
    if (doc.id === movedId || !doc.text.includes("](")) {
      continue;
    }
    const result = rewriteIncomingNoteLinks(doc.text, {
      targetId: movedId,
      docDir: doc.path,
      notesBefore,
      notesAfter,
    });
    if (result.count > 0) {
      out.push({ doc, text: result.text });
    }
  }
  return out;
}

/** The heading a `[[Note#Heading]]` link names (case-insensitive, first match), if present. */
export function findHeading(markdown: string, heading: string): HeadingItem | undefined {
  const wanted = heading.trim().toLowerCase();
  return extractHeadings(markdown).find((item) => item.text.trim().toLowerCase() === wanted);
}

/** The cached notes, each with its unsaved draft as text while it is open. */
async function readCurrentDocuments(queryClient: QueryClient): Promise<VaultDocument[]> {
  const docs = await readVaultDocuments(queryClient);
  return docs.map((doc) => {
    const text = getOpenDocument(doc.id)?.getText();
    return text === undefined ? doc : { ...doc, text };
  });
}

/**
 * Edits the draft of an open note and saves the others through the sync queue. Call it without
 * awaiting after `readCurrentDocuments`, so no typing is lost. Answers how many notes changed.
 */
function applyLinkRewrites(
  syncQueue: SyncQueue,
  edits: readonly { doc: VaultDocument; text: string }[],
): number {
  for (const { doc, text } of edits) {
    const open = getOpenDocument(doc.id);
    if (open !== undefined) {
      open.applyRewrite(text);
    } else {
      saveVaultDocument(syncQueue, doc, text);
    }
  }
  return edits.length;
}

/**
 * After `renamedId` was renamed from `oldName` (the tree cache already holds the new name),
 * rewrites every cached note's links to it. Answers how many notes changed, and how many hold
 * wikilinks to it that were left alone because they cannot hold the new name.
 */
export async function updateLinksAfterRename(
  queryClient: QueryClient,
  syncQueue: SyncQueue,
  renamedId: string,
  oldName: string,
  newName: string,
): Promise<{ updated: number; unnameable: number }> {
  if (oldName === newName) {
    return { updated: 0, unnameable: 0 };
  }
  const notesBefore = knownVaultNotes(queryClient).map((note) =>
    note.id === renamedId ? { ...note, name: oldName } : note,
  );
  const docs = await readCurrentDocuments(queryClient);
  const unnameable = canNameInWikilink(noteStem(newName))
    ? []
    : findBacklinks(renamedId, docs, notesBefore);
  const edits = planLinkRewrites(renamedId, newName, docs, notesBefore);
  return { updated: applyLinkRewrites(syncQueue, edits), unnameable: unnameable.length };
}

/**
 * After `movedId` moved from `fromDir` to `toDir` (the tree cache already holds the new folder),
 * rewrites every other cached note's relative note links to it. Answers how many notes changed.
 */
export async function updateNoteLinksAfterMove(
  queryClient: QueryClient,
  syncQueue: SyncQueue,
  movedId: string,
  movedName: string,
  fromDir: readonly string[],
  toDir: readonly string[],
): Promise<number> {
  if (sameSegments(fromDir, toDir)) {
    return 0;
  }
  const others = knownVaultNotes(queryClient).filter((note) => note.id !== movedId);
  const notesBefore: VaultNote[] = [...others, { id: movedId, name: movedName, path: fromDir }];
  const notesAfter: VaultNote[] = [...others, { id: movedId, name: movedName, path: toDir }];
  const docs = await readCurrentDocuments(queryClient);
  return applyLinkRewrites(syncQueue, planMoveLinkRewrites(movedId, docs, notesBefore, notesAfter));
}
