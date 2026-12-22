import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuTrigger,
} from "@ui-sdk/react/menu";
import {
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
  memo,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip";
import { MoreHorizontalIcon, PlusIcon } from "./icons";
import { InlineMarkdown } from "./InlineMarkdown";
import {
  ACTIONS_MENU_CONTENT_CLASS,
  KANBAN_CARD_ACTIONS_TRIGGER_CLASS,
  MENU_GROUP_LABEL_CLASS,
  MENU_ITEM_CLASS,
} from "./menuStyles";
import { TOOLTIP_CONTENT_CLASS } from "./tooltipStyles";

/** One labelled value a card shows under its text, e.g. a note's `priority`. */
export interface KanbanBoardCardField {
  label: string;
  value: ReactNode;
}

export interface KanbanBoardCard {
  id: string;
  /** Inline Markdown. */
  text: string;
  done: boolean;
  /** Shown in place of `text`, e.g. a link to a note; it names the card's actions button. */
  content?: ReactNode;
  /** A second, quieter line under the card text, e.g. the note's folder. */
  subtitle?: ReactNode;
  /** Labelled values listed under the text and subtitle, in order; none shows no list. */
  fields?: readonly KanbanBoardCardField[];
  /** False keeps the card in place: its actions are unavailable and it cannot be dragged. */
  movable?: boolean;
  /** Why `movable: false` keeps the card in place, shown in its actions tooltip. */
  pinnedReason?: string;
}

export interface KanbanBoardColumn {
  id: string;
  title: string;
  cards: readonly KanbanBoardCard[];
  /** False when no card may move into the column, by menu or by drop; its cards may still leave. */
  accepts?: boolean;
}

export interface KanbanBoardProps {
  /** The board landmark's name; unique per page, e.g. "Kanban board 2". */
  label?: string;
  columns: readonly KanbanBoardColumn[];
  /**
   * Moves a card to a column (its own included), before its `toIndex`-th card (counted without the moved card;
   * at the end by default). Omit it (with `onAddCard`) for a read-only board.
   */
  onMoveCard?: (cardId: string, toColumnId: string, toIndex?: number) => boolean;
  /** Adds a card with `text` to a column; returns false when the change was rejected. */
  onAddCard?: (columnId: string, text: string) => boolean;
  /** A short status line, e.g. why the last change was rejected. */
  status?: string;
  /** A card whose actions button takes focus, e.g. the card just moved. */
  focusCardId?: string;
  /**
   * Whether cards can be reordered within a column (default true). Without it a drop targets a
   * column only, with no before-card indicator, and `onMoveCard` gets no `toIndex`.
   */
  reorder?: boolean;
  /** Whether columns show an "Add card" button (default true; disabled without `onAddCard`). */
  addCards?: boolean;
  /** Whether cards can be dragged (default true); without it the card menu is the only move path. */
  drag?: boolean;
}

// Board controls sit inside Preview, whose click starts editing; their clicks (and the clicks a
// ui-sdk popup bubbles to its surroundings) stay on the board.
function stopPropagation(event: SyntheticEvent) {
  event.stopPropagation();
}

/** Where a dragged card would land: before `beforeCardId`, or at the end of the column. */
interface DropTarget {
  columnId: string;
  beforeCardId?: string;
  /** Undefined when the board does not reorder: the card goes where its data source puts it. */
  toIndex?: number;
}

const DRAG_THRESHOLD_PX = 4;
const DRAG_X = "--kanban-drag-x";
const DRAG_Y = "--kanban-drag-y";

/**
 * The drop target under `element`, read from the board's `data-kanban-column` (accepting columns
 * only) and `data-kanban-card` markers; null outside them or at the card's own place.
 */
function dropTargetAt(
  board: HTMLElement,
  cardId: string,
  element: EventTarget | null,
  reorder: boolean,
): DropTarget | null {
  if (!(element instanceof Element)) return null;
  const column = element.closest<HTMLElement>("[data-kanban-column]");
  if (column === null || !board.contains(column)) return null;
  if (!reorder) {
    const own = column.querySelector(`[data-kanban-card="${CSS.escape(cardId)}"]`) !== null;
    return own ? null : { columnId: column.dataset.kanbanColumn ?? "" };
  }
  const before = element.closest<HTMLElement>("[data-kanban-card]")?.dataset.kanbanCard;
  if (before === cardId) return null;
  const ids = Array.from(
    column.querySelectorAll<HTMLElement>("[data-kanban-card]"),
    (card) => card.dataset.kanbanCard,
  );
  const others = ids.filter((id) => id !== cardId);
  const toIndex = before === undefined ? others.length : others.indexOf(before);
  if (ids.indexOf(cardId) === toIndex) return null;
  return { columnId: column.dataset.kanbanColumn ?? "", beforeCardId: before, toIndex };
}

// After a drag the browser still clicks where the pointer was released; that click must not
// reach a card link or Preview's click-to-edit. It comes right after pointerup, if at all.
function swallowNextClick() {
  const swallow = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };
  window.addEventListener("click", swallow, { capture: true, once: true });
  setTimeout(() => window.removeEventListener("click", swallow, true), 0);
}

