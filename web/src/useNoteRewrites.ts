import { QueryClientContext } from "@tanstack/react-query";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { freshNote, liveNote, type VaultDocument } from "./vaultDocuments";

interface TextOverride {
  baseText: string;
  text: string;
}

/** The note open in the editor, whose text is ahead of the vault scan. */
export interface OpenNote {
  id: string | null;
  /** Its text as rendered; undefined falls back to the scanned text. */
  text?: string;
  /** Reads its text at the moment of a rewrite. */
  getText?: () => string | undefined;
}

export interface NoteRewrites {
  /** `docs` with the open note's text and every rewrite the vault scan has not caught up with. */
  docs: VaultDocument[] | null;
  /**
   * Applies `change` to note `id`'s freshest text and shows the result at once. A null `change`
   * refreshes the display from that fresh text instead. Returns the note the change is based on and
   * its new text for the caller to save, or null when there is nothing to save.
   */
  rewrite: (
    id: string,
    change: (fresh: string) => string | null,
  ) => { doc: VaultDocument; text: string } | null;
}

/** Rewrites of scanned notes, displayed until the scan returns a different text for the note. */
export function useNoteRewrites(
  docs: readonly VaultDocument[] | null,
  openNote?: OpenNote,
): NoteRewrites {
  const queryClient = useContext(QueryClientContext);
  const [overrides, setOverrides] = useState<ReadonlyMap<string, TextOverride>>(new Map());
  const openId = openNote?.id ?? null;
  const openText = openNote?.text;

  const docsById = useMemo(() => new Map((docs ?? []).map((doc) => [doc.id, doc])), [docs]);

  // One object per rewritten text, so that rewriting one note leaves the others as they were.
  const rewritten = useRef(new WeakMap<VaultDocument, VaultDocument>());
  const shownDocs = useMemo((): VaultDocument[] | null => {
    if (docs === null) {
      return null;
    }
    return docs.map((doc) => {
      const baseText = sourceText(doc, openId, openText);
      const override = overrides.get(doc.id);
      const text = override?.baseText === baseText ? override.text : baseText;
      if (text === doc.text) {
        return doc;
      }
      let shown = rewritten.current.get(doc);
      if (shown?.text !== text) {
        shown = { ...doc, text };
        rewritten.current.set(doc, shown);
      }
      return shown;
    });
  }, [docs, overrides, openId, openText]);

  // Evict overrides once their source text moves on, so cycling back to an earlier note text
  // (e.g. a discarded check-off, or toggle off -> on from a sibling query block) cannot
  // resurrect them. A rewrite discarded before any scan read it leaves the source text as it was,
  // so an override that the in-memory note no longer holds goes too.
  useEffect(() => {
    if (docs === null) {
      return;
    }
    setOverrides((prev) => {
      const next = new Map(prev);
      for (const [id, override] of prev) {
        const doc = docsById.get(id);
        const live = id === openId ? undefined : liveNote(queryClient, id);
        if (
          doc === undefined ||
          sourceText(doc, openId, openText) !== override.baseText ||
          (live !== undefined && live.text !== override.text)
        ) {
          next.delete(id);
        }
      }
      return next.size === prev.size ? prev : next;
    });
  }, [docs, docsById, openId, openText, queryClient]);

  const rewrite: NoteRewrites["rewrite"] = (id, change) => {
    const doc = docsById.get(id);
    if (doc === undefined) {
      return null;
    }
    const live = id === openId ? (openNote?.getText?.() ?? openText) : undefined;
    const note = live === undefined ? freshNote(queryClient, doc) : { ...doc, text: live };
    const text = change(note.text);
    const baseText = sourceText(doc, openId, openText);
    setOverrides((prev) => new Map(prev).set(id, { baseText, text: text ?? note.text }));
    return text === null ? null : { doc: note, text };
  };

  return { docs: shownDocs, rewrite };
}

/** The text a note shows without overrides: the open note's rendered text, else the scanned one. */
function sourceText(doc: VaultDocument, openId: string | null, openText?: string): string {
  return doc.id === openId && openText !== undefined ? openText : doc.text;
}
