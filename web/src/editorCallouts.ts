// Live GitHub/Obsidian callouts (`> [!type] Title`) inside the CodeMirror editor.
// Decorates every line of a matching blockquote with `cm-md-callout cm-md-callout-<type>` and
// replaces the first line with a title widget (icon + title) while the selection is outside the
// callout; entering the callout reveals the raw Markdown source while keeping its frame.
import { syntaxTree } from "@codemirror/language";
import { type EditorState, type Extension, Prec } from "@codemirror/state";
import { EditorView, WidgetType } from "@codemirror/view";
import { type ConcealRule, concealRules, type SyntaxNode } from "./concealMarkup";
import { type CalloutType, parseCalloutMarker } from "./remarkCallouts";

const SVG_NS = "http://www.w3.org/2000/svg";

type SvgElementSpec =
  | { readonly tag: "circle"; readonly cx: string; readonly cy: string; readonly r: string }
  | { readonly tag: "path"; readonly d: string };

// Exact icon geometry shared with `CALLOUT_ICONS` in `Preview.tsx` (`components/icons.tsx`).
const CALLOUT_ICON_SHAPES: Record<CalloutType, readonly SvgElementSpec[]> = {
  note: [
    { tag: "circle", cx: "12", cy: "12", r: "9" },
    { tag: "path", d: "M12 16v-4M12 8h.01" },
  ],
  tip: [
    { tag: "path", d: "M9 18h6M10 22h4" },
    {
      tag: "path",
      d: "M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.3 1 2.1V17h6v-.2c0-.8.4-1.6 1-2.1A7 7 0 0 0 12 2Z",
    },
  ],
  important: [
    { tag: "path", d: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z" },
    { tag: "path", d: "M12 7v4M12 14h.01" },
  ],
  warning: [
    {
      tag: "path",
      d: "M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z",
    },
    { tag: "path", d: "M12 9v4M12 17h.01" },
  ],
  caution: [
    { tag: "path", d: "M7.9 2h8.2L22 7.9v8.2L16.1 22H7.9L2 16.1V7.9Z" },
    { tag: "path", d: "M12 8v4M12 16h.01" },
  ],
};

function createCalloutIcon(type: CalloutType): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("class", "cm-md-callout-icon");
  for (const shape of CALLOUT_ICON_SHAPES[type]) {
    if (shape.tag === "circle") {
      const circle = document.createElementNS(SVG_NS, "circle");
      circle.setAttribute("cx", shape.cx);
      circle.setAttribute("cy", shape.cy);
      circle.setAttribute("r", shape.r);
      svg.appendChild(circle);
    } else {
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", shape.d);
      svg.appendChild(path);
    }
  }
  return svg;
}

class CalloutTitleWidget extends WidgetType {
  constructor(
    readonly type: CalloutType,
    readonly title: string,
  ) {
    super();
  }

  eq(other: CalloutTitleWidget): boolean {
    return other.type === this.type && other.title === this.title;
  }

