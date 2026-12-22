// Generic CodeMirror conceal layer driven by the Lezer syntax tree over visible ranges.
// Hides Markdown syntax markers when the selection does not touch the construct, and reveals
// the source as soon as any cursor or selection range enters it (line-granular for block marks).
//
// Architectural note for downstream live-preview slices:
// ViewPlugins cannot emit block widgets or decorations that replace across line breaks.
// Inline conceal rules register on `concealRules` and run inside this single ViewPlugin pass;
// slices that need block widgets (tables, bookmark cards, block math) should define a StateField
// and reuse `selectionTouches` and `linesTouched` from this module.
import { syntaxTree } from "@codemirror/language";
import { type EditorState, type Extension, Facet, type Range } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";

export type SyntaxNode = ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]>;

export interface ConcealDecorationSpec {
  readonly class?: string;
  readonly attributes?: Record<string, string>;
}

export interface ConcealContext {
  readonly state: EditorState;
  readonly visibleFrom: number;
  readonly visibleTo: number;
  hide(from: number, to: number): void;
  replace(from: number, to: number, widget: WidgetType): void;
  mark(from: number, to: number, spec: ConcealDecorationSpec): void;
  line(pos: number, spec: ConcealDecorationSpec): void;
  touched(from: number, to: number): boolean;
  linesTouched(from: number, to: number): boolean;
  /** Stop lower-precedence rules on the same node from running (still descends into children). */
  claim(): void;
  /** Suppress `hide`, `replace`, and `mark` emitted by later rules overlapping `[from, to]`. */
  suppress(from: number, to: number): void;
}

export interface ConcealRule {
  readonly nodes: readonly string[];
  /** Return `false` to skip descending into this node's children (e.g. when replacing the whole node). */
  decorate(node: SyntaxNode, ctx: ConcealContext): boolean | void;
}

/**
 * Facet for registering Lezer-node conceal rules that run inside the shared visible-range
 * ViewPlugin pass.
 */
export const concealRules = Facet.define<ConcealRule, ReadonlyMap<string, readonly ConcealRule[]>>({
  combine(rules) {
    const byNode = new Map<string, ConcealRule[]>();
    for (const rule of rules) {
      for (const name of rule.nodes) {
        let bucket = byNode.get(name);
        if (bucket === undefined) {
          bucket = [];
          byNode.set(name, bucket);
        }
        bucket.push(rule);
      }
    }
    return byNode;
  },
});

/** True when any selection range (including secondary multi-cursors) overlaps `[from, to]`. Always false while read-only. */
export function selectionTouches(state: EditorState, from: number, to: number): boolean {
  if (state.readOnly) {
    return false;
  }
  return state.selection.ranges.some((range) => range.from <= to && range.to >= from);
}

/** True when any selection range intersects the full line span covering `[from, to]`. */
export function linesTouched(state: EditorState, from: number, to: number): boolean {
  const start = state.doc.lineAt(from).from;
  const end = state.doc.lineAt(to).to;
  return selectionTouches(state, start, end);
}

const HIDE_DECORATION = Decoration.replace({});

class HrWidget extends WidgetType {
  eq(): boolean {
    return true;
  }

