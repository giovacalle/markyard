import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuTrigger,
} from "@ui-sdk/react/menu";
import { type KeyboardEvent, type SyntheticEvent, useId, useState } from "react";
import { MoreHorizontalIcon, PlusIcon } from "./icons";
import { InlineMarkdown } from "./InlineMarkdown";
import {
  ACTIONS_MENU_CONTENT_CLASS,
  ACTIONS_MENU_TRIGGER_CLASS,
  MENU_GROUP_LABEL_CLASS,
  MENU_ITEM_CLASS,
} from "./menuStyles";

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

export interface KanbanBoardProps {
  columns: readonly KanbanBoardColumn[];
  /** Moves a card to the end of another column; omit (with `onAddCard`) for a read-only board. */
  onMoveCard?: (cardId: string, toColumnId: string) => boolean;
  /** Adds a card with `text` to a column; returns false when the change was rejected. */
  onAddCard?: (columnId: string, text: string) => boolean;
  /** A short status line, e.g. why the last change was rejected. */
  status?: string;
}

// Board controls sit inside Preview, whose click starts editing; their clicks (and the clicks a
// ui-sdk popup bubbles to its surroundings) stay on the board.
function stopPropagation(event: SyntheticEvent) {
  event.stopPropagation();
}

function AddCard({
  column,
  onAddCard,
}: {
  column: KanbanBoardColumn;
  onAddCard: KanbanBoardProps["onAddCard"];
}) {
  const [draft, setDraft] = useState<string | null>(null);
  if (draft === null) {
    return (
      <button
        type="button"
        className="kanban-add"
        aria-label={`Add card to ${column.title}`}
        disabled={onAddCard === undefined}
        onClick={(event) => {
          event.stopPropagation();
          setDraft("");
        }}
      >
        <PlusIcon className="size-3.5" aria-hidden="true" />
        Add card
      </button>
    );
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      // Keep the page-level Escape (leave Edit mode) out of it.
      event.preventDefault();
      event.stopPropagation();
      setDraft(null);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (draft.trim() !== "" && onAddCard?.(column.id, draft)) setDraft(null);
    }
  };
  return (
    <input
      type="text"
      className="kanban-add-input"
      aria-label={`New card in ${column.title}`}
      placeholder="Card text, Enter to add"
      autoFocus
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onKeyDown={onKeyDown}
      onClick={stopPropagation}
    />
  );
}

function Card({
  card,
  column,
  columns,
  onMoveCard,
}: {
  card: KanbanBoardCard;
  column: KanbanBoardColumn;
  columns: readonly KanbanBoardColumn[];
  onMoveCard: KanbanBoardProps["onMoveCard"];
}) {
  const id = useId();
  const targets = columns.filter((other) => other.id !== column.id);
  return (
    <li className={card.done ? "kanban-card kanban-card-done" : "kanban-card"}>
      {/* The trigger is named by the rendered card text, not its Markdown source. */}
      <span id={`${id}-text`} className="kanban-card-text">
        <InlineMarkdown text={card.text} />
      </span>
      <Menu>
        <MenuTrigger
          id={`${id}-actions`}
          aria-label="Actions for"
          aria-labelledby={`${id}-actions ${id}-text`}
          title="Card actions"
          disabled={onMoveCard === undefined || targets.length === 0}
          className={`kanban-card-actions ${ACTIONS_MENU_TRIGGER_CLASS}`}
          onClick={stopPropagation}
        >
          <MoreHorizontalIcon className="size-3.5" />
        </MenuTrigger>
        <MenuContent
          align="end"
          aria-labelledby={`${id}-actions ${id}-text`}
          className={ACTIONS_MENU_CONTENT_CLASS}
          onClick={stopPropagation}
        >
          <MenuGroup>
            <MenuGroupLabel className={MENU_GROUP_LABEL_CLASS}>Move to</MenuGroupLabel>
            {targets.map((target) => (
              <MenuItem
                key={target.id}
                className={MENU_ITEM_CLASS}
                onSelect={() => onMoveCard?.(card.id, target.id)}
              >
                {target.title}
              </MenuItem>
            ))}
          </MenuGroup>
        </MenuContent>
      </Menu>
    </li>
  );
}

/**
 * A board of columns and cards. It knows nothing about where they come from (a kanban fence
 * today), so another data source can reuse it. Without callbacks its controls are disabled.
 */
export function KanbanBoard({ columns, onMoveCard, onAddCard, status }: KanbanBoardProps) {
  return (
    <section aria-label="Kanban board" className="kanban-board">
      {status !== undefined && (
        <p role="status" className="kanban-status">
          {status}
        </p>
      )}
      <div className="kanban-columns">
        {columns.map((column) => (
          <section key={column.id} aria-label={column.title} className="kanban-column">
            <div className="kanban-column-title">{column.title}</div>
            {column.cards.length === 0 ? (
              <p className="kanban-column-empty">No cards</p>
            ) : (
              <ul className="kanban-cards">
                {column.cards.map((card) => (
                  <Card
                    key={card.id}
                    card={card}
                    column={column}
                    columns={columns}
                    onMoveCard={onMoveCard}
                  />
                ))}
              </ul>
            )}
            <AddCard column={column} onAddCard={onAddCard} />
          </section>
        ))}
      </div>
    </section>
  );
}
