import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { addCard, moveCard, parseKanban } from "../kanban";
import type { FencePluginProps } from "./fencePlugins";
import { KanbanBoard } from "./KanbanBoard";

const STALE = "This board changed before your edit. Try again.";

/** The id (body line) of the card `moveCard` just placed in column `toColumn` of `next`. */
function movedCardId(next: string, toColumn: number, toIndex: number | undefined): string {
  const parsed = parseKanban(next);
  const cards = parsed.ok ? (parsed.columns[toColumn]?.cards ?? []) : [];
  return String((toIndex === undefined ? cards.at(-1) : cards[toIndex])?.line);
}

/**
 * A `kanban` fence: the board, or its source plus an alert when it does not parse. With `rewrite`
 * (ADR 0006 `rewrite-own-fence`) cards can be moved and added; the board keeps no optimistic state
 * and always shows `source`, so a rejected change leaves it showing the current text.
 */
export function KanbanBlock({ source, ordinal, rewrite, onContentChange }: FencePluginProps) {
  const parsed = useMemo(() => parseKanban(source), [source]);
  // The source a change was rejected for: the notice clears itself once the source moves on.
  const [staleSource, setStaleSource] = useState<string | null>(null);
  // A drag's closure holds the source of the render it started in; a rejection is recorded against
  // the source shown now, or a remote edit of this fence would hide the notice at once.
  const currentSource = useRef(source);
  useLayoutEffect(() => {
    currentSource.current = source;
    onContentChange?.();
  }, [source, onContentChange]);
  // Card ids are body lines, so a moved card is found again by its line in the source it moved to.
  const [moved, setMoved] = useState<{ source: string; cardId: string } | null>(null);
  if (!parsed.ok) {
    return (
      <div role="alert" className="kanban-error">
        <p>{parsed.error}</p>
        <pre>
          <code>{source}</code>
        </pre>
      </div>
    );
  }
  const propose = (next: string | null): boolean => {
    if (next !== null && rewrite?.(next)) return true;
    setStaleSource(currentSource.current);
    return false;
  };
  const cards = new Map(
    parsed.columns.flatMap((column) => column.cards).map((card) => [String(card.line), card]),
  );
  // Titles may repeat, so a column's position is its id; a card's body line is its id.
  const columns = parsed.columns.map((column, index) => ({
    id: String(index),
    title: column.title,
    cards: column.cards.map((card) => ({
      id: String(card.line),
      text: card.text,
      done: card.done,
    })),
  }));
  return (
    <KanbanBoard
      label={ordinal > 1 ? `Kanban board ${ordinal}` : "Kanban board"}
      columns={columns}
      status={staleSource === source ? STALE : undefined}
      focusCardId={moved?.source === source ? moved.cardId : undefined}
      onMoveCard={
        rewrite &&
        ((cardId, toColumnId, toIndex) => {
          const card = cards.get(cardId);
          const next = card ? moveCard(source, card, Number(toColumnId), toIndex) : null;
          if (!propose(next) || next === null) return false;
          setMoved({ source: next, cardId: movedCardId(next, Number(toColumnId), toIndex) });
          return true;
        })
      }
      onAddCard={rewrite && ((columnId, text) => propose(addCard(source, Number(columnId), text)))}
    />
  );
}
