// Live GFM footnotes inside the CodeMirror editor:
// - Footnote numbering requires a full-document scan (`footnoteIndexField`, a StateField that
//   recomputes only on `tr.docChanged`), an intentional exception to visible-range-only scanning
//   so reference numbers and definition targets stay consistent across large notes (70 KB+) even
//   while the Lezer syntax tree is partial.
// - Decorations themselves (`footnotePlugin` / `footnoteDecorations`) are emitted strictly for
//   `view.visibleRanges`.
// - References (`[^label]`) with a matching definition render as clickable `<sup class="cm-md-footnote-ref">`
//   markers numbered in order of first use; clicking jumps to the definition and scrolls into view.
// - Definitions (both Lezer `LinkReference` single-token definitions and `Paragraph` multi-word or
//   multi-line definitions) get the `cm-md-footnote-def` line class, an off-cursor numbered label,
//   and a back-link button that jumps to the first reference.
// - References without a matching definition remain raw source.
import { syntaxTree } from "@codemirror/language";
import {
  EditorSelection,
  type EditorState,
  type Extension,
  type Range,
  StateField,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { linesTouched, type SyntaxNode, selectionTouches } from "./concealMarkup";

export interface FootnoteDefinition {
  /** Lowercased footnote identifier without `[^` and `]`. */
  readonly key: string;
  /** Original identifier text as written in the definition. */
  readonly label: string;
  /** Start offset of the definition's opening line. */
  readonly lineFrom: number;
  /** Start offset of `[^label]:` on the opening line. */
  readonly markerFrom: number;
  /** End offset right after `:` of `[^label]:`. */
  readonly markerTo: number;
  /** Start offset of the definition text (after `[^label]:` and horizontal spaces). */
  readonly contentFrom: number;
  /** 1-based first line number of the definition. */
  readonly startLine: number;
  /** 1-based last line number of the definition (including indented continuation lines). */
  readonly endLine: number;
  /** Offset where the back-link widget is placed (end of the last non-empty definition line). */
  readonly backlinkPos: number;
  /** 1-based footnote number in order of first reference use, or null when unreferenced. */
  readonly number: number | null;
  /** Start offset of the first reference to this definition, or null when unreferenced. */
  readonly firstRefFrom: number | null;
}

export interface FootnoteIndex {
  readonly byKey: ReadonlyMap<string, FootnoteDefinition>;
  readonly definitions: readonly FootnoteDefinition[];
  readonly defMarkerStarts: ReadonlySet<number>;
  readonly activeLines: ReadonlySet<number>;
}

interface MutableFootnoteDefinition {
  readonly key: string;
  readonly label: string;
  readonly lineFrom: number;
  readonly markerFrom: number;
  readonly markerTo: number;
  readonly contentFrom: number;
  readonly startLine: number;
  endLine: number;
  backlinkPos: number;
  number: number | null;
  firstRefFrom: number | null;
}

interface FootnoteRefMatch {
  readonly from: number;
  readonly to: number;
  readonly label: string;
  readonly key: string;
}

const FRONTMATTER_OPEN = /^\uFEFF?---[ \t]*$/;
const FRONTMATTER_CLOSE = /^(?:---|\.\.\.)[ \t]*$/;
const FENCE_OPEN = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const FOOTNOTE_DEF_START = /^[ ]{0,3}\[\^([^\s[\]]+)\]:/;
const INDENTED_CODE_LINE = /^(?:\t|    )/;
const CONTINUATION_TWO_SPACE = /^[ ]{2,}\S/;
const AUTOLINK_OR_HTML_AT =
  /^(?:<!--[\s\S]*?-->|<\/?[A-Za-z][^>]*>|<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*>)/;

const SKIP_SYNTAX_ANCESTORS = new Set([
  "FencedCode",
  "CodeBlock",
  "InlineCode",
  "CodeText",
  "CodeInfo",
  "CodeMark",
  "Frontmatter",
  "HTMLBlock",
  "HTMLTag",
  "Image",
  "URL",
  "Autolink",
]);

const EMPTY_INDEX: FootnoteIndex = {
  byKey: new Map(),
  definitions: [],
  defMarkerStarts: new Set(),
  activeLines: new Set(),
};

function isFenceClose(line: string, fenceChar: "`" | "~", fenceLength: number): boolean {
  const pattern = fenceChar === "`" ? /^[ ]{0,3}(`{3,})[ \t]*$/ : /^[ ]{0,3}(~{3,})[ \t]*$/;
  const match = pattern.exec(line);
  return match !== null && match[1].length >= fenceLength;
}

function findFrontmatterEndLine(doc: Text): number {
  if (doc.lines < 2 || !FRONTMATTER_OPEN.test(doc.line(1).text)) {
    return 0;
  }
  for (let lineNo = 2; lineNo <= doc.lines; lineNo += 1) {
    if (FRONTMATTER_CLOSE.test(doc.line(lineNo).text)) {
      return lineNo;
    }
  }
  return 0;
}

function findClosingBackticks(text: string, from: number, tickLen: number): number {
  let i = from;
  while (i < text.length) {
    if (text[i] === "`") {
      let runEnd = i;
      while (runEnd < text.length && text[runEnd] === "`") {
        runEnd += 1;
      }
      if (runEnd - i === tickLen) {
        return i;
      }
      i = runEnd;
      continue;
    }
    i += 1;
  }
  return -1;
}

