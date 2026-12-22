// Live KaTeX math rendering inside the CodeMirror editor:
// - Inline `$...$` and `$$...$$` render via a visible-range ViewPlugin when the selection does
//   not touch the expression; entering reveals the raw LaTeX source.
// - Block `$$...$$` (multi-line or single-line on its own line) renders via a StateField block
//   replace decoration when no selection range touches its lines.
// - KaTeX (`./editorKatex`) is imported lazily through `lazyModule` only when a document actually
//   contains math, keeping KaTeX and its fonts out of the eager bundle.
// - Parse errors render the raw source with class `cm-md-math-error` and `title=<message>`.
import { syntaxTree } from "@codemirror/language";
import {
  type EditorState,
  type Extension,
  Facet,
  type Range,
  StateEffect,
  StateField,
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
import { type LazyModule, lazyModule } from "./lazyModule";

export interface KatexRenderer {
  render(source: string, element: HTMLElement, options: { readonly displayMode: boolean }): void;
  adoptStyles?(root: DocumentOrShadowRoot): void;
}

export interface EditorMathOptions {
  readonly loader?: LazyModule<KatexRenderer>;
}

interface MathSpan {
  readonly from: number;
  readonly to: number;
  readonly source: string;
  readonly raw: string;
  readonly displayMode: boolean;
}

const MAX_MATH_LENGTH = 20_000;
const MAX_BLOCK_MATH_LINES = 500;

const FRONTMATTER_OPEN = /^\uFEFF?---[ \t]*$/;
const FRONTMATTER_CLOSE = /^(?:---|\.\.\.)[ \t]*$/;
const FENCE_OPEN = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/;
const BLOCK_MATH_FENCE = /^[ \t]{0,3}\$\$[ \t]*$/;
const SINGLE_LINE_BLOCK_MATH = /^[ \t]{0,3}\$\$(?!\$)(.+)\$\$[ \t]*$/;

const SKIP_INLINE_SYNTAX = new Set([
  "FencedCode",
  "CodeBlock",
  "InlineCode",
  "CodeText",
  "CodeInfo",
  "CodeMark",
  "Frontmatter",
  "HTMLBlock",
  "HTMLTag",
  "URL",
  "Autolink",
  "Image",
]);

const SKIP_BLOCK_SYNTAX = new Set(["FencedCode", "CodeBlock", "Frontmatter", "HTMLBlock"]);

const DEFAULT_KATEX_LOADER = lazyModule<KatexRenderer>(() => import("./editorKatex"));

export const mathRendererLoader = Facet.define<
  LazyModule<KatexRenderer>,
  LazyModule<KatexRenderer>
>({
  combine: (values) => values.at(-1) ?? DEFAULT_KATEX_LOADER,
});

const katexLoaded = StateEffect.define<KatexRenderer>();

const katexRendererField = StateField.define<KatexRenderer | null>({
  create(state) {
    return state.facet(mathRendererLoader).loaded;
  },
  update(value, tr) {
    if (value !== null) {
      return value;
    }
    for (const effect of tr.effects) {
      if (effect.is(katexLoaded)) {
        return effect.value;
      }
    }
    return tr.state.facet(mathRendererLoader).loaded;
  },
});

function isEscaped(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text.charCodeAt(i) === 92; i -= 1) {
    slashes += 1;
  }
  return slashes % 2 === 1;
}

function isAsciiDigit(char: string | undefined): boolean {
  return char !== undefined && char >= "0" && char <= "9";
}

