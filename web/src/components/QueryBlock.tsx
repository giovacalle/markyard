import { QueryClientContext } from "@tanstack/react-query";
import { Checkbox, CheckboxIndicator } from "@ui-sdk/react/checkbox";
import {
  createContext,
  memo,
  type ReactNode,
  useContext,
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useState,
} from "react";
import { type PkmApi, usePkm } from "../pkm";
import { type BoardCardMove, canMoveBoardCard, moveBoardCard } from "../queryBoardMove";
import {
  boardColumns,
  executeQuery,
  type FieldValue,
  hasFieldValue,
  type NoteQueryRow,
  parseQuery,
  type QueryResult,
  type TaskQueryRow,
} from "../queryEngine";
import { formatModifiedDate, formatQueryCountLabel, formatQueryFooter } from "../queryFormat";
import { type SyncQueue, SyncQueueContext } from "../syncQueue";
import { toggleTaskIfUnchanged } from "../taskToggle";
import { useVaultDocuments } from "../useVaultDocuments";
import { freshNoteText, saveVaultDocument, type VaultDocument } from "../vaultDocuments";
import { CheckIcon } from "./icons";
import { InlineMarkdown } from "./InlineMarkdown";
import { KanbanBoard, type KanbanBoardColumn } from "./KanbanBoard";

interface TextOverride {
  baseText: string;
  text: string;
}

const STALE_MOVE = "This note changed before your edit. Try again.";

/** A board move: the card's note, the column it was rendered in, and the target column. */
interface BoardMove {
  row: NoteQueryRow;
  fromColumnId: string;
  to: { id: string; title: string };
}

function NoteLink({
  id,
  title,
  pkm,
  className = "wikilink",
}: {
  id: string;
  title: string;
  pkm: PkmApi | null;
  className?: string;
}) {
  if (pkm === null) {
    return <span className={className}>{title}</span>;
  }
  return (
    <a
      href={`/?file=${encodeURIComponent(id)}`}
      className={className}
      data-note-id={id}
      onClick={(event) => {
        event.stopPropagation();
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) {
          return;
        }
        event.preventDefault();
        pkm.openNote(id);
      }}
    >
      {title}
    </a>
  );
}

function renderCellValue(
  row: NoteQueryRow | TaskQueryRow,
  column: string,
  pkm: PkmApi | null,
): ReactNode {
  const lower = column.toLowerCase();
  if (lower === "title") {
    return <NoteLink id={row.id} title={row.title} pkm={pkm} />;
  }
  const value: FieldValue = row.getField(column);
  if (value === undefined || value === "") {
    return <span className="query-block-muted">—</span>;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return <span className="query-block-muted">—</span>;
    }
    if (lower === "tags") {
      return (
        <span className="query-block-tags">
          {value.map((tag) => (
            <span key={tag} className="query-block-tag">
              #{tag}
            </span>
          ))}
        </span>
      );
    }
    return value.join(", ");
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (row.kind === "task" && lower === "text") {
    return <InlineMarkdown text={row.text} sourceId={row.id} />;
  }
  if (typeof value === "string" && lower === "modified") {
    return formatModifiedDate(value);
  }
  return String(value);
}

function TaskItem({
  row,
  pkm,
  canToggle,
  onToggle,
}: {
  row: TaskQueryRow;
  pkm: PkmApi | null;
  canToggle: boolean;
  onToggle: () => void;
}) {
  const textId = useId();
  const label =
    row.text.trim() === "" ? { "aria-label": "Task item" } : { "aria-labelledby": textId };
  return (
    <li className="query-block-task-item">
      {/* Labelled by the rendered text so the accessible name is plain text, not Markdown. */}
      <Checkbox
        {...label}
        checked={row.done}
        disabled={!canToggle}
        onClick={(event) => event.stopPropagation()}
        onCheckedChange={onToggle}
        className="query-block-checkbox"
      >
        <CheckboxIndicator className="query-block-checkbox-indicator">
          <CheckIcon className="size-3" strokeWidth={2.5} />
        </CheckboxIndicator>
      </Checkbox>
      <span
        id={textId}
        className={
          row.done ? "query-block-task-text query-block-task-done" : "query-block-task-text"
        }
      >
        <InlineMarkdown text={row.text} sourceId={row.id} />
      </span>
      {row.due !== undefined && <span className="query-block-due">@{row.due}</span>}
      <NoteLink
        id={row.id}
        title={row.title}
        pkm={pkm}
        className="wikilink query-block-source-link"
      />
    </li>
  );
}

