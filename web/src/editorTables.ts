// Live GFM table grid widgets inside the CodeMirror editor:
// - Top-level `Table` nodes fold into a block replace decoration when no selection range touches
//   the table's lines, mirroring `fencePreviews.ts`.
// - The widget slot hosts a React `<table>` via `WidgetSlotRegistry` (with `InlineMarkdown` in
//   each cell) or a semantic DOM fallback when used standalone without a portal registry.
// - Clicking a cell maps to the live `TableCell` source offset and reveals the pipe source;
//   links/wikilinks inside cells keep native click behaviour.
// - Height is reserved through CSSOM `min-height` (`element.style.setProperty`) to avoid layout
//   shift across initial mount and unfold/refold cycles.
import { syntaxTree } from "@codemirror/language";
import {
  EditorSelection,
  type EditorState,
  type Extension,
  Facet,
  Prec,
  type Range,
  StateField,
} from "@codemirror/state";
import {
  type Command,
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  WidgetType,
} from "@codemirror/view";
import { linesTouched, type SyntaxNode } from "./concealMarkup";
import type { WidgetSlotRegistry } from "./editorWidgetSlots";

export type TableAlignment = "left" | "center" | "right" | null;

export interface ParsedTableCell {
  readonly text: string;
  /** Offset from the start of the table's opening line so edits above never invalidate `eq()`. */
  readonly relativeFrom: number;
}

export interface ParsedTable {
  readonly alignments: readonly TableAlignment[];
  readonly header: readonly ParsedTableCell[];
  readonly rows: readonly (readonly ParsedTableCell[])[];
  readonly rowCount: number;
  readonly source: string;
}

export interface EditorTableSlot {
  readonly ordinal: number;
  readonly table: ParsedTable;
  readonly selectCell: (relativeFrom: number) => void;
}

export function editorTableSlotEquals(a: EditorTableSlot, b: EditorTableSlot): boolean {
  return a.ordinal === b.ordinal && a.table.source === b.table.source;
}

export function tableHeightKey(ordinal: number): string {
  return `table#${ordinal}`;
}

const ESTIMATED_HEADER_HEIGHT = 36;
const ESTIMATED_ROW_HEIGHT = 32;
const ESTIMATED_VERTICAL_MARGIN = 16;

export function estimateTableHeight(rowCount: number): number {
  const bodyRows = Math.max(0, rowCount - 1);
  return ESTIMATED_HEADER_HEIGHT + bodyRows * ESTIMATED_ROW_HEIGHT + ESTIMATED_VERTICAL_MARGIN;
}

export function tableAlignmentClass(align: TableAlignment): string | undefined {
  switch (align) {
    case "left":
      return "cm-md-table-align-left";
    case "center":
      return "cm-md-table-align-center";
    case "right":
      return "cm-md-table-align-right";
    default:
      return undefined;
  }
}

export const editorTableRegistry = Facet.define<
  WidgetSlotRegistry<EditorTableSlot> | null,
  WidgetSlotRegistry<EditorTableSlot> | null
>({
  combine: (values) => values.at(-1) ?? null,
});

function unescapeTablePipes(text: string): string {
  if (!text.includes("\\|")) {
    return text;
  }
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "\\") {
      let runEnd = i;
      while (runEnd < text.length && text[runEnd] === "\\") {
        runEnd += 1;
      }
      const runLen = runEnd - i;
      if (runEnd < text.length && text[runEnd] === "|" && runLen % 2 === 1) {
        out += `${"\\".repeat(runLen - 1)}|`;
        i = runEnd + 1;
        continue;
      }
      out += text.slice(i, runEnd);
      i = runEnd;
      continue;
    }
    out += text[i];
    i += 1;
  }
  return out;
}

function parseAlignments(rawDelimiterLine: string): TableAlignment[] {
  let inner = rawDelimiterLine.trim();
  if (inner.startsWith("|")) {
    inner = inner.slice(1);
  }
  if (inner.endsWith("|")) {
    inner = inner.slice(0, -1);
  }
  return inner.split("|").map((segment): TableAlignment => {
    const trimmed = segment.trim();
    if (!trimmed.includes("-")) {
      return null;
    }
    const left = trimmed.startsWith(":");
    const right = trimmed.endsWith(":");
    if (left && right) {
      return "center";
    }
    if (right) {
      return "right";
    }
    if (left) {
      return "left";
    }
    return null;
  });
}