function isFenceClose(line: string, fenceChar: "`" | "~", fenceLength: number): boolean {
  const pattern = fenceChar === "`" ? /^[ \t]{0,3}(`{3,})[ \t]*$/ : /^[ \t]{0,3}(~{3,})[ \t]*$/;
  const match = pattern.exec(line);
  return match !== null && match[1].length >= fenceLength;
}

function parseSingleLineBlockMath(lineText: string): string | null {
  const match = SINGLE_LINE_BLOCK_MATH.exec(lineText);
  if (match === null) {
    return null;
  }
  const closeIdx = lineText.lastIndexOf("$$");
  if (closeIdx <= 0 || isEscaped(lineText, closeIdx)) {
    return null;
  }
  const openIdx = lineText.indexOf("$$");
  if (closeIdx < openIdx + 2) {
    return null;
  }
  const inner = lineText.slice(openIdx + 2, closeIdx);
  // Reject multiple separate `$$...$$` spans on the same line (those are inline math).
  for (let i = 0; i < inner.length - 1; i += 1) {
    if (inner[i] === "$" && inner[i + 1] === "$" && !isEscaped(inner, i)) {
      return null;
    }
  }
  const trimmed = inner.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_MATH_LENGTH) {
    return null;
  }
  return trimmed;
}

function findInlineMathInLine(
  lineText: string,
  lineFrom: number,
  isSkipped: (pos: number) => boolean,
): MathSpan[] {
  if (!lineText.includes("$")) {
    return [];
  }
  const spans: MathSpan[] = [];
  let i = 0;
  while (i < lineText.length) {
    if (lineText[i] !== "$" || isEscaped(lineText, i)) {
      i += 1;
      continue;
    }
    let runEnd = i;
    while (runEnd < lineText.length && lineText[runEnd] === "$") {
      runEnd += 1;
    }
    const runLen = runEnd - i;
    if (runLen > 2 || isSkipped(lineFrom + i)) {
      i = runEnd;
      continue;
    }

    if (runLen === 2) {
      let matched = false;
      for (let j = i + 2; j < lineText.length - 1; j += 1) {
        if (lineText[j] !== "$" || isEscaped(lineText, j)) {
          continue;
        }
        let closeEnd = j;
        while (closeEnd < lineText.length && lineText[closeEnd] === "$") {
          closeEnd += 1;
        }
        if (closeEnd - j === 2 && !isSkipped(lineFrom + j)) {
          const source = lineText.slice(i + 2, j).trim();
          if (source.length > 0 && source.length <= MAX_MATH_LENGTH) {
            spans.push({
              from: lineFrom + i,
              to: lineFrom + j + 2,
              source,
              raw: lineText.slice(i, j + 2),
              displayMode: false,
            });
            i = j + 2;
            matched = true;
            break;
          }
        }
        j = closeEnd - 1;
      }
      if (!matched) {
        i = runEnd;
      }
      continue;
    }

    // Single-dollar inline math `$...$`:
    // - Opening `$` cannot be followed by whitespace.
    // - Closing `$` cannot be preceded by whitespace or followed by an ASCII digit (`$5-$10`).
    const afterOpen = lineText[i + 1];
    if (afterOpen === undefined || afterOpen === " " || afterOpen === "\t") {
      i += 1;
      continue;
    }
    let foundCloser = false;
    for (let j = i + 1; j < lineText.length; j += 1) {
      if (lineText[j] !== "$" || isEscaped(lineText, j)) {
        continue;
      }
      foundCloser = true;
      if (isSkipped(lineFrom + j) || lineText[j + 1] === "$") {
        i = j;
        break;
      }
      const beforeClose = lineText[j - 1];
      const afterClose = lineText[j + 1];
      if (beforeClose !== " " && beforeClose !== "\t" && !isAsciiDigit(afterClose)) {
        const source = lineText.slice(i + 1, j);
        if (source.length > 0 && source.length <= MAX_MATH_LENGTH) {
          spans.push({
            from: lineFrom + i,
            to: lineFrom + j + 1,
            source,
            raw: lineText.slice(i, j + 1),
            displayMode: false,
          });
        }
        i = j + 1;
      } else {
        // An unescaped `$` cannot appear inside `$...$`; let the outer loop try opening from `j`.
        i = j;
      }
      break;
    }
    if (!foundCloser) {
      break;
    }
  }
  return spans;
}

function stripInlineCodeSpans(line: string): string {
  if (!line.includes("`")) {
    return line;
  }
  return line.replace(/(`+)[^`]*?\1/g, (match) => " ".repeat(match.length));
}

/**
 * Reports whether Markdown `text` contains any inline or block math outside frontmatter,
 * fenced code blocks, and inline code spans. Shared by the editor and Preview so KaTeX
 * stays lazy-loaded when a note has no math.
 */
