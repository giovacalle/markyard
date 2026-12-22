// Live code block frames for plain (non-plugin) fenced code inside the CodeMirror editor.
// Every line of a closed fence gets `cm-md-codeblock` (plus `-begin` / `-end` on the fence lines).
// While the selection is outside the fence, the opening fence line becomes a header with the
// language label and a Copy button and the closing fence line is
// hidden; touching any fence line reveals both fence lines while the frame stays.
// Fences owned by `live-preview` fence plugins (ADR 0010) are left to `fencePreviews`.
import type { EditorState, Extension } from "@codemirror/state";
import { EditorView, WidgetType } from "@codemirror/view";
import { type ConcealRule, concealRules, type SyntaxNode } from "./concealMarkup";
import { isLivePreviewFence } from "./fencePreviews";

const COPIED_RESET_MS = 1_500;

function setCopyState(button: HTMLButtonElement, copied: boolean): void {
  button.setAttribute("aria-label", copied ? "Copied" : "Copy code");
  button.textContent = copied ? "Copied" : "Copy";
}

class CodeFrameHeaderWidget extends WidgetType {
  constructor(
    readonly language: string,
    readonly code: string,
  ) {
    super();
  }

  eq(other: CodeFrameHeaderWidget): boolean {
    return other.language === this.language && other.code === this.code;
  }

  toDOM(): HTMLElement {
    const header = document.createElement("span");
    header.className = "cm-md-codeblock-header";

    const label = document.createElement("span");
    label.className = "cm-md-codeblock-language";
    label.textContent = this.language;

    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "cm-md-codeblock-copy";
    setCopyState(copy, false);
    // Keep the editor selection where it is: pressing Copy must not reveal the fence source.
    copy.addEventListener("mousedown", (event) => event.preventDefault());
    copy.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      void navigator.clipboard?.writeText(this.code).then(
        () => {
          setCopyState(copy, true);
          window.setTimeout(() => setCopyState(copy, false), COPIED_RESET_MS);
        },
        () => undefined,
      );
    });

    header.append(label, copy);
    return header;
  }

  ignoreEvent(event: Event): boolean {
    const target = event.target;
    return target instanceof Element && target.closest("button") !== null;
  }
}

/** Fence body without container prefixes (`> `, list indent) or the final newline: what Copy writes. */
function fenceCode(state: EditorState, node: SyntaxNode): string {
  return node
    .getChildren("CodeText")
    .map((chunk) => state.sliceDoc(chunk.from, chunk.to))
    .join("")
    .replace(/\r?\n$/, "");
}

const codeFrameRule: ConcealRule = {
  nodes: ["FencedCode"],
  decorate(node, ctx) {
    const { state } = ctx;
    const info = node.getChild("CodeInfo");
    const infoText = info === null ? "" : state.sliceDoc(info.from, info.to);
    if (isLivePreviewFence(state, infoText)) {
      return false;
    }
    const marks = node.getChildren("CodeMark");
    // An unclosed fence runs to the end of the note while it is being typed: leave it as source.
    if (marks.length < 2) {
      return false;
    }
    const closeMark = marks[marks.length - 1];
    const openLine = state.doc.lineAt(node.from);
    const closeLine = state.doc.lineAt(closeMark.from);

    const start = Math.max(openLine.from, ctx.visibleFrom);
    const end = Math.min(closeLine.to, ctx.visibleTo);
    for (let pos = start; pos <= end;) {
      const line = state.doc.lineAt(pos);
      let className = "cm-md-codeblock";
      if (line.number === openLine.number) {
        className += " cm-md-codeblock-begin";
      }
      if (line.number === closeLine.number) {
        className += " cm-md-codeblock-end";
      }
      ctx.line(line.from, { class: className });
      if (line.to >= end) {
        break;
      }
      pos = line.to + 1;
    }

    if (ctx.linesTouched(node.from, closeMark.to)) {
      return;
    }
    const language = infoText.trim().split(/\s/, 1)[0] ?? "";
    ctx.replace(
      node.from,
      openLine.to,
      new CodeFrameHeaderWidget(language, fenceCode(state, node)),
    );
    ctx.hide(closeMark.from, closeLine.to);
    // Descend so container marks inside the fence (blockquote `> `) keep their own conceal rules.
  },
};

const EDITOR_CODE_FRAMES_THEME = EditorView.theme({
  ".cm-md-codeblock": {
    backgroundColor: "var(--cm-code-bg, #f5f5f5)",
    borderLeft: "1px solid var(--cm-widget-border, #d4d4d4)",
    borderRight: "1px solid var(--cm-widget-border, #d4d4d4)",
    paddingLeft: "0.75rem",
    paddingRight: "0.75rem",
  },
  ".cm-md-codeblock-begin": {
    borderTop: "1px solid var(--cm-widget-border, #d4d4d4)",
    borderTopLeftRadius: "0.5rem",
    borderTopRightRadius: "0.5rem",
    paddingTop: "0.25rem",
  },
  ".cm-md-codeblock-end": {
    borderBottom: "1px solid var(--cm-widget-border, #d4d4d4)",
    borderBottomLeftRadius: "0.5rem",
    borderBottomRightRadius: "0.5rem",
    paddingBottom: "0.25rem",
  },
  ".cm-md-codeblock-header": {
    display: "inline-flex",
    width: "100%",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "0.5rem",
    fontFamily:
      'var(--markyard-font-ui, var(--default-font-family, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif))',
    fontSize: "0.75rem",
    lineHeight: "1.5",
    color: "var(--cm-quote, #525252)",
  },
  ".cm-md-codeblock-language": {
    fontFamily:
      "var(--markyard-font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace)",
    textTransform: "lowercase",
  },
  ".cm-md-codeblock-copy": {
    // A 24px target (WCAG 2.5.8) that does not grow the header line.
    minHeight: "1.5rem",
    marginBlock: "-0.1875rem",
    padding: "0.125rem 0.375rem",
    borderRadius: "0.375rem",
    border: "0",
    backgroundColor: "transparent",
    color: "inherit",
    fontFamily: "inherit",
    fontSize: "inherit",
    fontWeight: "500",
    lineHeight: "1.25",
    cursor: "pointer",
  },
  ".cm-md-codeblock-copy:hover": {
    backgroundColor: "var(--cm-active-line, rgba(0, 0, 0, 0.05))",
    color: "var(--cm-fg, #171717)",
  },
  ".cm-md-codeblock-copy:focus-visible": {
    outline: "2px solid var(--markyard-accent, var(--cm-link, #2563eb))",
    outlineOffset: "2px",
  },
});

/** CodeMirror extension that frames plain fenced code blocks with a language label and Copy. */
export const editorCodeFrames: Extension = [
  concealRules.of(codeFrameRule),
  EDITOR_CODE_FRAMES_THEME,
];