/**
 * A board of the notes, one card per note: its title link, folder, and the view's card fields the
 * note has, formatted like table cells. With `onMove` a card moves
 * to a value column (by menu, and by drag with `drag`); "No <field>" is a source only and
 * "Multiple values" neither source nor target. Cards are ids of notes, so each note shows once.
 */
function QueryBoard({
  view,
  rows,
  pkm,
  ordinal,
  pinnedReason,
  onMove,
  drag,
  status,
  focusCardId,
}: {
  view: Extract<QueryResult["view"], { kind: "board" }>;
  rows: NoteQueryRow[];
  pkm: PkmApi | null;
  ordinal: number;
  /** Why `row` cannot be moved, or undefined when it can. */
  pinnedReason: (row: NoteQueryRow) => string | undefined;
  onMove?: (move: BoardMove) => boolean;
  drag: boolean;
  status?: string;
  focusCardId?: string;
}) {
  const grouped = boardColumns(view, rows);
  const columns = grouped.map((column): KanbanBoardColumn => ({
    id: column.id,
    title: column.title,
    accepts: column.kind === "value",
    cards: column.rows.map((row) => {
      const pinned =
        column.kind === "multiple"
          ? `This note has more than one "${view.field}" value`
          : pinnedReason(row);
      return {
        id: row.id,
        text: row.title,
        done: false,
        content: <NoteLink id={row.id} title={row.title} pkm={pkm} />,
        subtitle: row.folder.length > 0 ? row.folder : undefined,
        fields: view.fields
          .filter((field) => hasFieldValue(row.getField(field.field)))
          .map((field) => ({ label: field.label, value: renderCellValue(row, field.field, pkm) })),
        movable: pinned === undefined,
        pinnedReason: pinned,
      };
    }),
  }));
  const moveCard = (cardId: string, toColumnId: string): boolean => {
    const from = grouped.find((column) => column.rows.some((row) => row.id === cardId));
    const row = from?.rows.find((candidate) => candidate.id === cardId);
    const to = grouped.find((column) => column.id === toColumnId);
    if (onMove === undefined || from === undefined || row === undefined || to === undefined) {
      return false;
    }
    return onMove({ row, fromColumnId: from.id, to: { id: to.id, title: to.title } });
  };
  return (
    <div className="query-block-board">
      <KanbanBoard
        label={ordinal > 1 ? `Query board ${ordinal}` : "Query board"}
        columns={columns}
        onMoveCard={onMove && moveCard}
        status={status}
        focusCardId={focusCardId}
        reorder={false}
        addCards={false}
        drag={drag}
      />
    </div>
  );
}