export function hasMath(text: string): boolean {
  if (!text.includes("$")) {
    return false;
  }
  const lines = text.split(/\r?\n/);
  let lineIndex = 0;

  if (lines.length > 1 && FRONTMATTER_OPEN.test(lines[0])) {
    for (let j = 1; j < lines.length; j += 1) {
      if (FRONTMATTER_CLOSE.test(lines[j])) {
        lineIndex = j + 1;
        break;
      }
    }
  }

  let fenceChar: "`" | "~" | null = null;
  let fenceLength = 0;

  while (lineIndex < lines.length) {
    const line = lines[lineIndex];
    if (fenceChar === null) {
      const open = FENCE_OPEN.exec(line);
      if (open !== null && !(open[1][0] === "`" && open[2].includes("`"))) {
        fenceChar = open[1][0] as "`" | "~";
        fenceLength = open[1].length;
        lineIndex += 1;
        continue;
      }
    } else {
      if (isFenceClose(line, fenceChar, fenceLength)) {
        fenceChar = null;
        fenceLength = 0;
      }
      lineIndex += 1;
      continue;
    }

    if (line.includes("$$")) {
      if (parseSingleLineBlockMath(line) !== null) {
        return true;
      }
      if (BLOCK_MATH_FENCE.test(line)) {
        const limit = Math.min(lines.length, lineIndex + 1 + MAX_BLOCK_MATH_LINES);
        let closedAt = -1;
        for (let j = lineIndex + 1; j < limit; j += 1) {
          if (BLOCK_MATH_FENCE.test(lines[j])) {
            closedAt = j;
            break;
          }
        }
        if (closedAt !== -1) {
          const body = lines
            .slice(lineIndex + 1, closedAt)
            .join("\n")
            .trim();
          if (body.length > 0 && body.length <= MAX_MATH_LENGTH) {
            return true;
          }
          lineIndex = closedAt + 1;
          continue;
        }
      }
    }

    const stripped = stripInlineCodeSpans(line);
    if (findInlineMathInLine(stripped, 0, () => false).length > 0) {
      return true;
    }
    lineIndex += 1;
  }

  return false;
}

function insideSyntaxSet(state: EditorState, pos: number, names: ReadonlySet<string>): boolean {
  const tree = syntaxTree(state);
  if (pos >= tree.length) {
    return false;
  }
  for (let node: SyntaxNode | null = tree.resolveInner(pos, 1); node !== null; node = node.parent) {
    if (names.has(node.name)) {
      return true;
    }
  }
  return false;
}

function findBlockMathSpans(state: EditorState): MathSpan[] {
  const doc = state.doc;
  const spans: MathSpan[] = [];
  let lineNum = 1;

  if (doc.lines > 1 && FRONTMATTER_OPEN.test(doc.line(1).text)) {
    for (let j = 2; j <= doc.lines; j += 1) {
      if (FRONTMATTER_CLOSE.test(doc.line(j).text)) {
        lineNum = j + 1;
        break;
      }
    }
  }

  let fenceChar: "`" | "~" | null = null;
  let fenceLength = 0;

  while (lineNum <= doc.lines) {
    const line = doc.line(lineNum);
    const text = line.text;

    if (fenceChar === null) {
      const open = FENCE_OPEN.exec(text);
      if (open !== null && !(open[1][0] === "`" && open[2].includes("`"))) {
        fenceChar = open[1][0] as "`" | "~";
        fenceLength = open[1].length;
        lineNum += 1;
        continue;
      }
    } else {
      if (isFenceClose(text, fenceChar, fenceLength)) {
        fenceChar = null;
        fenceLength = 0;
      }
      lineNum += 1;
      continue;
    }

    if (!text.includes("$$") || insideSyntaxSet(state, line.from, SKIP_BLOCK_SYNTAX)) {
      lineNum += 1;
      continue;
    }

    const single = parseSingleLineBlockMath(text);
    if (single !== null) {
      spans.push({
        from: line.from,
        to: line.to,
        source: single,
        raw: text,
        displayMode: true,
      });
      lineNum += 1;
      continue;
    }

    if (BLOCK_MATH_FENCE.test(text)) {
      const maxClose = Math.min(doc.lines, lineNum + MAX_BLOCK_MATH_LINES);
      let closeLineNum = -1;
      for (let j = lineNum + 1; j <= maxClose; j += 1) {
        if (BLOCK_MATH_FENCE.test(doc.line(j).text)) {
          closeLineNum = j;
          break;
        }
      }
      if (closeLineNum !== -1) {
        const closeLine = doc.line(closeLineNum);
        const bodyFrom = line.to + 1;
        const bodyTo = Math.max(bodyFrom, closeLine.from - 1);
        const body = state.sliceDoc(bodyFrom, bodyTo).trim();
        if (body.length > 0 && body.length <= MAX_MATH_LENGTH) {
          spans.push({
            from: line.from,
            to: closeLine.to,
            source: body,
            raw: state.sliceDoc(line.from, closeLine.to),
            displayMode: true,
          });
        }
        lineNum = closeLineNum + 1;
        continue;
      }
    }

    lineNum += 1;
  }

  return spans;
}

class MathWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly raw: string,
    readonly displayMode: boolean,
    readonly renderer: KatexRenderer | null,
  ) {
    super();
  }

  eq(other: MathWidget): boolean {
    return (
      other.source === this.source &&
      other.raw === this.raw &&
      other.displayMode === this.displayMode &&
      other.renderer === this.renderer
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement(this.displayMode ? "div" : "span");
    const baseClass = this.displayMode
      ? "cm-md-math cm-md-math-block"
      : "cm-md-math cm-md-math-inline";

    if (this.renderer === null) {
      el.className = `${baseClass} cm-md-math-loading`;
      el.textContent = this.raw;
      return el;
    }

    this.renderer.adoptStyles?.(view.root);
    try {
      el.className = baseClass;
      this.renderer.render(this.source, el, { displayMode: this.displayMode });
    } catch (error) {
      el.className = `${baseClass} cm-md-math-error`;
      el.textContent = this.raw;
      el.title = error instanceof Error ? error.message : String(error);
    }
    return el;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

interface BlockMathState {
  readonly spans: readonly MathSpan[];
  readonly decorations: DecorationSet;
}

function buildBlockDecorations(state: EditorState, spans: readonly MathSpan[]): DecorationSet {
  if (spans.length === 0) {
    return Decoration.none;
  }
  const renderer = state.field(katexRendererField);
  const ranges: Range<Decoration>[] = [];
  for (const span of spans) {
    if (linesTouched(state, span.from, span.to)) {
      continue;
    }
    ranges.push(
      Decoration.replace({
        widget: new MathWidget(span.source, span.raw, true, renderer),
        block: true,
      }).range(span.from, span.to),
    );
  }
  return Decoration.set(ranges, true);
}

const blockMathField = StateField.define<BlockMathState>({
  create(state) {
    const spans = findBlockMathSpans(state);
    return { spans, decorations: buildBlockDecorations(state, spans) };
  },
  update(value, tr) {
    const treeChanged = syntaxTree(tr.state) !== syntaxTree(tr.startState);
    const rendererChanged =
      tr.state.field(katexRendererField) !== tr.startState.field(katexRendererField);
    if (tr.docChanged || treeChanged) {
      const spans = findBlockMathSpans(tr.state);
      return { spans, decorations: buildBlockDecorations(tr.state, spans) };
    }
    if (rendererChanged) {
      return { spans: value.spans, decorations: buildBlockDecorations(tr.state, value.spans) };
    }
    if (tr.selection !== undefined || tr.startState.readOnly !== tr.state.readOnly) {
      if (value.spans.length === 0) {
        return value;
      }
      return { spans: value.spans, decorations: buildBlockDecorations(tr.state, value.spans) };
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

function overlapsAnySpan(from: number, to: number, spans: readonly MathSpan[]): boolean {
  for (const span of spans) {
    if (span.from <= to && span.to >= from) {
      return true;
    }
    if (span.from > to) {
      break;
    }
  }
  return false;
}

function collectInlineMath(
  state: EditorState,
  ranges: readonly { readonly from: number; readonly to: number }[],
): { decorations: DecorationSet; foundAny: boolean } {
  if (ranges.length === 0) {
    return { decorations: Decoration.none, foundAny: false };
  }
  const blockSpans = state.field(blockMathField).spans;
  const renderer = state.field(katexRendererField);
  const decorations: Range<Decoration>[] = [];
  let foundAny = false;
  const visitedLines = new Set<number>();
  const isSkipped = (pos: number) => insideSyntaxSet(state, pos, SKIP_INLINE_SYNTAX);

  for (const visible of ranges) {
    let pos = visible.from;
    while (pos <= visible.to) {
      const line = state.doc.lineAt(pos);
      if (!visitedLines.has(line.number)) {
        visitedLines.add(line.number);
        if (!overlapsAnySpan(line.from, line.to, blockSpans) && line.text.includes("$")) {
          const lineSpans = findInlineMathInLine(line.text, line.from, isSkipped);
          for (const span of lineSpans) {
            if (span.from < visible.from || span.to > visible.to) {
              continue;
            }
            foundAny = true;
            if (selectionTouches(state, span.from, span.to)) {
              continue;
            }
            decorations.push(
              Decoration.replace({
                widget: new MathWidget(span.source, span.raw, false, renderer),
              }).range(span.from, span.to),
            );
          }
        }
      }
      if (line.to >= visible.to || line.to >= state.doc.length) {
        break;
      }
      pos = line.to + 1;
    }
  }

  return { decorations: Decoration.set(decorations, true), foundAny };
}

/**
 * Pure computation of inline math decorations restricted to `ranges`.
 * Exposed so unit tests can verify visible-range bounds directly.
 */
export function inlineMathDecorations(
  state: EditorState,
  ranges: readonly { readonly from: number; readonly to: number }[],
): DecorationSet {
  return collectInlineMath(state, ranges).decorations;
}

const inlineMathPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    private wasComposing = false;
    private destroyed = false;
    private loadRequested = false;

    constructor(view: EditorView) {
      const result = collectInlineMath(view.state, view.visibleRanges);
      this.decorations = result.decorations;
      const renderer = view.state.field(katexRendererField);
      if (renderer !== null) {
        renderer.adoptStyles?.(view.root);
      } else if (result.foundAny || view.state.field(blockMathField).spans.length > 0) {
        this.requestLoad(view);
      }
    }

    update(update: ViewUpdate) {
      if (update.view.composing) {
        this.wasComposing = true;
        this.decorations = this.decorations.map(update.changes);
        return;
      }
      const compositionEnded = this.wasComposing;
      this.wasComposing = false;
      const rendererChanged =
        update.state.field(katexRendererField) !== update.startState.field(katexRendererField);
      if (
        compositionEnded ||
        update.docChanged ||
        update.selectionSet ||
        update.viewportChanged ||
        rendererChanged ||
        update.startState.readOnly !== update.state.readOnly ||
        syntaxTree(update.startState) !== syntaxTree(update.state)
      ) {
        const result = collectInlineMath(update.state, update.view.visibleRanges);
        this.decorations = result.decorations;
        if (
          update.state.field(katexRendererField) === null &&
          (result.foundAny || update.state.field(blockMathField).spans.length > 0)
        ) {
          this.requestLoad(update.view);
        }
      }
    }

    destroy() {
      this.destroyed = true;
    }

    private requestLoad(view: EditorView) {
      if (this.loadRequested) {
        return;
      }
      this.loadRequested = true;
      const loader = view.state.facet(mathRendererLoader);
      loader.load().then(
        (renderer) => {
          if (this.destroyed) {
            return;
          }
          renderer.adoptStyles?.(view.root);
          view.dispatch({ effects: katexLoaded.of(renderer) });
        },
        () => {
          this.loadRequested = false;
        },
      );
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

const EDITOR_MATH_THEME = EditorView.theme({
  ".cm-md-math": {
    cursor: "pointer",
  },
  ".cm-md-math-block": {
    display: "block",
    overflowX: "auto",
    overflowY: "hidden",
    padding: "0.25rem 0",
  },
  ".cm-md-math-block .katex-display": {
    margin: "0.5em 0",
  },
  ".cm-md-math-loading": {
    fontFamily:
      "var(--markyard-font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace)",
    color: "var(--cm-muted, #737373)",
  },
  ":where(.cm-md-math-block).cm-md-math-loading": {
    whiteSpace: "pre-wrap",
  },
  ".cm-md-math-error": {
    color: "var(--cm-code-deleted, #b91c1c)",
    textDecoration: "underline wavy var(--cm-code-deleted, #b91c1c)",
    fontFamily:
      "var(--markyard-font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace)",
    fontSize: "0.9em",
  },
  ":where(.cm-md-math-block).cm-md-math-error": {
    whiteSpace: "pre-wrap",
    padding: "0.5rem 0.75rem",
    borderRadius: "0.375rem",
    backgroundColor: "var(--cm-code-bg, #f5f5f5)",
    textDecoration: "none",
    borderLeft: "2px solid var(--cm-code-deleted, #b91c1c)",
  },
});

/** CodeMirror extension that renders inline and block LaTeX math with lazy-loaded KaTeX. */
export function editorMath(options: EditorMathOptions = {}): Extension {
  return [
    options.loader ? mathRendererLoader.of(options.loader) : [],
    katexRendererField,
    blockMathField,
    inlineMathPlugin,
    EDITOR_MATH_THEME,
  ];
}
