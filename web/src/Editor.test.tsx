import { foldedRanges, forceParsing, syntaxTree } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { Editor, type EditorHandle } from "./components/Editor";
import { renderNote } from "./test-note";
import { getViewPrefs, setViewPref } from "./viewPrefs";

function mountEditor(initialText: string, extra?: Partial<Parameters<typeof Editor>[0]>) {
  const onChange = vi.fn<(text: string) => void>();
  const { getByTestId, unmount } = render(
    <Editor initialText={initialText} onChange={onChange} {...extra} />,
  );
  const textbox =
    getByTestId("editor-host").shadowRoot?.querySelector<HTMLElement>('[role="textbox"]');
  const view = textbox ? EditorView.findFromDOM(textbox) : null;
  if (!view) {
    throw new Error("EditorView not found in the shadow root");
  }
  return { view, onChange, unmount };
}

function dimmedLines(view: EditorView): string[] {
  return Array.from(view.contentDOM.querySelectorAll(".cm-line.cm-dimmed")).map(
    (line) => line.textContent ?? "",
  );
}

/** Stands in for the note header row DocumentView supplies as `toolbarContainer`. */
function headerRow(): HTMLDivElement {
  const row = document.createElement("div");
  row.dataset.testid = "header-row";
  document.body.append(row);
  return row;
}

afterEach(() => {
  for (const row of document.querySelectorAll('[data-testid="header-row"]')) {
    row.remove();
  }
});

function paste(view: EditorView, text: string) {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { getData: () => text } });
  act(() => {
    view.contentDOM.dispatchEvent(event);
  });
}

