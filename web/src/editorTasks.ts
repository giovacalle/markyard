// Live task list checkboxes inside the CodeMirror editor.
// Replaces each GFM task marker (`- [ ]`, `* [x]`, `1. [ ]`, ...) with a native checkbox widget
// while the selection does not touch the marker range, keeping the task text editable in place.
// Clicking toggles the marker in a single transaction (one undo step) and is disabled under
// `EditorState.readOnly`.
import type { Extension } from "@codemirror/state";
import { EditorView, WidgetType } from "@codemirror/view";
import { stripInlineMarkdown } from "./commandSearch";
import { type ConcealRule, concealRules } from "./concealMarkup";

const TASK_PREFIX = /^(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?\[([ xX])\]/;
const DEFAULT_TASK_LABEL = "Toggle task";

function taskLabel(raw: string): string {
  const plain = stripInlineMarkdown(
    raw.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2").replace(/\[\[([^\]]+)\]\]/g, "$1"),
  );
  return plain.length > 0 ? plain : DEFAULT_TASK_LABEL;
}

function taskCharAtWidget(
  view: EditorView,
  input: HTMLInputElement,
): { charPos: number; checked: boolean } | null {
  let pos: number;
  try {
    pos = view.posAtDOM(input);
  } catch {
    return null;
  }
  if (pos < 0 || pos > view.state.doc.length) {
    return null;
  }
  const line = view.state.doc.lineAt(pos);
  const match = TASK_PREFIX.exec(view.state.sliceDoc(pos, line.to));
  if (match === null) {
    return null;
  }
  return {
    charPos: pos + match[0].length - 2,
    checked: match[1] === "x" || match[1] === "X",
  };
}

class CheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly readOnly: boolean,
    readonly label: string,
  ) {
    super();
  }

  eq(other: CheckboxWidget): boolean {
    return (
      other.checked === this.checked &&
      other.readOnly === this.readOnly &&
      other.label === this.label
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "cm-md-task";
    input.setAttribute("aria-label", this.label);
    input.checked = this.checked;
    input.disabled = this.readOnly;
    input.addEventListener("change", () => {
      const found = taskCharAtWidget(view, input);
      if (view.state.readOnly || found === null) {
        if (found !== null) {
          input.checked = found.checked;
        }
        return;
      }
      view.dispatch({
        changes: {
          from: found.charPos,
          to: found.charPos + 1,
          insert: found.checked ? " " : "x",
        },
        userEvent: "input.toggle",
      });
    });
    return input;
  }

  updateDOM(dom: HTMLElement): boolean {
    if (!(dom instanceof HTMLInputElement)) {
      return false;
    }
    dom.checked = this.checked;
    dom.disabled = this.readOnly;
    dom.setAttribute("aria-label", this.label);
    return true;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

const taskCheckboxRule: ConcealRule = {
  nodes: ["Task"],
  decorate(node, ctx) {
    const marker = node.getChild("TaskMarker");
    if (marker === null || marker.to - marker.from !== 3) {
      return;
    }
    const markerText = ctx.state.sliceDoc(marker.from, marker.to);
    if (markerText[0] !== "[" || markerText[2] !== "]") {
      return;
    }
    const markerLine = ctx.state.doc.lineAt(marker.to);
    const listItem = node.parent?.name === "ListItem" ? node.parent : null;
    const listMark = listItem?.getChild("ListMark") ?? null;
    const sameLine =
      listMark !== null &&
      listMark.to <= marker.from &&
      ctx.state.doc.lineAt(listMark.from).number === markerLine.number;
    const replaceFrom = sameLine ? listMark.from : marker.from;
    const replaceTo = marker.to;
    if (ctx.touched(replaceFrom, replaceTo)) {
      return;
    }
    const checked = markerText[1] === "x" || markerText[1] === "X";
    const label = taskLabel(ctx.state.sliceDoc(marker.to, markerLine.to));
    ctx.replace(replaceFrom, replaceTo, new CheckboxWidget(checked, ctx.state.readOnly, label));
  },
};

const EDITOR_TASKS_THEME = EditorView.theme({
  ".cm-md-task": {
    width: "1em",
    height: "1em",
    margin: "0 0.125em 0 0",
    verticalAlign: "-0.125em",
    accentColor: "var(--markyard-accent, var(--cm-link, #2563eb))",
    cursor: "pointer",
  },
  ".cm-md-task:disabled": {
    cursor: "default",
    opacity: "0.6",
  },
  ".cm-md-task:focus-visible": {
    outline: "2px solid var(--markyard-accent, var(--cm-link, #2563eb))",
    outlineOffset: "2px",
  },
});

/** CodeMirror extension that renders GFM task markers as interactive checkboxes. */
export const editorTasks: Extension = [concealRules.of(taskCheckboxRule), EDITOR_TASKS_THEME];
