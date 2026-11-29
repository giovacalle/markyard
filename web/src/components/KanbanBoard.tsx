import { InlineMarkdown } from "./InlineMarkdown";

export interface KanbanBoardCard {
  id: string;
  /** Inline Markdown. */
  text: string;
  done: boolean;
}

export interface KanbanBoardColumn {
  id: string;
  title: string;
  cards: readonly KanbanBoardCard[];
}

/**
 * A read-only board of columns and cards. It knows nothing about where they come from (a kanban
 * fence today), so another data source can reuse it.
 */
export function KanbanBoard({ columns }: { columns: readonly KanbanBoardColumn[] }) {
  return (
    <section aria-label="Kanban board" className="kanban-board">
      {columns.map((column) => (
        <section key={column.id} aria-label={column.title} className="kanban-column">
          <div className="kanban-column-title">{column.title}</div>
          {column.cards.length === 0 ? (
            <p className="kanban-column-empty">No cards</p>
          ) : (
            <ul className="kanban-cards">
              {column.cards.map((card) => (
                <li
                  key={card.id}
                  className={card.done ? "kanban-card kanban-card-done" : "kanban-card"}
                >
                  <InlineMarkdown text={card.text} />
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
    </section>
  );
}
