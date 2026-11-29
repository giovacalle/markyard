import { useMemo, useState } from "react";
import { addCard, moveCard, parseKanban } from "../kanban";
import type { FencePluginProps } from "./fencePlugins";
import { KanbanBoard } from "./KanbanBoard";

const STALE = "This board changed before your edit. Try again.";

/**
 * A `kanban` fence: the board, or its source plus an alert when it does not parse. With `rewrite`
 * (ADR 0006 `rewrite-own-fence`) cards can be moved and added; the board keeps no optimistic state
 * and always shows `source`, so a rejected change leaves it showing the current text.
 */
export function KanbanBlock({ source, rewrite }: FencePluginProps) {
  const parsed = useMemo(() => parseKanban(source), [source]);
  // The source a change was rejected for: the notice clears itself once the source moves on.
  const [staleSource, setStaleSource] = useState<string | null>(null);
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
    setStaleSource(source);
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
      columns={columns}
      status={staleSource === source ? STALE : undefined}
      onMoveCard={
        rewrite &&
        ((cardId, toColumnId) => {
          const card = cards.get(cardId);
          return propose(card ? moveCard(source, card, Number(toColumnId)) : null);
        })
      }
      onAddCard={rewrite && ((columnId, text) => propose(addCard(source, Number(columnId), text)))}
    />
  );
}