/**
 * Mouse and pen drag and drop of cards (touch keeps scrolling; its move path is the card menu).
 * Targets come from the element under the pointer, so the dragged card ignores the pointer by
 * class; it follows the pointer through CSS custom properties set with CSSOM (strict CSP).
 */
function useCardDrag(
  boardRef: RefObject<HTMLElement | null>,
  onMoveCard: KanbanBoardProps["onMoveCard"],
  reorder: boolean,
) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [target, setTarget] = useState<DropTarget | null>(null);
  const endRef = useRef<(() => void) | null>(null);
  useEffect(() => () => endRef.current?.(), []);

  // Stable while the board's callbacks are, so memoized cards skip a drag's re-renders.
  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>, cardId: string) => {
      const board = boardRef.current;
      if (
        onMoveCard === undefined ||
        board === null ||
        event.pointerType === "touch" ||
        event.button !== 0 ||
        !event.isPrimary ||
        (event.target instanceof Element && event.target.closest("button, input") !== null)
      ) {
        return;
      }
      endRef.current?.();
      const card = event.currentTarget;
      const { pointerId, clientX: startX, clientY: startY } = event;
      // pending until the pointer travels past the threshold; cancelled (Escape) until released.
      let phase: "pending" | "dragging" | "cancelled" = "pending";
      // The drop target last handed to setTarget.
      let shown: DropTarget | null = null;

      const clearFeedback = () => {
        card.style.removeProperty(DRAG_X);
        card.style.removeProperty(DRAG_Y);
        // Chrome writes CSSOM changes back to the attribute lazily; reading it first makes the
        // removal stick instead of leaving an empty style attribute behind.
        if (card.getAttribute("style") === "") card.removeAttribute("style");
        setDraggingId(null);
        setTarget(null);
        shown = null;
      };
      const end = () => {
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onUp);
        document.removeEventListener("pointercancel", onCancel);
        document.removeEventListener("keydown", onKeyDown, true);
        endRef.current = null;
        if (phase === "dragging") clearFeedback();
      };
      function onMove(move: PointerEvent) {
        if (move.pointerId !== pointerId || phase === "cancelled") return;
        const dx = move.clientX - startX;
        const dy = move.clientY - startY;
        if (phase === "pending") {
          if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
          phase = "dragging";
          setDraggingId(cardId);
          window.getSelection()?.removeAllRanges();
        }
        card.style.setProperty(DRAG_X, `${dx}px`);
        card.style.setProperty(DRAG_Y, `${dy}px`);
        const pointerTarget = move.composedPath?.()[0] ?? move.target;
        const next = dropTargetAt(board as HTMLElement, cardId, pointerTarget, reorder);
        // Most moves stay over the same target: no state update, no board re-render.
        if (next?.columnId !== shown?.columnId || next?.beforeCardId !== shown?.beforeCardId) {
          shown = next;
          setTarget(next);
        }
      }
      function onUp(up: PointerEvent) {
        if (up.pointerId !== pointerId) return;
        const dragged = phase !== "pending";
        const pointerTarget = up.composedPath?.()[0] ?? up.target;
        const drop =
          phase === "dragging"
            ? dropTargetAt(board as HTMLElement, cardId, pointerTarget, reorder)
            : null;
        end();
        if (dragged) swallowNextClick();
        if (drop === null) return;
        if (drop.toIndex === undefined) onMoveCard?.(cardId, drop.columnId);
        else onMoveCard?.(cardId, drop.columnId, drop.toIndex);
      }
      function onCancel(cancel: PointerEvent) {
        if (cancel.pointerId === pointerId) end();
      }
      function onKeyDown(key: globalThis.KeyboardEvent) {
        if (key.key !== "Escape" || phase !== "dragging") return;
        // Keep the page-level Escape handlers out of it. The gesture lasts until the release.
        key.preventDefault();
        key.stopPropagation();
        clearFeedback();
        phase = "cancelled";
      }
      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onUp);
      document.addEventListener("pointercancel", onCancel);
      document.addEventListener("keydown", onKeyDown, true);
      endRef.current = end;
    },
    [boardRef, onMoveCard, reorder],
  );

  return { draggingId, target, onPointerDown };
}