function parseRowCells(
  state: EditorState,
  rowNode: SyntaxNode,
  tableFrom: number,
  columnCount?: number,
): ParsedTableCell[] {
  const children: SyntaxNode[] = [];
  for (let child = rowNode.firstChild; child !== null; child = child.nextSibling) {
    if (child.name === "TableCell" || child.name === "TableDelimiter") {
      children.push(child);
    }
  }
  if (children.length === 0) {
    return [];
  }

  let startIndex = 0;
  let endIndex = children.length;
  let segmentStart = rowNode.from;
  let segmentLimit = rowNode.to;

  if (children[0].name === "TableDelimiter") {
    segmentStart = children[0].to;
    startIndex = 1;
  }
  if (endIndex > startIndex && children[endIndex - 1].name === "TableDelimiter") {
    segmentLimit = children[endIndex - 1].from;
    endIndex -= 1;
  }

  const cells: ParsedTableCell[] = [];
  let currentCell: SyntaxNode | null = null;
  let slotStart = segmentStart;

  const pushSlot = (slotEnd: number) => {
    if (currentCell !== null) {
      cells.push({
        text: unescapeTablePipes(state.sliceDoc(currentCell.from, currentCell.to).trim()),
        relativeFrom: currentCell.from - tableFrom,
      });
      currentCell = null;
    } else {
      const emptyPos = Math.min(slotStart, slotEnd);
      cells.push({
        text: "",
        relativeFrom: emptyPos - tableFrom,
      });
    }
  };

  for (let i = startIndex; i < endIndex; i += 1) {
    const child = children[i];
    if (child.name === "TableDelimiter") {
      pushSlot(child.from);
      slotStart = child.to;
    } else {
      currentCell = child;
    }
  }
  pushSlot(segmentLimit);

  if (columnCount !== undefined) {
    const fallbackRelativeFrom = rowNode.to - tableFrom;
    while (cells.length < columnCount) {
      cells.push({ text: "", relativeFrom: fallbackRelativeFrom });
    }
    if (cells.length > columnCount) {
      cells.length = columnCount;
    }
  }

  return cells;
}

interface TableEntry {
  readonly from: number;
  readonly to: number;
  readonly ordinal: number;
  readonly table: ParsedTable;
}

function parseTableNode(
  state: EditorState,
  node: SyntaxNode,
  replaceFrom: number,
): ParsedTable | null {
  const headerNode = node.getChild("TableHeader");
  const delimiterNode = node.getChild("TableDelimiter");
  if (headerNode === null || delimiterNode === null) {
    return null;
  }

  const alignments = parseAlignments(state.sliceDoc(delimiterNode.from, delimiterNode.to));
  const header = parseRowCells(state, headerNode, replaceFrom);
  if (header.length === 0) {
    return null;
  }
  const columnCount = header.length;
  while (alignments.length < columnCount) {
    alignments.push(null);
  }
  if (alignments.length > columnCount) {
    alignments.length = columnCount;
  }

  const rows: ParsedTableCell[][] = [];
  for (let child = node.firstChild; child !== null; child = child.nextSibling) {
    if (child.name === "TableRow") {
      rows.push(parseRowCells(state, child, replaceFrom, columnCount));
    }
  }

  return {
    alignments,
    header,
    rows,
    rowCount: 1 + rows.length,
    source: state.sliceDoc(replaceFrom, state.doc.lineAt(node.to).to),
  };
}

function collectTables(state: EditorState): TableEntry[] {
  const tables: TableEntry[] = [];
  let ordinal = 0;

  syntaxTree(state).iterate({
    enter(ref) {
      if (ref.name === "Document") {
        return;
      }
      if (ref.name !== "Table") {
        return false;
      }
      const node = ref.node;
      if (node.parent?.name !== "Document") {
        return false;
      }
      const openLine = state.doc.lineAt(node.from);
      const hasLeadingBom = openLine.from === 0 && state.sliceDoc(0, 1) === "\uFEFF";
      const prefixStart = openLine.from + (hasLeadingBom ? 1 : 0);
      if (state.sliceDoc(prefixStart, node.from).trim().length > 0) {
        return false;
      }
      const closeLine = state.doc.lineAt(node.to);
      const parsed = parseTableNode(state, node, openLine.from);
      if (parsed === null) {
        return false;
      }
      ordinal += 1;
      tables.push({
        from: openLine.from,
        to: closeLine.to,
        ordinal,
        table: parsed,
      });
      return false;
    },
  });

  return tables;
}