function findFootnoteRefsInLine(
  text: string,
  lineFrom: number,
  defMarkerStarts: ReadonlySet<number>,
): FootnoteRefMatch[] {
  const matches: FootnoteRefMatch[] = [];
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i];

    if (ch === "\\" && i + 1 < len) {
      i += 2;
      continue;
    }

    if (ch === "`") {
      let runEnd = i;
      while (runEnd < len && text[runEnd] === "`") {
        runEnd += 1;
      }
      const tickLen = runEnd - i;
      const closeIdx = findClosingBackticks(text, runEnd, tickLen);
      i = closeIdx !== -1 ? closeIdx + tickLen : runEnd;
      continue;
    }

    if (ch === "<") {
      const skipped = AUTOLINK_OR_HTML_AT.exec(text.slice(i));
      if (skipped !== null) {
        i += skipped[0].length;
        continue;
      }
    }

    if (ch === "[" && i + 1 < len && text[i + 1] === "^") {
      const prev = i > 0 ? text[i - 1] : "";
      if (prev !== "!" && prev !== "[") {
        let end = i + 2;
        while (end < len) {
          const c = text[end];
          if (c === "]" || c === "[" || c === " " || c === "\t" || c === "\r" || c === "\n") {
            break;
          }
          end += 1;
        }
        if (end < len && text[end] === "]" && end > i + 2) {
          const next = end + 1 < len ? text[end + 1] : "";
          const nextAfter = end + 2 < len ? text[end + 2] : "";
          const isInlineLink = next === "(";
          const isRefLink = next === "[" && nextAfter !== "^";
          const from = lineFrom + i;
          if (!isInlineLink && !isRefLink && !defMarkerStarts.has(from)) {
            const label = text.slice(i + 2, end);
            matches.push({
              from,
              to: lineFrom + end + 1,
              label,
              key: label.toLowerCase(),
            });
          }
          i = end + 1;
          continue;
        }
      }
    }

    i += 1;
  }

  return matches;
}

/**
 * Full-document footnote scan: collects footnote definitions and numbers references in order of
 * first use. Skips YAML frontmatter, fenced code blocks, and indented code blocks.
 */