  toDOM(): HTMLElement {
    const hr = document.createElement("hr");
    hr.className = "cm-md-hr";
    return hr;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

const HR_WIDGET = new HrWidget();

class BulletWidget extends WidgetType {
  eq(): boolean {
    return true;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-md-bullet";
    span.textContent = "•";
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

const BULLET_WIDGET = new BulletWidget();

const ATX_HEADING_NODES = [
  "ATXHeading1",
  "ATXHeading2",
  "ATXHeading3",
  "ATXHeading4",
  "ATXHeading5",
  "ATXHeading6",
] as const;

const atxHeadingRule: ConcealRule = {
  nodes: ATX_HEADING_NODES,
  decorate(node, ctx) {
    const level = node.name.slice("ATXHeading".length);
    ctx.line(node.from, {
      class: `cm-md-heading cm-md-h${level}`,
      attributes: { role: "heading", "aria-level": level },
    });
    if (ctx.linesTouched(node.from, node.to)) {
      return;
    }
    const line = ctx.state.doc.lineAt(node.from);
    for (const mark of node.getChildren("HeaderMark")) {
      if (mark.from === node.from) {
        const nextChar = mark.to < line.to ? ctx.state.sliceDoc(mark.to, mark.to + 1) : "";
        const hideTo = nextChar === " " || nextChar === "\t" ? mark.to + 1 : mark.to;
        ctx.hide(mark.from, hideTo);
      } else {
        let hideFrom = mark.from;
        while (hideFrom > node.from) {
          const prev = ctx.state.sliceDoc(hideFrom - 1, hideFrom);
          if (prev !== " " && prev !== "\t") {
            break;
          }
          hideFrom -= 1;
        }
        ctx.hide(hideFrom, mark.to);
      }
    }
  },
};

const SETEXT_HEADING_NODES = ["SetextHeading1", "SetextHeading2"] as const;

const setextHeadingRule: ConcealRule = {
  nodes: SETEXT_HEADING_NODES,
  decorate(node, ctx) {
    const level = node.name.slice("SetextHeading".length);
    const mark = node.getChild("HeaderMark");
    const underlineLineFrom = mark !== null ? ctx.state.doc.lineAt(mark.from).from : node.to + 1;
    const start = Math.max(node.from, ctx.visibleFrom);
    const end = Math.min(node.to, ctx.visibleTo);
    for (let pos = start; pos <= end;) {
      const line = ctx.state.doc.lineAt(pos);
      if (line.from < underlineLineFrom) {
        ctx.line(line.from, {
          class: `cm-md-heading cm-md-h${level}`,
          attributes: { role: "heading", "aria-level": level },
        });
      }
      if (line.to >= end || line.to >= ctx.state.doc.length) {
        break;
      }
      pos = line.to + 1;
    }
  },
};

const emphasisRule: ConcealRule = {
  nodes: ["Emphasis", "StrongEmphasis"],
  decorate(node, ctx) {
    if (ctx.touched(node.from, node.to)) {
      return;
    }
    for (const mark of node.getChildren("EmphasisMark")) {
      ctx.hide(mark.from, mark.to);
    }
  },
};

const strikethroughRule: ConcealRule = {
  nodes: ["Strikethrough"],
  decorate(node, ctx) {
    if (ctx.touched(node.from, node.to)) {
      return;
    }
    for (const mark of node.getChildren("StrikethroughMark")) {
      ctx.hide(mark.from, mark.to);
    }
  },
};

const inlineCodeRule: ConcealRule = {
  nodes: ["InlineCode"],
  decorate(node, ctx) {
    if (ctx.touched(node.from, node.to)) {
      return;
    }
    for (const mark of node.getChildren("CodeMark")) {
      ctx.hide(mark.from, mark.to);
    }
  },
};

const blockquoteRule: ConcealRule = {
  nodes: ["Blockquote"],
  decorate(node, ctx) {
    // Nested blockquotes are wholly contained inside their outer Blockquote; emit line classes once.
    for (let ancestor = node.parent; ancestor !== null; ancestor = ancestor.parent) {
      if (ancestor.name === "Blockquote") {
        return;
      }
    }
    const start = Math.max(node.from, ctx.visibleFrom);
    const end = Math.min(node.to, ctx.visibleTo);
    for (let pos = start; pos <= end;) {
      const line = ctx.state.doc.lineAt(pos);
      ctx.line(line.from, { class: "cm-md-blockquote" });
      if (line.to >= end || line.to >= ctx.state.doc.length) {
        break;
      }
      pos = line.to + 1;
    }
  },
};

const quoteMarkRule: ConcealRule = {
  nodes: ["QuoteMark"],
  decorate(node, ctx) {
    if (ctx.linesTouched(node.from, node.to)) {
      return;
    }
    const line = ctx.state.doc.lineAt(node.from);
    const nextChar = node.to < line.to ? ctx.state.sliceDoc(node.to, node.to + 1) : "";
    const hideTo = nextChar === " " ? node.to + 1 : node.to;
    ctx.hide(node.from, hideTo);
  },
};

const horizontalRuleRule: ConcealRule = {
  nodes: ["HorizontalRule"],
  decorate(node, ctx) {
    if (ctx.linesTouched(node.from, node.to)) {
      return;
    }
    ctx.replace(node.from, node.to, HR_WIDGET);
  },
};

const bulletListMarkRule: ConcealRule = {
  nodes: ["ListMark"],
  decorate(node, ctx) {
    const listItem = node.parent;
    if (listItem?.name !== "ListItem" || listItem.parent?.name !== "BulletList") {
      return;
    }
    // `editorTasks` owns the `- [ ]` / `- [x]` prefix on task list items.
    if (listItem.getChild("Task") !== null) {
      return;
    }
    if (ctx.touched(node.from, node.to)) {
      return;
    }
    ctx.replace(node.from, node.to, BULLET_WIDGET);
  },
};

const rawHtmlRule: ConcealRule = {
  nodes: ["HTMLTag", "HTMLBlock"],
  decorate(node, ctx) {
    ctx.mark(node.from, node.to, { class: "cm-md-html" });
  },
};

const BUILTIN_RULES: readonly ConcealRule[] = [
  atxHeadingRule,
  setextHeadingRule,
  emphasisRule,
  strikethroughRule,
  inlineCodeRule,
  blockquoteRule,
  quoteMarkRule,
  horizontalRuleRule,
  bulletListMarkRule,
  rawHtmlRule,
];

/**
 * Pure computation of conceal decorations restricted to `ranges`.
 * Exposed so unit tests and downstream slices can verify visible-range bounds directly.
 */
export function concealDecorations(
  state: EditorState,
  ranges: readonly { readonly from: number; readonly to: number }[],
): DecorationSet {
  const rulesByNode = state.facet(concealRules);
  if (rulesByNode.size === 0 || ranges.length === 0) {
    return Decoration.none;
  }

  const decorations: Range<Decoration>[] = [];
  const tree = syntaxTree(state);

  for (const visible of ranges) {
    const suppressed: Array<{ readonly from: number; readonly to: number }> = [];
    const isSuppressed = (from: number, to: number): boolean =>
      suppressed.some((range) => from < range.to && to > range.from);
    let claimed = false;

    const ctx: ConcealContext = {
      state,
      visibleFrom: visible.from,
      visibleTo: visible.to,
      hide(from, to) {
        if (from < to && from >= visible.from && to <= visible.to && !isSuppressed(from, to)) {
          decorations.push(HIDE_DECORATION.range(from, to));
        }
      },
      replace(from, to, widget) {
        if (from < to && from >= visible.from && to <= visible.to && !isSuppressed(from, to)) {
          decorations.push(Decoration.replace({ widget }).range(from, to));
        }
      },
      mark(from, to, spec) {
        const clampedFrom = Math.max(from, visible.from);
        const clampedTo = Math.min(to, visible.to);
        if (clampedFrom < clampedTo && !isSuppressed(clampedFrom, clampedTo)) {
          decorations.push(Decoration.mark(spec).range(clampedFrom, clampedTo));
        }
      },
      line(pos, spec) {
        const lineStart = state.doc.lineAt(pos).from;
        if (lineStart >= visible.from && lineStart <= visible.to) {
          decorations.push(Decoration.line(spec).range(lineStart));
        }
      },
      touched(from, to) {
        return selectionTouches(state, from, to);
      },
      linesTouched(from, to) {
        return linesTouched(state, from, to);
      },
      claim() {
        claimed = true;
      },
      suppress(from, to) {
        if (from < to) {
          suppressed.push({ from, to });
        }
      },
    };

    tree.iterate({
      from: visible.from,
      to: visible.to,
      enter(ref) {
        const matched = rulesByNode.get(ref.name);
        if (matched === undefined) {
          return;
        }
        const node = ref.node;
        let skipChildren = false;
        for (const rule of matched) {
          claimed = false;
          if (rule.decorate(node, ctx) === false) {
            skipChildren = true;
          }
          if (claimed) {
            break;
          }
        }
        if (skipChildren) {
          return false;
        }
      },
    });
  }

  return Decoration.set(decorations, true);
}

const concealPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    private wasComposing = false;

    constructor(view: EditorView) {
      this.decorations = concealDecorations(view.state, view.visibleRanges);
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
        syntaxTree(update.startState) !== syntaxTree(update.state) ||
        update.startState.facet(concealRules) !== update.state.facet(concealRules)
      ) {
        this.decorations = concealDecorations(update.state, update.view.visibleRanges);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

const CONCEAL_THEME = EditorView.theme({
  ".cm-md-heading": {
    fontWeight: "600",
    color: "var(--cm-heading, #0a0a0a)",
  },
  ".cm-md-h1": {
    fontSize: "1.6em",
    fontWeight: "700",
    lineHeight: "1.3",
  },
  ".cm-md-h2": {
    fontSize: "1.35em",
    fontWeight: "700",
    lineHeight: "1.35",
  },
  ".cm-md-h3": {
    fontSize: "1.15em",
    fontWeight: "600",
    lineHeight: "1.4",
  },
  ".cm-md-blockquote": {
    borderLeft: "2px solid var(--cm-widget-border, #d4d4d4)",
    paddingLeft: "0.75rem",
    color: "var(--cm-quote, #525252)",
    fontStyle: "italic",
  },
  ".cm-md-hr": {
    display: "inline-block",
    width: "100%",
    border: "none",
    borderTop: "1px solid var(--cm-widget-border, #d4d4d4)",
    verticalAlign: "middle",
    margin: "0.5em 0",
    cursor: "pointer",
  },
  ".cm-md-bullet": {
    color: "var(--cm-quote, #525252)",
  },
  ".cm-md-html, :where(.cm-md-html) *": {
    color: "var(--cm-muted, #737373)",
  },
});

/** CodeMirror extension that conceals Markdown syntax outside the active selection. */
export const concealMarkup: Extension = [
  BUILTIN_RULES.map((rule) => concealRules.of(rule)),
  concealPlugin,
  CONCEAL_THEME,
];