function QueryBlockContent({
  source,
  ordinal = 1,
  docs,
  pkm,
  syncQueue,
  currentNoteText,
  getCurrentNoteText,
  live = false,
  inEditor = false,
  onToggleTask,
  onContentChange,
}: {
  source: string;
  ordinal?: number;
  docs: readonly VaultDocument[] | null;
  pkm: PkmApi | null;
  syncQueue: SyncQueue | null;
  currentNoteText?: string;
  getCurrentNoteText?: () => string | undefined;
  live?: boolean;
  inEditor?: boolean;
  onToggleTask?: (nextText: string) => void;
  onContentChange?: () => void;
}) {
  const queryClient = useContext(QueryClientContext);
  const parsed = useMemo(() => parseQuery(source), [source]);
  const [overrides, setOverrides] = useState<ReadonlyMap<string, TextOverride>>(new Map());
  const [boardStatus, setBoardStatus] = useState<string | undefined>(undefined);
  // The card just moved and the note text it moved in: its actions button takes focus.
  const [movedCard, setMovedCard] = useState<{ id: string; text: string } | null>(null);

  const effectiveDocs = useMemo((): VaultDocument[] | null => {
    if (docs === null) {
      return null;
    }
    const currentFileId = pkm?.currentFileId ?? null;
    return docs.map((doc) => {
      const baseText =
        currentFileId !== null && doc.id === currentFileId && currentNoteText !== undefined
          ? currentNoteText
          : doc.text;
      const override = overrides.get(doc.id);
      const text =
        override !== undefined && override.baseText === baseText ? override.text : baseText;
      return text === doc.text ? doc : { ...doc, text };
    });
  }, [docs, overrides, pkm?.currentFileId, currentNoteText]);

  const docsById = useMemo(() => new Map((docs ?? []).map((doc) => [doc.id, doc])), [docs]);

  // Evict display overrides once their source text moves on, so cycling back to an earlier
  // note text (e.g. toggle off -> toggle on from a sibling query block) cannot resurrect them.
  useEffect(() => {
    if (docs === null) {
      return;
    }
    const currentFileId = pkm?.currentFileId ?? null;
    setOverrides((prev) => {
      if (prev.size === 0) {
        return prev;
      }
      let changed = false;
      const next = new Map(prev);
      for (const [id, override] of prev) {
        const doc = docsById.get(id);
        const baseText =
          doc === undefined
            ? undefined
            : currentFileId !== null && id === currentFileId && currentNoteText !== undefined
              ? currentNoteText
              : doc.text;
        if (baseText !== override.baseText) {
          next.delete(id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [docs, docsById, pkm?.currentFileId, currentNoteText]);

  const result = useMemo((): QueryResult | null => {
    if (!parsed.ok || effectiveDocs === null) {
      return null;
    }
    return executeQuery(parsed.query, effectiveDocs);
  }, [parsed, effectiveDocs]);

  useEffect(() => {
    onContentChange?.();
  }, [onContentChange, parsed, result, effectiveDocs]);

  const regionLabel = live ? "Query live preview" : "Query results";

  if (!parsed.ok) {
    return (
      <div role={live ? "status" : "alert"} className="query-block-error">
        <p className="query-block-error-message">{parsed.error}</p>
        <pre>
          <code>{source}</code>
        </pre>
      </div>
    );
  }

  if (result === null || effectiveDocs === null) {
    return (
      <section className="query-block" data-slot="query-block" aria-label={regionLabel}>
        <p role="status" className="query-block-empty">
          Running query…
        </p>
      </section>
    );
  }

  // Task toggles and board moves write the note: the current one through the whole-note callback
  // (undoable in Edit mode), others through the sync queue (ADR 0006 built-in query exception).
  const canWrite = onToggleTask !== undefined && syncQueue !== null;

  /**
   * Rewrites note `id` with `change` applied to its freshest text (the live editor text for the
   * current note, the query cache for others); a null change writes nothing and refreshes the
   * display from that fresh text instead. Either way the display moves on at once through an override.
   */
  const writeNote = (id: string, change: (fresh: string) => string | null): string | null => {
    const original = docsById.get(id);
    if (!canWrite || original === undefined) {
      return null;
    }
    const isCurrent = id === pkm?.currentFileId;
    const baseText = isCurrent && currentNoteText !== undefined ? currentNoteText : original.text;
    const liveCurrent = isCurrent ? (getCurrentNoteText?.() ?? currentNoteText) : undefined;
    const fresh =
      isCurrent && liveCurrent !== undefined ? liveCurrent : freshNoteText(queryClient, original);
    const next = change(fresh);
    setOverrides((prev) => new Map(prev).set(id, { baseText, text: next ?? fresh }));
    if (next === null) {
      return null;
    }
    if (isCurrent) {
      onToggleTask(next);
    } else {
      saveVaultDocument(syncQueue, original, next);
    }
    return next;
  };

  const toggleTask = (row: TaskQueryRow) => {
    writeNote(row.id, (fresh) => toggleTaskIfUnchanged(fresh, row));
  };

  const effectiveTextById = new Map(effectiveDocs.map((doc) => [doc.id, doc.text]));
  const boardField = result.view.kind === "board" ? result.view.field : "";
  const unwritable = `This note's "${boardField}" property can't be changed from the board`;
  const pinnedReason = (row: NoteQueryRow) =>
    canMoveBoardCard(effectiveTextById.get(row.id) ?? "", boardField) ? undefined : unwritable;
  const moveCard = ({ row, fromColumnId, to }: BoardMove): boolean => {
    let outcome: BoardCardMove["kind"] | undefined;
    const next = writeNote(row.id, (fresh) => {
      const move = moveBoardCard(fresh, boardField, fromColumnId, to.title);
      outcome = move.kind;
      return move.kind === "moved" ? move.text : null;
    });
    setBoardStatus(
      outcome === "stale" ? STALE_MOVE : outcome === "unwritable" ? `${unwritable}.` : undefined,
    );
    setMovedCard(next === null ? null : { id: row.id, text: next });
    return next !== null;
  };

  const totalKnownNotes = pkm?.notes.length ?? effectiveDocs.length;
  const footer = formatQueryFooter(result, effectiveDocs.length, totalKnownNotes);

  return (
    <section className="query-block" data-slot="query-block" aria-label={regionLabel}>
      {result.view.kind === "count" ? (
        <div className="query-block-count">
          <span className="query-block-count-value">{result.totalMatched}</span>
          <span className="query-block-count-label">
            {formatQueryCountLabel(result.type, result.totalMatched)}
          </span>
        </div>
      ) : result.rows.length === 0 &&
        !(result.view.kind === "board" && result.view.values.length > 0) ? (
        <p className="query-block-empty">No matching {result.type}.</p>
      ) : result.view.kind === "board" && result.type === "notes" ? (
        <QueryBoard
          view={result.view}
          rows={result.rows}
          pkm={pkm}
          ordinal={ordinal}
          pinnedReason={pinnedReason}
          onMove={canWrite ? moveCard : undefined}
          drag={!inEditor}
          status={boardStatus}
          focusCardId={
            movedCard !== null && effectiveTextById.get(movedCard.id) === movedCard.text
              ? movedCard.id
              : undefined
          }
        />
      ) : result.view.kind === "table" ? (
        <div className="query-block-table-wrap">
          <table className="query-block-table">
            <thead>
              <tr>
                {result.view.columns.map((col, index) => (
                  <th key={`${col.field}:${col.label}:${index}`} scope="col">
                    {col.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {result.rows.map((row) => (
                <tr key={row.kind === "task" ? `${row.id}:${row.offset}` : row.id}>
                  {result.view.kind === "table" &&
                    result.view.columns.map((col, index) => (
                      <td key={`${col.field}:${col.label}:${index}`}>
                        {renderCellValue(row, col.field, pkm)}
                      </td>
                    ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : result.view.kind === "tasks" && result.type === "tasks" ? (
        <ul className="query-block-tasks">
          {result.rows.map((row) => (
            <TaskItem
              key={`${row.id}:${row.offset}`}
              row={row}
              pkm={pkm}
              canToggle={canWrite}
              onToggle={() => toggleTask(row)}
            />
          ))}
        </ul>
      ) : (
        <ul className="query-block-list">
          {result.type === "notes"
            ? result.rows.map((row) => (
                <li key={row.id} className="query-block-list-item">
                  <NoteLink id={row.id} title={row.title} pkm={pkm} />
                  {row.folder.length > 0 && (
                    <span className="query-block-folder">{row.folder}</span>
                  )}
                </li>
              ))
            : result.rows.map((row) => (
                <li key={`${row.id}:${row.offset}`} className="query-block-list-item">
                  <span
                    className={
                      row.done
                        ? "query-block-task-text query-block-task-done"
                        : "query-block-task-text"
                    }
                  >
                    {/* No checkbox in this view, so the done state is spoken, not only styled. */}
                    {row.done && <span className="sr-only">Done: </span>}
                    <InlineMarkdown text={row.text} sourceId={row.id} />
                  </span>
                  <NoteLink
                    id={row.id}
                    title={row.title}
                    pkm={pkm}
                    className="wikilink query-block-source-link"
                  />
                </li>
              ))}
        </ul>
      )}
      <p className="query-block-meta">{footer}</p>
    </section>
  );
}

const SharedVaultDocsContext = createContext<readonly VaultDocument[] | null | undefined>(
  undefined,
);

function VaultDocsSubscription({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const docs = useVaultDocuments(enabled);
  return <SharedVaultDocsContext.Provider value={docs}>{children}</SharedVaultDocsContext.Provider>;
}

/**
 * Shares a single `useVaultDocuments()` scan across every `QueryBlock` rendered inside a note
 * so multi-query dashboards do not multiply IndexedDB scans.
 */
export function QueryVaultDocumentsProvider({
  enabled = true,
  children,
}: {
  enabled?: boolean;
  children: ReactNode;
}) {
  const queryClient = useContext(QueryClientContext);
  if (!queryClient) {
    return <SharedVaultDocsContext.Provider value={[]}>{children}</SharedVaultDocsContext.Provider>;
  }
  return <VaultDocsSubscription enabled={enabled}>{children}</VaultDocsSubscription>;
}

function VaultQueryBlock({
  source,
  ordinal,
  pkm,
  syncQueue,
  currentNoteText,
  getCurrentNoteText,
  live,
  inEditor,
  onToggleTask,
  onContentChange,
}: {
  source: string;
  /** 1-based position among the note's query fences, naming each board uniquely. */
  ordinal?: number;
  pkm: PkmApi | null;
  syncQueue: SyncQueue | null;
  currentNoteText?: string;
  getCurrentNoteText?: () => string | undefined;
  live?: boolean;
  inEditor?: boolean;
  onToggleTask?: (nextText: string) => void;
  onContentChange?: () => void;
}) {
  const docs = useVaultDocuments();
  return (
    <QueryBlockContent
      source={source}
      ordinal={ordinal}
      docs={docs}
      pkm={pkm}
      syncQueue={syncQueue}
      currentNoteText={currentNoteText}
      getCurrentNoteText={getCurrentNoteText}
      live={live}
      inEditor={inEditor}
      onToggleTask={onToggleTask}
      onContentChange={onContentChange}
    />
  );
}

/**
 * Renders a declarative ` ```query ` fenced code block live against locally cached notes. Memoized:
 * the editor around it renders on every keystroke.
 */
export const QueryBlock = memo(function QueryBlock({
  source,
  ordinal,
  currentNoteText,
  getCurrentNoteText,
  live,
  inEditor,
  onToggleTask,
  onContentChange,
}: {
  source: string;
  /** 1-based position among the note's query fences, naming each board uniquely. */
  ordinal?: number;
  currentNoteText?: string;
  getCurrentNoteText?: () => string | undefined;
  live?: boolean;
  /** Rendered in an Edit-mode editor widget: board cards move through their menu only, no drag. */
  inEditor?: boolean;
  onToggleTask?: (nextText: string) => void;
  onContentChange?: () => void;
}) {
  // Typing in the fence stays urgent; the query runs over the vault once it can.
  const deferredSource = useDeferredValue(source);
  // An edit undone before the deferred render changes no result, but the widget reserved its height.
  useEffect(() => {
    if (source === deferredSource) {
      onContentChange?.();
    }
  }, [source, deferredSource, onContentChange]);
  const queryClient = useContext(QueryClientContext);
  const sharedDocs = useContext(SharedVaultDocsContext);
  const pkm = usePkm();
  const syncQueue = useContext(SyncQueueContext);

  if (sharedDocs !== undefined) {
    return (
      <QueryBlockContent
        source={deferredSource}
        ordinal={ordinal}
        docs={sharedDocs}
        pkm={pkm}
        syncQueue={syncQueue}
        currentNoteText={currentNoteText}
        getCurrentNoteText={getCurrentNoteText}
        live={live}
        inEditor={inEditor}
        onToggleTask={onToggleTask}
        onContentChange={onContentChange}
      />
    );
  }
  if (!queryClient) {
    return (
      <QueryBlockContent
        source={deferredSource}
        ordinal={ordinal}
        docs={[]}
        pkm={pkm}
        syncQueue={syncQueue}
        currentNoteText={currentNoteText}
        getCurrentNoteText={getCurrentNoteText}
        live={live}
        inEditor={inEditor}
        onToggleTask={onToggleTask}
        onContentChange={onContentChange}
      />
    );
  }
  return (
    <VaultQueryBlock
      source={deferredSource}
      ordinal={ordinal}
      pkm={pkm}
      syncQueue={syncQueue}
      currentNoteText={currentNoteText}
      getCurrentNoteText={getCurrentNoteText}
      live={live}
      inEditor={inEditor}
      onToggleTask={onToggleTask}
      onContentChange={onContentChange}
    />
  );
});