function AddCard({
  column,
  onAddCard,
}: {
  column: KanbanBoardColumn;
  onAddCard: KanbanBoardProps["onAddCard"];
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // Closing the input (a card added, or Escape) hands focus back to the button, not to <body>.
  const opened = useRef(false);
  useEffect(() => {
    if (draft !== null) opened.current = true;
    else if (opened.current) {
      opened.current = false;
      buttonRef.current?.focus();
    }
  }, [draft]);
  if (draft === null) {
    return (
      <button
        ref={buttonRef}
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

const Card = memo(function Card({
  card,
  column,
  columns,
  onMoveCard,
  focusActions,
  drag,
  dragging,
  dropBefore,
  onPointerDown,
}: {
  card: KanbanBoardCard;
  column: KanbanBoardColumn;
  columns: readonly KanbanBoardColumn[];
  onMoveCard: KanbanBoardProps["onMoveCard"];
  focusActions: boolean;
  drag: boolean;
  dragging: boolean;
  dropBefore: boolean;
  onPointerDown: (event: ReactPointerEvent<HTMLElement>, cardId: string) => void;
}) {
  const id = useId();
  const actionsRef = useRef<HTMLButtonElement>(null);
  const text = (
    <span id={`${id}-text`} className="kanban-card-text">
      {card.content ?? <InlineMarkdown text={card.text} />}
    </span>
  );
  const fields = card.fields ?? [];
  const movable = onMoveCard !== undefined && card.movable !== false;
  const targets = movable
    ? columns.filter((other) => other.id !== column.id && other.accepts !== false)
    : [];
  const unavailable =
    onMoveCard === undefined
      ? "This board is read-only"
      : !movable
        ? (card.pinnedReason ?? "This card can't be moved")
        : targets.length === 0
          ? "No other column takes this card"
          : undefined;
  useEffect(() => {
    if (focusActions) actionsRef.current?.focus();
  }, [focusActions]);
  const className = [
    "kanban-card",
    card.done && "kanban-card-done",
    movable && drag && "kanban-card-movable",
    dragging && "kanban-card-dragging",
    dropBefore && "kanban-drop-before",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <li
      className={className}
      data-kanban-card={card.id}
      onPointerDown={movable && drag ? (event) => onPointerDown(event, card.id) : undefined}
      // A card link would otherwise start the browser's own link drag.
      onDragStart={movable && drag ? (event) => event.preventDefault() : undefined}
    >
      {/* Strikethrough alone does not reach assistive tech. */}
      {card.done && <span className="sr-only">Done: </span>}
      {/* The trigger is named by the rendered card text, not its Markdown source. */}
      {card.subtitle === undefined && fields.length === 0 ? (
        text
      ) : (
        <div className="kanban-card-body">
          {text}
          {card.subtitle !== undefined && (
            <span className="kanban-card-subtitle">{card.subtitle}</span>
          )}
          {fields.length > 0 && (
            <dl className="kanban-card-fields">
              {fields.map((field, index) => (
                <div key={`${field.label}:${index}`} className="kanban-card-field">
                  <dt>{field.label}</dt>
                  <dd>{field.value}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      )}
      <Menu>
        {/* The card text names the button, so the tooltip only describes it. Unavailable actions
            stay focusable (`aria-disabled`) so the tooltip can say why. */}
        <Tooltip type="description">
          <TooltipTrigger
            render={
              <MenuTrigger
                ref={actionsRef}
                id={`${id}-actions`}
                aria-label="Actions for"
                aria-labelledby={`${id}-actions ${id}-text`}
                disabled={unavailable !== undefined}
                focusableWhenDisabled
                className={`kanban-card-actions ${KANBAN_CARD_ACTIONS_TRIGGER_CLASS}`}
                onClick={stopPropagation}
              />
            }
          >
            <MoreHorizontalIcon className="size-3.5" />
          </TooltipTrigger>
          {/* `kanban-tooltip` styles it inside the editor's shadow root, like `kanban-menu`. */}
          <TooltipContent className={`kanban-tooltip ${TOOLTIP_CONTENT_CLASS}`}>
            {unavailable ?? "Move to another column"}
          </TooltipContent>
        </Tooltip>
        <MenuContent
          align="end"
          aria-labelledby={`${id}-actions ${id}-text`}
          // The semantic class names style the menu where Tailwind cannot reach it: rendered in place,
          // inside the editor's shadow root, when the browser has a top layer (`queryPreviews.ts`).
          className={`kanban-menu ${ACTIONS_MENU_CONTENT_CLASS}`}
          onClick={stopPropagation}
        >
          <MenuGroup>
            <MenuGroupLabel className={`kanban-menu-label ${MENU_GROUP_LABEL_CLASS}`}>
              Move to
            </MenuGroupLabel>
            {targets.map((target) => (
              <MenuItem
                key={target.id}
                className={`kanban-menu-item ${MENU_ITEM_CLASS}`}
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
});

/**
 * A board of columns and cards. It knows nothing about where they come from (a kanban fence
 * today), so another data source can reuse it. Without callbacks its controls are disabled.
 */
export function KanbanBoard({
  label = "Kanban board",
  columns,
  onMoveCard,
  onAddCard,
  status,
  focusCardId,
  reorder = true,
  addCards = true,
  drag = true,
}: KanbanBoardProps) {
  const boardRef = useRef<HTMLElement>(null);
  const { draggingId, target, onPointerDown } = useCardDrag(boardRef, onMoveCard, reorder);
  return (
    <section
      ref={boardRef}
      aria-label={label}
      className={draggingId === null ? "kanban-board" : "kanban-board kanban-board-dragging"}
    >
      {/* Always mounted: a live region inserted together with its text is often not announced. */}
      <p role="status" className="kanban-status">
        {status}
      </p>
      <div className="kanban-columns">
        {columns.map((column) => (
          <section
            key={column.id}
            // Named by the source title: a name taken from the heading follows its CSS uppercase.
            aria-label={column.title}
            data-kanban-column={column.accepts === false ? undefined : column.id}
            className={
              target?.columnId === column.id && target.beforeCardId === undefined
                ? "kanban-column kanban-drop-end"
                : "kanban-column"
            }
          >
            {/* h6: note headings render as h3-h6, so a column never outranks one. */}
            <h6 className="kanban-column-title">{column.title}</h6>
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
                    focusActions={card.id === focusCardId}
                    drag={drag}
                    dragging={card.id === draggingId}
                    dropBefore={target?.beforeCardId === card.id}
                    onPointerDown={onPointerDown}
                  />
                ))}
              </ul>
            )}
            {addCards && <AddCard column={column} onAddCard={onAddCard} />}
          </section>
        ))}
      </div>
    </section>
  );
}