describe("Editor", () => {
  it("parses YAML frontmatter as YAML (not Setext H2) and leaves it unfolded on open", () => {
    const text = "---\r\nstatus: ready\r\ntags: test\r\n---\r\n# Body\r\n";
    const { view, onChange } = mountEditor(text);

    let parsed = false;
    act(() => {
      parsed = forceParsing(view, view.state.doc.length, 5_000);
    });
    expect(parsed).toBe(true);

    const folds: { from: number; to: number }[] = [];
    foldedRanges(view.state).between(0, view.state.doc.length, (from, to) => {
      folds.push({ from, to });
    });
    expect(folds).toEqual([]);
    expect(onChange).not.toHaveBeenCalled();

    const nodeNames: string[] = [];
    syntaxTree(view.state).iterate({
      enter: (node) => {
        nodeNames.push(node.name);
      },
    });
    expect(nodeNames).toContain("Frontmatter");
    expect(nodeNames).toContain("Key");
    expect(nodeNames).not.toContain("SetextHeading2");
  });

  it("renders the formatting toolbar into toolbarContainer and aboveEditor before the editor host", () => {
    const row = headerRow();
    mountEditor("# Body", {
      toolbarContainer: row,
      aboveEditor: <div data-testid="properties-slot">Properties slot</div>,
    });
    const toolbar = screen.getByRole("toolbar", { name: "Markdown formatting" });
    const slot = screen.getByTestId("properties-slot");
    const host = screen.getByTestId("editor-host");

    expect(row).toContainElement(toolbar);
    expect(host.parentElement).not.toContainElement(toolbar);
    expect(slot.compareDocumentPosition(host) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows the empty-note hint as a placeholder that disappears once the note has text", () => {
    const { view } = mountEditor("");
    const hint = view.contentDOM.querySelector(".cm-placeholder");
    expect(hint?.textContent).toBe("Click anywhere to start writing…");
    act(() => {
      view.dispatch({ changes: { from: 0, insert: "a" } });
    });
    expect(view.contentDOM.querySelector(".cm-placeholder")).toBeNull();
  });

  it("renders no formatting toolbar without a toolbarContainer", () => {
    mountEditor("# Body");
    expect(screen.queryByRole("toolbar", { name: "Markdown formatting" })).toBeNull();
  });

  it("keeps editor focus on formatting taps by cancelling pointerdown and mousedown", () => {
    const row = headerRow();
    const { view, onChange } = mountEditor("word", { toolbarContainer: row });
    act(() => {
      view.dispatch({ selection: { anchor: 0, head: 4 } });
    });
    const bold = within(row).getByRole("button", { name: "Bold" });
    expect(fireEvent.pointerDown(bold)).toBe(false);
    expect(fireEvent.mouseDown(bold)).toBe(false);
    const focus = within(row).getByRole("button", { name: "Focus mode" });
    expect(fireEvent.pointerDown(focus)).toBe(false);
    expect(fireEvent.mouseDown(focus)).toBe(false);

    fireEvent.click(bold);
    expect(onChange).toHaveBeenLastCalledWith("**word**");
  });

  it("syncs buffer text without emitting onChange via editorRef.syncText", () => {
    const ref = createRef<EditorHandle>();
    const { view, onChange } = mountEditor("Body", { editorRef: ref });
    act(() => {
      ref.current?.syncText("---\nstatus: ready\n---\n\nBody", 12);
    });
    expect(view.state.doc.toString()).toBe("---\nstatus: ready\n---\n\nBody");
    expect(view.state.selection.main.head).toBe(12);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("wraps the selection as a link when a URL is pasted and keeps CRLF in the saved text", () => {
    const { view, onChange } = mountEditor("see docs\r\n");
    act(() => {
      view.dispatch({ selection: { anchor: 4, head: 8 } });
    });
    paste(view, "https://example.com");
    expect(onChange).toHaveBeenLastCalledWith("see [docs](https://example.com)\r\n");
  });

  it("shows a kanban fence as source with no board widget", () => {
    const { view } = mountEditor("# Board\n\n```kanban\n## Todo\n- Card\n```\n");
    expect(view.contentDOM).toHaveClass("cm-content");
    expect(view.contentDOM.textContent).toContain("## Todo");
    const shadow = screen.getByTestId("editor-host").shadowRoot;
    expect(shadow?.querySelector('[aria-label="Kanban board"]')).toBeNull();
    expect(screen.queryByRole("region", { name: "Kanban board" })).toBeNull();
  });

  it("pastes spreadsheet rows as a GFM table", () => {
    const { view, onChange } = mountEditor("");
    paste(view, "a\tb\n1\t2");
    expect(view.state.doc.toString()).toBe("| a | b |\n| --- | --- |\n| 1 | 2 |");
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("conceals markup in the mounted Editor", () => {
    const doc = "# Heading\n\nSome **bold** text\n\n> Quoted\n\n---\n\nTail";
    const { view } = mountEditor(doc);
    act(() => {
      forceParsing(view, view.state.doc.length, 5_000);
      view.dispatch({ selection: { anchor: doc.indexOf("Tail") } });
    });

    const lines = Array.from(view.contentDOM.querySelectorAll(".cm-line"));
    expect(lines[0]).toHaveClass("cm-md-heading", "cm-md-h1");
    expect(lines[0]).toHaveAttribute("role", "heading");
    expect(lines[0]).toHaveAttribute("aria-level", "1");
    expect(lines[0].textContent).toBe("Heading");
    expect(lines[2].textContent).toBe("Some bold text");
    expect(lines[4]).toHaveClass("cm-md-blockquote");
    expect(lines[4].textContent).toBe("Quoted");
    expect(view.contentDOM.querySelector("hr.cm-md-hr")).not.toBeNull();

    // Moving the cursor into the heading reveals its `# ` syntax.
    act(() => {
      view.dispatch({ selection: { anchor: doc.indexOf("Heading") } });
    });
    expect(view.contentDOM.querySelectorAll(".cm-line")[0].textContent).toBe("# Heading");
  });

  it("renders task checkboxes in the mounted Editor and emits onChange on click", () => {
    const doc = "Intro\r\n- [ ] Ship task\r\n- [x] Done task\r\n";
    const { view, onChange } = mountEditor(doc);
    act(() => {
      forceParsing(view, view.state.doc.length, 5_000);
      view.dispatch({ selection: { anchor: 0 } });
    });

    const boxes = Array.from(
      view.contentDOM.querySelectorAll<HTMLInputElement>("input.cm-md-task"),
    );
    expect(boxes).toHaveLength(2);
    expect(boxes[0].checked).toBe(false);
    expect(boxes[1].checked).toBe(true);

    fireEvent.click(boxes[0]);
    expect(onChange).toHaveBeenLastCalledWith("Intro\r\n- [x] Ship task\r\n- [x] Done task\r\n");
  });

  it("renders callouts live in the mounted Editor and reveals source on cursor", () => {
    const doc = "> [!warning] Careful\n> Details here\n\nTail";
    const { view } = mountEditor(doc);
    act(() => {
      forceParsing(view, view.state.doc.length, 5_000);
      view.dispatch({ selection: { anchor: doc.indexOf("Tail") } });
    });

    const lines = Array.from(view.contentDOM.querySelectorAll(".cm-line"));
    expect(lines[0]).toHaveClass("cm-md-callout", "cm-md-callout-warning");
    expect(lines[0]).toHaveAttribute("role", "note");
    expect(lines[0]).toHaveAttribute("aria-label", "Careful");
    expect(lines[0].querySelector(".cm-md-callout-title")?.textContent).toBe("Careful");
    expect(lines[1]).toHaveClass("cm-md-callout", "cm-md-callout-warning");
    expect(lines[1]).toHaveAttribute("role", "note");
    expect(lines[1]).toHaveAttribute("aria-label", "Careful");
    expect(lines[1].textContent).toBe("Details here");

    act(() => {
      view.dispatch({ selection: { anchor: doc.indexOf("Details") } });
    });
    expect(view.contentDOM.querySelector(".cm-md-callout-title")).toBeNull();
    expect(view.contentDOM.querySelectorAll(".cm-line")[0].textContent).toBe(
      "> [!warning] Careful",
    );
  });
});

describe("Editor focus and typewriter modes", () => {
  it("dims every line outside the paragraph holding the cursor while Focus Mode is on", () => {
    setViewPref("focusMode", true);
    const { view } = mountEditor("one\n\ntwo a\ntwo b\n\nthree");
    act(() => {
      view.dispatch({ selection: { anchor: view.state.doc.line(3).from + 1 } });
    });
    expect(dimmedLines(view)).toEqual(["one", "", "", "three"]);

    act(() => {
      view.dispatch({ selection: { anchor: view.state.doc.length } });
    });
    expect(dimmedLines(view)).toEqual(["one", "", "two a", "two b", ""]);
  });

  it("toggles Focus Mode from the toolbar and persists it", () => {
    const { view } = mountEditor("a\n\nb", { toolbarContainer: headerRow() });
    const button = screen.getByRole("button", { name: "Focus mode" });
    expect(button).toHaveAttribute("aria-pressed", "false");
    expect(button).toHaveAttribute("data-slot", "toggle");
    expect(dimmedLines(view)).toEqual([]);

    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-pressed", "true");
    expect(button).toHaveAttribute("data-pressed");
    expect(getViewPrefs().focusMode).toBe(true);
    expect(dimmedLines(view).length).toBeGreaterThan(0);

    fireEvent.click(button);
    expect(dimmedLines(view)).toEqual([]);
    expect(getViewPrefs().focusMode).toBe(false);
  });

  it("scrolls the cursor line to the center on every edit while Typewriter Mode is on", () => {
    const { view } = mountEditor("a\nb", { toolbarContainer: headerRow() });
    const typing = () => view.state.update({ changes: { from: 0, insert: "x" } });
    expect(typing().effects).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Typewriter mode" }));
    expect(getViewPrefs().typewriterMode).toBe(true);
    expect(typing().effects).toHaveLength(1);
    expect(view.dom).toHaveClass("cm-typewriter");
    // Pointer selections never jump the page under the mouse.
    expect(
      view.state.update({ selection: { anchor: 1 }, userEvent: "select.pointer" }).effects,
    ).toHaveLength(0);
  });
});

describe("formatting toolbar actions from the former keyboard accessory bar", () => {
  it("indents, links, undoes and redoes from the one toolbar without taking editor focus", () => {
    const row = headerRow();
    const { view, onChange } = mountEditor("item", { toolbarContainer: row });
    act(() => view.dispatch({ selection: { anchor: 4 } }));
    const toolbar = within(row).getByRole("toolbar", { name: "Markdown formatting" });
    const tap = (name: string) => {
      const button = within(toolbar).getByRole("button", { name });
      expect(fireEvent.pointerDown(button)).toBe(false);
      expect(fireEvent.mouseDown(button)).toBe(false);
      fireEvent.click(button);
    };

    tap("Task list");
    expect(view.state.doc.toString()).toBe("- [ ] item");
    tap("Task list");
    expect(view.state.doc.toString()).toBe("- [x] item");
    tap("Indent");
    expect(view.state.doc.toString()).toBe("  - [x] item");
    tap("Undo");
    expect(view.state.doc.toString()).not.toBe("  - [x] item");
    tap("Redo");
    expect(view.state.doc.toString()).toBe("  - [x] item");
    tap("Outdent");
    expect(view.state.doc.toString()).toBe("- [x] item");
    act(() => view.dispatch({ selection: { anchor: view.state.doc.length } }));
    tap("Wikilink");
    expect(view.state.doc.toString()).toBe("- [x] item[[]]");
    expect(onChange).toHaveBeenCalled();
  });

  it("is the only toolbar: no bottom accessory bar renders, even with the keyboard open", () => {
    mountEditor("item", { toolbarContainer: headerRow() });
    expect(screen.getAllByRole("toolbar")).toHaveLength(1);
    expect(screen.queryByRole("toolbar", { name: "Formatting accessory bar" })).toBeNull();
  });

  it("is a ui-sdk Toolbar: one tab stop, and the arrow keys move between its buttons", () => {
    const row = headerRow();
    mountEditor("item", { toolbarContainer: row });
    const toolbar = within(row).getByRole("toolbar", { name: "Markdown formatting" });
    expect(toolbar).toHaveAttribute("data-slot", "toolbar");
    const buttons = within(toolbar).getAllByRole("button");
    // Roving focus: only one control is in the tab order.
    expect(buttons.filter((button) => button.tabIndex === 0)).toHaveLength(1);

    act(() => buttons[0].focus());
    fireEvent.keyDown(buttons[0], { key: "ArrowRight" });
    expect(buttons[1]).toHaveFocus();
    fireEvent.keyDown(buttons[1], { key: "ArrowLeft" });
    expect(buttons[0]).toHaveFocus();
  });
  it("includes the visible H1/H2/H3 text in heading toolbar button accessible names", () => {
    const row = headerRow();
    mountEditor("item", { toolbarContainer: row });
    const toolbar = within(row).getByRole("toolbar", { name: "Markdown formatting" });
    expect(within(toolbar).getByRole("button", { name: "H1 Heading 1" })).toHaveTextContent("H1");
    expect(within(toolbar).getByRole("button", { name: "H2 Heading 2" })).toHaveTextContent("H2");
    expect(within(toolbar).getByRole("button", { name: "H3 Heading 3" })).toHaveTextContent("H3");
  });
});

describe("task checkboxes in the note", () => {
  const text = [
    "---",
    "todo: |",
    "  - [ ] not a task in frontmatter",
    "---",
    "",
    "- [ ] first",
    "  - [x] nested done",
    "1. [ ] ordered",
    "",
    "```md",
    "- [ ] not a task in code",
    "```",
    "",
  ].join("\r\n");

  /** Parks the cursor at the end of the note, off every task marker, so each shows its checkbox. */
  function cursorToEnd(view: EditorView) {
    act(() => view.dispatch({ selection: { anchor: view.state.doc.length } }));
  }

  it("toggles the exact source checkbox and leaves every other byte untouched", async () => {
    const onRewriteNote = vi.fn();
    const { note, view } = await renderNote(text, { onRewriteNote });
    cursorToEnd(view);
    const boxes = note.getAllByRole("checkbox");
    expect(boxes.map((box) => box.getAttribute("aria-label"))).toEqual([
      "first",
      "nested done",
      "ordered",
    ]);

    fireEvent.click(note.getByRole("checkbox", { name: "nested done" }));
    expect(onRewriteNote).toHaveBeenLastCalledWith(
      text.replace("  - [x] nested done", "  - [ ] nested done"),
    );

    fireEvent.click(note.getByRole("checkbox", { name: "ordered" }));
    expect(onRewriteNote).toHaveBeenLastCalledWith(
      text
        .replace("  - [x] nested done", "  - [ ] nested done")
        .replace("1. [ ] ordered", "1. [x] ordered"),
    );
  });

  it("keeps a leading BOM when toggling", async () => {
    const onRewriteNote = vi.fn();
    const { note, view } = await renderNote("\uFEFF- [ ] a\n- [ ] b", { onRewriteNote });
    cursorToEnd(view);
    // The editor keeps the BOM in its text, so only the second line parses as a task.
    fireEvent.click(note.getByRole("checkbox", { name: "b" }));
    expect(onRewriteNote).toHaveBeenLastCalledWith("\uFEFF- [ ] a\n- [x] b");
  });

  it("keeps checkboxes disabled while the note is read-only", async () => {
    const { note, view } = await renderNote("- [ ] task");
    cursorToEnd(view);
    expect(note.getByRole("checkbox", { name: "task" })).toBeDisabled();
  });
});