interface TableMount {
  ordinal: number;
  source: string;
  registry: WidgetSlotRegistry<EditorTableSlot> | null;
  selectCell: (relativeFrom: number) => void;
  observer?: ResizeObserver;
}

const tableMounts = new WeakMap<HTMLElement, TableMount>();

function populateFallbackTable(
  wrapper: HTMLElement,
  table: ParsedTable,
  selectCell: (relativeFrom: number) => void,
): void {
  const tableEl = document.createElement("table");
  tableEl.className = "cm-md-table";

  const thead = document.createElement("thead");
  const headerRow = document.createElement("tr");
  table.header.forEach((cell, colIndex) => {
    const th = document.createElement("th");
    th.scope = "col";
    const align = table.alignments[colIndex] ?? null;
    const alignCls = tableAlignmentClass(align);
    if (alignCls !== undefined) {
      th.className = alignCls;
    }
    if (align !== null) {
      th.dataset.align = align;
    }
    th.textContent = cell.text;
    th.addEventListener("click", () => selectCell(cell.relativeFrom));
    headerRow.append(th);
  });
  thead.append(headerRow);
  tableEl.append(thead);

  if (table.rows.length > 0) {
    const tbody = document.createElement("tbody");
    for (const row of table.rows) {
      const tr = document.createElement("tr");
      row.forEach((cell, colIndex) => {
        const td = document.createElement("td");
        const align = table.alignments[colIndex] ?? null;
        const alignCls = tableAlignmentClass(align);
        if (alignCls !== undefined) {
          td.className = alignCls;
        }
        if (align !== null) {
          td.dataset.align = align;
        }
        td.textContent = cell.text;
        td.addEventListener("click", () => selectCell(cell.relativeFrom));
        tr.append(td);
      });
      tbody.append(tr);
    }
    tableEl.append(tbody);
  }

  wrapper.replaceChildren(tableEl);
}

class TableWidget extends WidgetType {
  constructor(
    readonly table: ParsedTable,
    readonly ordinal: number,
    private readonly registry: WidgetSlotRegistry<EditorTableSlot> | null,
  ) {
    super();
  }

  eq(other: TableWidget): boolean {
    return other.ordinal === this.ordinal && other.table.source === this.table.source;
  }

  get estimatedHeight(): number {
    return (
      this.registry?.heightFor(tableHeightKey(this.ordinal)) ??
      estimateTableHeight(this.table.rowCount)
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const wrapper = document.createElement("div");
    wrapper.className = "cm-md-table-wrap";

    const registry = view.state.facet(editorTableRegistry);
    const heightId = tableHeightKey(this.ordinal);
    const reservedHeight =
      registry?.heightFor(heightId) ?? estimateTableHeight(this.table.rowCount);
    wrapper.style.setProperty("min-height", `${reservedHeight}px`);

    wrapper.addEventListener("mousedown", (event) => {
      const target = event.target;
      const el =
        target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
      if (el?.closest("a, button") !== null) {
        return;
      }
      if (el?.closest("th, td") !== null) {
        event.preventDefault();
      }
    });

    const selectCell = (relativeFrom: number) => {
      let tableStart: number;
      try {
        tableStart = view.posAtDOM(wrapper);
      } catch {
        return;
      }
      const target = Math.min(Math.max(0, tableStart + relativeFrom), view.state.doc.length);
      view.dispatch({
        selection: EditorSelection.cursor(target),
        scrollIntoView: true,
        userEvent: "select.pointer",
      });
      view.focus();
    };

    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        const mount = tableMounts.get(wrapper);
        if (mount !== undefined) {
          mount.registry?.settle(wrapper, tableHeightKey(mount.ordinal));
        }
        view.requestMeasure();
      });
      observer.observe(wrapper);
    }

    tableMounts.set(wrapper, {
      ordinal: this.ordinal,
      source: this.table.source,
      registry,
      selectCell,
      observer,
    });

    if (registry !== null) {
      registry.mount(
        wrapper,
        { ordinal: this.ordinal, table: this.table, selectCell },
        editorTableSlotEquals,
      );
    } else {
      populateFallbackTable(wrapper, this.table, selectCell);
    }

    return wrapper;
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const mount = tableMounts.get(dom);
    if (mount === undefined) {
      return false;
    }
    const registry = view.state.facet(editorTableRegistry);
    mount.registry = registry;
    if (mount.source !== this.table.source) {
      const height = dom.getBoundingClientRect().height;
      const reserve = height > 0 ? height : estimateTableHeight(this.table.rowCount);
      if (height > 0) {
        registry?.recordHeight(tableHeightKey(this.ordinal), height);
      }
      dom.style.setProperty("min-height", `${reserve}px`);
      mount.source = this.table.source;
    }
    mount.ordinal = this.ordinal;
    if (registry !== null) {
      registry.mount(
        dom,
        { ordinal: this.ordinal, table: this.table, selectCell: mount.selectCell },
        editorTableSlotEquals,
      );
    } else {
      populateFallbackTable(dom, this.table, mount.selectCell);
    }
    view.requestMeasure();
    return true;
  }

  destroy(dom: HTMLElement): void {
    const mount = tableMounts.get(dom);
    if (mount === undefined) {
      return;
    }
    const height = dom.getBoundingClientRect().height;
    if (height > 0) {
      mount.registry?.recordHeight(tableHeightKey(mount.ordinal), height);
    }
    mount.observer?.disconnect();
    tableMounts.delete(dom);
    mount.registry?.unmount(dom);
  }

  ignoreEvent(event: Event): boolean {
    const target = event.target;
    const el =
      target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
    if (el === null) {
      return false;
    }
    return el.closest("a, button, th, td") !== null;
  }
}

