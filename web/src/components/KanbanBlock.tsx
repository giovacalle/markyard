import { useMemo } from "react";
import { parseKanban } from "../kanban";
import type { FencePluginProps } from "./fencePlugins";
import { KanbanBoard } from "./KanbanBoard";

/** A `kanban` fence: the board, or its source plus an alert when it does not parse. */
export function KanbanBlock({ source }: FencePluginProps) {
  const parsed = useMemo(() => parseKanban(source), [source]);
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
  // Titles may repeat, so a column's position is its id.
  const columns = parsed.columns.map((column, index) => ({
    id: String(index),
    title: column.title,
    cards: column.cards.map((card) => ({
      id: String(card.line),
      text: card.text,
      done: card.done,
    })),
  }));
  return <KanbanBoard columns={columns} />;
}