  toDOM(): HTMLElement {
    const wrapper = document.createElement("span");
    wrapper.className = "cm-md-callout-title";
    wrapper.dataset.callout = this.type;
    wrapper.appendChild(createCalloutIcon(this.type));
    const label = document.createElement("span");
    label.textContent = this.title;
    wrapper.appendChild(label);
    return wrapper;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

function isNestedBlockquote(node: SyntaxNode): boolean {
  for (let ancestor = node.parent; ancestor !== null; ancestor = ancestor.parent) {
    if (ancestor.name === "Blockquote") {
      return true;
    }
  }
  return false;
}

function firstContentChild(node: SyntaxNode): SyntaxNode | null {
  for (let child = node.firstChild; child !== null; child = child.nextSibling) {
    if (child.name !== "QuoteMark") {
      return child;
    }
  }
  return null;
}

const HEADING_NODE = /^(?:ATXHeading[1-6]|SetextHeading[12])$/;

function headingLineStarts(state: EditorState, from: number, to: number): Set<number> {
  const starts = new Set<number>();
  syntaxTree(state).iterate({
    from,
    to,
    enter(ref) {
      if (!HEADING_NODE.test(ref.name)) {
        return;
      }
      if (ref.name.startsWith("ATXHeading")) {
        starts.add(state.doc.lineAt(ref.from).from);
        return false;
      }
      const mark = ref.node.getChild("HeaderMark");
      const underlineFrom = mark !== null ? state.doc.lineAt(mark.from).from : ref.to + 1;
      const clampedStart = Math.max(ref.from, from);
      const clampedEnd = Math.min(ref.to, to);
      for (let pos = clampedStart; pos <= clampedEnd;) {
        const line = state.doc.lineAt(pos);
        if (line.from < underlineFrom) {
          starts.add(line.from);
        }
        if (line.to >= clampedEnd || line.to >= state.doc.length) {
          break;
        }
        pos = line.to + 1;
      }
      return false;
    },
  });
  return starts;
}

const calloutRule: ConcealRule = {
  nodes: ["Blockquote"],
  decorate(node, ctx) {
    if (isNestedBlockquote(node)) {
      return;
    }
    const firstLine = ctx.state.doc.lineAt(node.from);
    const firstChild = firstContentChild(node);
    if (
      firstChild === null ||
      firstChild.name !== "Paragraph" ||
      firstChild.from < firstLine.from ||
      firstChild.from > firstLine.to
    ) {
      return;
    }
    const callout = parseCalloutMarker(ctx.state.sliceDoc(firstChild.from, firstLine.to));
    if (callout === null) {
      return;
    }

    ctx.claim();

    const effectiveTo =
      node.to > node.from && ctx.state.sliceDoc(node.to - 1, node.to) === "\n"
        ? node.to - 1
        : node.to;
    const lastLine = ctx.state.doc.lineAt(effectiveTo);
    const start = Math.max(node.from, ctx.visibleFrom);
    const end = Math.min(effectiveTo, ctx.visibleTo);

    const headingLines = headingLineStarts(ctx.state, start, end);
    const noteAttributes = { role: "note", "aria-label": callout.title };

    for (let pos = start; pos <= end;) {
      const line = ctx.state.doc.lineAt(pos);
      let className = `cm-md-callout cm-md-callout-${callout.type}`;
      if (line.from === firstLine.from) {
        className += " cm-md-callout-first";
      }
      if (line.from === lastLine.from) {
        className += " cm-md-callout-last";
      }
      ctx.line(
        line.from,
        headingLines.has(line.from)
          ? { class: className }
          : { class: className, attributes: noteAttributes },
      );
      if (line.to >= end || line.to >= ctx.state.doc.length) {
        break;
      }
      pos = line.to + 1;
    }

    if (ctx.linesTouched(node.from, effectiveTo)) {
      ctx.suppress(firstLine.from, firstLine.to);
      syntaxTree(ctx.state).iterate({
        from: start,
        to: end,
        enter(ref) {
          if (ref.name === "QuoteMark") {
            ctx.suppress(ref.from, ref.to);
          }
        },
      });
      return;
    }

    ctx.replace(node.from, firstLine.to, new CalloutTitleWidget(callout.type, callout.title));
    ctx.suppress(firstLine.from, firstLine.to);
  },
};

const EDITOR_CALLOUTS_THEME = EditorView.theme({
  ".cm-md-callout": {
    borderLeft: "4px solid var(--cm-callout-border, #3b82f6)",
    backgroundColor: "var(--cm-callout-bg, #eff6ff)",
    paddingLeft: "1rem",
    paddingRight: "1rem",
    color: "var(--cm-fg, #171717)",
    fontStyle: "normal",
  },
  ".cm-md-callout-first": {
    paddingTop: "0.75rem",
    borderTopLeftRadius: "0.5rem",
    borderTopRightRadius: "0.5rem",
  },
  ".cm-md-callout-first:where(:not(.cm-md-callout-last))": {
    paddingBottom: "0.25rem",
  },
  ".cm-md-callout-last": {
    paddingBottom: "0.75rem",
    borderBottomLeftRadius: "0.5rem",
    borderBottomRightRadius: "0.5rem",
  },
  ".cm-md-callout-note": {
    "--cm-callout-border": "var(--cm-callout-note-border, #3b82f6)",
    "--cm-callout-bg": "var(--cm-callout-note-bg, #eff6ff)",
    "--cm-callout-title": "var(--cm-callout-note-title, #1d4ed8)",
  },
  ".cm-md-callout-tip": {
    "--cm-callout-border": "var(--cm-callout-tip-border, #10b981)",
    "--cm-callout-bg": "var(--cm-callout-tip-bg, #ecfdf5)",
    "--cm-callout-title": "var(--cm-callout-tip-title, #047857)",
  },
  ".cm-md-callout-important": {
    "--cm-callout-border": "var(--cm-callout-important-border, #8b5cf6)",
    "--cm-callout-bg": "var(--cm-callout-important-bg, #f5f3ff)",
    "--cm-callout-title": "var(--cm-callout-important-title, #6d28d9)",
  },
  ".cm-md-callout-warning": {
    "--cm-callout-border": "var(--cm-callout-warning-border, #f59e0b)",
    "--cm-callout-bg": "var(--cm-callout-warning-bg, #fffbeb)",
    "--cm-callout-title": "var(--cm-callout-warning-title, #92400e)",
  },
  ".cm-md-callout-caution": {
    "--cm-callout-border": "var(--cm-callout-caution-border, #ef4444)",
    "--cm-callout-bg": "var(--cm-callout-caution-bg, #fef2f2)",
    "--cm-callout-title": "var(--cm-callout-caution-title, #b91c1c)",
  },
  ".cm-md-callout-title": {
    display: "inline-flex",
    alignItems: "center",
    gap: "0.5rem",
    fontWeight: "600",
    color: "var(--cm-callout-title, #1d4ed8)",
    cursor: "pointer",
  },
  ".cm-md-callout-icon": {
    width: "1rem",
    height: "1rem",
    flexShrink: "0",
  },
});

/** CodeMirror extension that renders GitHub/Obsidian callouts live inside the editor. */
export const editorCallouts: Extension = [
  Prec.high(concealRules.of(calloutRule)),
  EDITOR_CALLOUTS_THEME,
];