interface TableFieldState {
  readonly tables: readonly TableEntry[];
  readonly decorations: DecorationSet;
}

function buildTableDecorations(state: EditorState, tables: readonly TableEntry[]): DecorationSet {
  if (tables.length === 0) {
    return Decoration.none;
  }
  const registry = state.facet(editorTableRegistry);
  const ranges: Range<Decoration>[] = [];
  for (const entry of tables) {
    if (linesTouched(state, entry.from, entry.to)) {
      continue;
    }
    ranges.push(
      Decoration.replace({
        widget: new TableWidget(entry.table, entry.ordinal, registry),
        block: true,
      }).range(entry.from, entry.to),
    );
  }
  return Decoration.set(ranges, true);
}

const tableField = StateField.define<TableFieldState>({
  create(state) {
    const tables = collectTables(state);
    return { tables, decorations: buildTableDecorations(state, tables) };
  },
  update(value, tr) {
    const treeChanged = syntaxTree(tr.state) !== syntaxTree(tr.startState);
    if (tr.docChanged || treeChanged) {
      const tables = collectTables(tr.state);
      return { tables, decorations: buildTableDecorations(tr.state, tables) };
    }
    if (tr.selection !== undefined || tr.startState.readOnly !== tr.state.readOnly) {
      if (value.tables.length === 0) {
        return value;
      }
      return { tables: value.tables, decorations: buildTableDecorations(tr.state, value.tables) };
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

interface FoldedRange {
  readonly from: number;
  readonly to: number;
}

function foldedTableRanges(state: EditorState): FoldedRange[] {
  const field = state.field(tableField, false);
  if (field === undefined || field.decorations.size === 0) {
    return [];
  }
  const ranges: FoldedRange[] = [];
  field.decorations.between(0, state.doc.length, (from, to, value) => {
    if (from < to && value.spec.widget instanceof TableWidget) {
      ranges.push({ from, to });
    }
  });
  return ranges;
}

function moveIntoFoldedTable(view: EditorView, pos: number): true {
  view.dispatch({
    selection: EditorSelection.cursor(pos),
    scrollIntoView: true,
    userEvent: "select",
  });
  return true;
}

function moveVerticallyAcrossFoldedTable(view: EditorView, forward: boolean): boolean {
  const { selection } = view.state;
  if (selection.ranges.length !== 1 || !selection.main.empty) {
    return false;
  }
  const folded = foldedTableRanges(view.state);
  if (folded.length === 0) {
    return false;
  }
  const range = selection.main;
  const target = view.moveVertically(range, forward);
  if (forward) {
    if (target.head <= range.head) {
      return false;
    }
    for (const block of folded) {
      if (range.head < block.from && target.head >= block.from) {
        return moveIntoFoldedTable(view, block.from);
      }
    }
    return false;
  }
  if (target.head >= range.head) {
    return false;
  }
  for (let i = folded.length - 1; i >= 0; i -= 1) {
    const block = folded[i];
    if (range.head > block.to && target.head <= block.to) {
      return moveIntoFoldedTable(view, block.to);
    }
  }
  return false;
}

/** Move down onto the opening edge of a folded table instead of skipping over it. */
export const tableCursorLineDown: Command = (view) => moveVerticallyAcrossFoldedTable(view, true);

/** Move up onto the closing edge of a folded table instead of skipping over it. */
export const tableCursorLineUp: Command = (view) => moveVerticallyAcrossFoldedTable(view, false);

/** Unfold a folded table when pressing Backspace at the start of the line after it. */
export const tableDeleteBackward: Command = (view) => {
  const { selection } = view.state;
  if (selection.ranges.length !== 1 || !selection.main.empty) {
    return false;
  }
  const head = selection.main.head;
  for (const block of foldedTableRanges(view.state)) {
    if (head === block.to + 1) {
      return moveIntoFoldedTable(view, block.to);
    }
  }
  return false;
};

/** Unfold a folded table when pressing Delete at the end of the line before it. */
export const tableDeleteForward: Command = (view) => {
  const { selection } = view.state;
  if (selection.ranges.length !== 1 || !selection.main.empty) {
    return false;
  }
  const head = selection.main.head;
  for (const block of foldedTableRanges(view.state)) {
    if (head === block.from - 1) {
      return moveIntoFoldedTable(view, block.from);
    }
  }
  return false;
};

const tableNavigationKeymap = Prec.high(
  keymap.of([
    { key: "ArrowDown", run: tableCursorLineDown },
    { key: "ArrowUp", run: tableCursorLineUp },
    { mac: "Ctrl-n", run: tableCursorLineDown },
    { mac: "Ctrl-p", run: tableCursorLineUp },
  ]),
);

const tableDeleteKeymap = Prec.highest(
  keymap.of([
    { key: "Backspace", run: tableDeleteBackward, shift: tableDeleteBackward },
    { key: "Delete", run: tableDeleteForward },
  ]),
);

const EDITOR_TABLES_THEME = EditorView.theme({
  ".cm-md-table-wrap": {
    display: "block",
    width: "100%",
    overflowX: "auto",
    margin: "0.5rem 0",
    whiteSpace: "normal",
  },
  ".cm-md-table": {
    width: "100%",
    borderCollapse: "collapse",
    textAlign: "left",
    fontSize: "0.9375em",
    lineHeight: "1.5",
  },
  ".cm-md-table th, .cm-md-table td": {
    border: "1px solid var(--cm-widget-border, #d4d4d4)",
    padding: "0.375rem 0.625rem",
    verticalAlign: "top",
    cursor: "text",
  },
  ".cm-md-table th": {
    backgroundColor: "color-mix(in srgb, var(--cm-code-bg, #f5f5f5) 75%, transparent)",
    fontWeight: "600",
  },
  ".cm-md-table-align-left": {
    textAlign: "left",
  },
  ".cm-md-table-align-center": {
    textAlign: "center",
  },
  ".cm-md-table-align-right": {
    textAlign: "right",
  },
  ".cm-md-table code": {
    fontFamily: "var(--markyard-font-mono, var(--default-mono-font-family, monospace))",
    fontSize: "0.85em",
    backgroundColor: "var(--cm-code-bg, #f5f5f5)",
    borderRadius: "0.25rem",
    padding: "0.1em 0.3em",
  },
  ":where(.cm-md-table) a, :where(.cm-md-table) .wikilink": {
    color: "var(--markyard-accent, var(--cm-link, #2563eb))",
    textDecoration: "underline",
    textUnderlineOffset: "2px",
    cursor: "pointer",
  },
  ":where(.cm-md-table) .wikilink-unresolved": {
    appearance: "none",
    backgroundColor: "transparent",
    border: "none",
    borderBottom: "1px dashed var(--cm-muted, #737373)",
    padding: "0",
    margin: "0",
    font: "inherit",
    lineHeight: "inherit",
    color: "var(--cm-muted, #737373)",
    cursor: "pointer",
  },
});

export interface EditorTablesOptions {
  readonly registry?: WidgetSlotRegistry<EditorTableSlot> | null;
}

/** CodeMirror extension that renders GFM tables as interactive grid block widgets. */
export function editorTables(options: EditorTablesOptions = {}): Extension {
  return [
    ...(options.registry !== undefined ? [editorTableRegistry.of(options.registry)] : []),
    tableField,
    tableNavigationKeymap,
    tableDeleteKeymap,
    EDITOR_TABLES_THEME,
  ];
}