export function scanFootnotes(doc: Text): FootnoteIndex {
  if (doc.length === 0) {
    return EMPTY_INDEX;
  }

  const byKey = new Map<string, MutableFootnoteDefinition>();
  const definitions: MutableFootnoteDefinition[] = [];
  const defMarkerStarts = new Set<number>();
  const activeLines = new Set<number>();

  const fmEnd = findFrontmatterEndLine(doc);
  let activeFence: { char: "`" | "~"; length: number } | null = null;
  let activeDef: MutableFootnoteDefinition | null = null;
  let activeDefSeenBlank = false;
  let prevBlank = true;
  let inIndentedCode = false;

  for (let lineNo = fmEnd + 1; lineNo <= doc.lines; lineNo += 1) {
    const line = doc.line(lineNo);
    const text = line.text;

    if (activeFence !== null) {
      if (isFenceClose(text, activeFence.char, activeFence.length)) {
        activeFence = null;
      }
      prevBlank = false;
      continue;
    }

    const isBlank = text.trim().length === 0;

    if (activeDef !== null) {
      if (isBlank) {
        activeDefSeenBlank = true;
        prevBlank = true;
        continue;
      }
      const isDefStart = text.includes("[^") && FOOTNOTE_DEF_START.test(text);
      if (
        !isDefStart &&
        (INDENTED_CODE_LINE.test(text) ||
          (!activeDefSeenBlank && CONTINUATION_TWO_SPACE.test(text)))
      ) {
        activeDef.endLine = lineNo;
        activeDef.backlinkPos = line.to;
        activeDefSeenBlank = false;
        activeLines.add(lineNo);
        prevBlank = false;
        continue;
      }
      activeDef = null;
      activeDefSeenBlank = false;
    }

    if (isBlank) {
      prevBlank = true;
      continue;
    }

    if (inIndentedCode) {
      if (INDENTED_CODE_LINE.test(text)) {
        prevBlank = false;
        continue;
      }
      inIndentedCode = false;
    } else if (prevBlank && INDENTED_CODE_LINE.test(text)) {
      inIndentedCode = true;
      prevBlank = false;
      continue;
    }

    prevBlank = false;

    const fenceMatch = FENCE_OPEN.exec(text);
    if (fenceMatch !== null) {
      const char = fenceMatch[1][0] as "`" | "~";
      const info = fenceMatch[2];
      if (char !== "`" || !info.includes("`")) {
        activeFence = { char, length: fenceMatch[1].length };
        continue;
      }
    }

    activeLines.add(lineNo);

    if (text.includes("[^")) {
      const defMatch = FOOTNOTE_DEF_START.exec(text);
      if (defMatch !== null) {
        const label = defMatch[1];
        const key = label.toLowerCase();
        const bracketIdx = defMatch[0].indexOf("[");
        const markerFrom = line.from + bracketIdx;
        const markerTo = line.from + defMatch[0].length;
        let contentOffset = defMatch[0].length;
        while (
          contentOffset < text.length &&
          (text[contentOffset] === " " || text[contentOffset] === "\t")
        ) {
          contentOffset += 1;
        }
        const contentFrom = line.from + contentOffset;
        defMarkerStarts.add(markerFrom);

        const record: MutableFootnoteDefinition = {
          key,
          label,
          lineFrom: line.from,
          markerFrom,
          markerTo,
          contentFrom,
          startLine: lineNo,
          endLine: lineNo,
          backlinkPos: line.to,
          number: null,
          firstRefFrom: null,
        };
        if (!byKey.has(key)) {
          byKey.set(key, record);
          definitions.push(record);
        }
        activeDef = record;
        activeDefSeenBlank = false;
      }
    }
  }

  if (definitions.length === 0) {
    return EMPTY_INDEX;
  }

  let nextNumber = 1;
  for (const lineNo of activeLines) {
    const line = doc.line(lineNo);
    if (!line.text.includes("[^")) {
      continue;
    }
    for (const ref of findFootnoteRefsInLine(line.text, line.from, defMarkerStarts)) {
      const def = byKey.get(ref.key);
      if (def !== undefined && def.number === null) {
        def.number = nextNumber;
        def.firstRefFrom = ref.from;
        nextNumber += 1;
      }
    }
  }

  return {
    byKey,
    definitions,
    defMarkerStarts,
    activeLines,
  };
}

/** Cached full-document footnote index; recomputes only when the document text changes. */
export const footnoteIndexField = StateField.define<FootnoteIndex>({
  create(state) {
    return scanFootnotes(state.doc);
  },
  update(value, tr) {
    return tr.docChanged ? scanFootnotes(tr.state.doc) : value;
  },
});

function insideSkippedFootnoteSyntax(state: EditorState, pos: number): boolean {
  for (
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1);
    node !== null;
    node = node.parent
  ) {
    if (SKIP_SYNTAX_ANCESTORS.has(node.name)) {
      return true;
    }
    if (node.name === "Link" && node.getChild("URL") !== null) {
      return true;
    }
    if (node.name === "LinkLabel" && node.parent?.name === "LinkReference") {
      return true;
    }
  }
  return false;
}

function jumpToPos(view: EditorView, pos: number): void {
  const clamped = Math.max(0, Math.min(pos, view.state.doc.length));
  view.dispatch({
    selection: EditorSelection.cursor(clamped),
    effects: EditorView.scrollIntoView(clamped, { y: "center" }),
    userEvent: "select.pointer",
  });
  view.focus();
}

class FootnoteRefWidget extends WidgetType {
  constructor(
    readonly number: number,
    readonly key: string,
  ) {
    super();
  }

  eq(other: FootnoteRefWidget): boolean {
    return other.number === this.number && other.key === this.key;
  }

  toDOM(view: EditorView): HTMLElement {
    const sup = document.createElement("sup");
    sup.className = "cm-md-footnote-ref";
    sup.dataset.footnoteKey = this.key;

    const button = document.createElement("button");
    button.type = "button";
    button.className = "cm-md-footnote-ref-button";
    button.textContent = String(this.number);
    button.setAttribute("aria-label", `Jump to footnote ${this.number}`);
    button.title = `Jump to footnote ${this.number}`;
    sup.appendChild(button);

    sup.addEventListener("click", (event) => {
      event.preventDefault();
      const activeKey = sup.dataset.footnoteKey;
      if (!activeKey) {
        return;
      }
      const def = view.state.field(footnoteIndexField).byKey.get(activeKey);
      if (def !== undefined) {
        jumpToPos(view, def.contentFrom);
      }
    });

    return sup;
  }

  updateDOM(dom: HTMLElement): boolean {
    if (dom.tagName !== "SUP") {
      return false;
    }
    const button = dom.firstElementChild;
    if (!(button instanceof HTMLButtonElement)) {
      return false;
    }
    dom.dataset.footnoteKey = this.key;
    button.textContent = String(this.number);
    button.setAttribute("aria-label", `Jump to footnote ${this.number}`);
    button.title = `Jump to footnote ${this.number}`;
    return true;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

class FootnoteDefLabelWidget extends WidgetType {
  constructor(readonly number: number) {
    super();
  }

  eq(other: FootnoteDefLabelWidget): boolean {
    return other.number === this.number;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-md-footnote-def-label";
    span.textContent = `${this.number}.`;
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

class FootnoteBacklinkWidget extends WidgetType {
  constructor(
    readonly number: number,
    readonly key: string,
  ) {
    super();
  }

  eq(other: FootnoteBacklinkWidget): boolean {
    return other.number === this.number && other.key === this.key;
  }

  toDOM(view: EditorView): HTMLElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cm-md-footnote-backref";
    button.dataset.footnoteKey = this.key;
    button.textContent = "\u21a9\ufe0e";
    button.setAttribute("aria-label", `Back to footnote ${this.number} reference`);
    button.title = `Back to footnote ${this.number} reference`;

    button.addEventListener("click", (event) => {
      event.preventDefault();
      const activeKey = button.dataset.footnoteKey;
      if (!activeKey) {
        return;
      }
      const def = view.state.field(footnoteIndexField).byKey.get(activeKey);
      if (def?.firstRefFrom !== null && def?.firstRefFrom !== undefined) {
        jumpToPos(view, def.firstRefFrom);
      }
    });

    return button;
  }

  updateDOM(dom: HTMLElement): boolean {
    if (!(dom instanceof HTMLButtonElement)) {
      return false;
    }
    dom.dataset.footnoteKey = this.key;
    dom.setAttribute("aria-label", `Back to footnote ${this.number} reference`);
    dom.title = `Back to footnote ${this.number} reference`;
    return true;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

const DEF_LINE_DECO = Decoration.line({ class: "cm-md-footnote-def" });
const DEF_LABEL_MARK = Decoration.mark({ class: "cm-md-footnote-def-label" });

/**
 * Pure computation of footnote decorations restricted to `ranges`.
 * Exposed so unit tests can verify visible-range bounds directly.
 */
export function footnoteDecorations(
  state: EditorState,
  ranges: readonly { readonly from: number; readonly to: number }[],
): DecorationSet {
  const index = state.field(footnoteIndexField, false);
  if (index === undefined || index.definitions.length === 0 || ranges.length === 0) {
    return Decoration.none;
  }

  const decorations: Range<Decoration>[] = [];
  const seenDefLines = new Set<number>();
  const seenDefMarkers = new Set<number>();
  const seenBacklinks = new Set<number>();
  const seenRefLines = new Set<number>();

  for (const visible of ranges) {
    const startLine = state.doc.lineAt(visible.from).number;
    const endLine = state.doc.lineAt(visible.to).number;

    for (const def of index.definitions) {
      if (def.endLine < startLine) {
        continue;
      }
      if (def.startLine > endLine) {
        break;
      }

      const firstVisibleLine = Math.max(def.startLine, startLine);
      const lastVisibleLine = Math.min(def.endLine, endLine);
      for (let lineNo = firstVisibleLine; lineNo <= lastVisibleLine; lineNo += 1) {
        if (!seenDefLines.has(lineNo)) {
          seenDefLines.add(lineNo);
          decorations.push(DEF_LINE_DECO.range(state.doc.line(lineNo).from));
        }
      }

      if (
        def.markerFrom >= visible.from &&
        def.markerTo <= visible.to &&
        !seenDefMarkers.has(def.markerFrom)
      ) {
        seenDefMarkers.add(def.markerFrom);
        if (def.number !== null && !linesTouched(state, def.lineFrom, def.lineFrom)) {
          decorations.push(
            Decoration.replace({ widget: new FootnoteDefLabelWidget(def.number) }).range(
              def.markerFrom,
              def.markerTo,
            ),
          );
        } else {
          decorations.push(DEF_LABEL_MARK.range(def.markerFrom, def.markerTo));
        }
      }

      if (
        def.number !== null &&
        def.firstRefFrom !== null &&
        def.backlinkPos >= visible.from &&
        def.backlinkPos <= visible.to &&
        !seenBacklinks.has(def.backlinkPos)
      ) {
        seenBacklinks.add(def.backlinkPos);
        decorations.push(
          Decoration.widget({
            widget: new FootnoteBacklinkWidget(def.number, def.key),
            side: 1,
          }).range(def.backlinkPos),
        );
      }
    }

    for (let lineNo = startLine; lineNo <= endLine; lineNo += 1) {
      if (seenRefLines.has(lineNo) || !index.activeLines.has(lineNo)) {
        continue;
      }
      seenRefLines.add(lineNo);
      const line = state.doc.line(lineNo);
      if (!line.text.includes("[^")) {
        continue;
      }
      for (const ref of findFootnoteRefsInLine(line.text, line.from, index.defMarkerStarts)) {
        if (ref.from < visible.from || ref.to > visible.to) {
          continue;
        }
        const def = index.byKey.get(ref.key);
        if (def === undefined || def.number === null) {
          continue;
        }
        if (insideSkippedFootnoteSyntax(state, ref.from)) {
          continue;
        }
        if (selectionTouches(state, ref.from, ref.to)) {
          continue;
        }
        decorations.push(
          Decoration.replace({
            widget: new FootnoteRefWidget(def.number, def.key),
          }).range(ref.from, ref.to),
        );
      }
    }
  }

  return Decoration.set(decorations, true);
}

const footnotePlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    private wasComposing = false;

    constructor(view: EditorView) {
      this.decorations = footnoteDecorations(view.state, view.visibleRanges);
    }

    update(update: ViewUpdate) {
      if (update.view.composing) {
        this.wasComposing = true;
        this.decorations = this.decorations.map(update.changes);
        return;
      }
      const compositionEnded = this.wasComposing;
      this.wasComposing = false;
      if (
        compositionEnded ||
        update.docChanged ||
        update.selectionSet ||
        update.viewportChanged ||
        update.startState.readOnly !== update.state.readOnly ||
        syntaxTree(update.startState) !== syntaxTree(update.state)
      ) {
        this.decorations = footnoteDecorations(update.state, update.view.visibleRanges);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

const EDITOR_FOOTNOTES_THEME = EditorView.theme({
  ".cm-md-footnote-ref": {
    fontSize: "0.75em",
    lineHeight: "0",
    verticalAlign: "super",
    marginLeft: "0.1em",
  },
  ".cm-md-footnote-ref-button": {
    appearance: "none",
    border: "none",
    backgroundColor: "transparent",
    padding: "0 0.15em",
    margin: "0",
    font: "inherit",
    fontWeight: "600",
    color: "var(--markyard-accent, var(--cm-link, #2563eb))",
    cursor: "pointer",
    borderRadius: "0.1875rem",
    textDecoration: "none",
  },
  ".cm-md-footnote-ref-button:hover": {
    textDecoration: "underline",
  },
  ".cm-md-footnote-ref-button:focus-visible": {
    outline: "2px solid var(--markyard-accent, var(--cm-link, #2563eb))",
    outlineOffset: "1px",
  },
  ".cm-md-footnote-def": {
    fontSize: "0.875em",
    color: "var(--cm-quote, #525252)",
    paddingLeft: "0.75rem",
    borderLeft: "2px solid var(--cm-widget-border, #d4d4d4)",
  },
  ".cm-md-footnote-def-label": {
    fontWeight: "600",
    color: "var(--markyard-accent, var(--cm-link, #2563eb))",
  },
  ".cm-md-footnote-backref": {
    appearance: "none",
    border: "none",
    backgroundColor: "transparent",
    padding: "0 0.25em",
    marginLeft: "0.35em",
    font: "inherit",
    color: "var(--markyard-accent, var(--cm-link, #2563eb))",
    cursor: "pointer",
    borderRadius: "0.1875rem",
    opacity: "0.75",
  },
  ".cm-md-footnote-backref:hover": {
    opacity: "1",
    backgroundColor: "var(--cm-code-bg, #f5f5f5)",
  },
  ".cm-md-footnote-backref:focus-visible": {
    opacity: "1",
    outline: "2px solid var(--markyard-accent, var(--cm-link, #2563eb))",
    outlineOffset: "1px",
  },
});

/** CodeMirror extension for live GFM footnote references, styled definitions, and jump links. */
export const editorFootnotes: Extension = [
  footnoteIndexField,
  footnotePlugin,
  EDITOR_FOOTNOTES_THEME,
];
