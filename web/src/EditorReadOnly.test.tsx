import { ensureSyntaxTree } from "@codemirror/language";
import { EditorSelection } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { Editor, type EditorHandle } from "./components/Editor";
import { resetViewPrefs } from "./viewPrefs";

afterEach(() => {
  resetViewPrefs();
  vi.restoreAllMocks();
});

/** Renders the editor with a stand-in for the note header row its formatting toolbar renders into. */
function EditorWithToolbarRow(props: Parameters<typeof Editor>[0]) {
  const [row, setRow] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <div ref={setRow} />
      <Editor {...props} toolbarContainer={row} />
    </>
  );
}

function mountEditor(
  initialText: string,
  editorRef?: Parameters<typeof Editor>[0]["editorRef"],
  initialReadOnly = false,
) {
  const onChange = vi.fn<(text: string) => void>();
  const result = render(
    <EditorWithToolbarRow
      initialText={initialText}
      readOnly={initialReadOnly}
      onChange={onChange}
      editorRef={editorRef}
    />,
  );
  const host = result.getByTestId("editor-host");
  const findView = () => {
    const textbox = host.shadowRoot?.querySelector<HTMLElement>('[role="textbox"]');
    const view = textbox ? EditorView.findFromDOM(textbox) : null;
    if (!view) {
      throw new Error("EditorView not found in the shadow root");
    }
    return view;
  };
  const setLocked = (locked: boolean) => {
    result.rerender(
      <EditorWithToolbarRow
        initialText={initialText}
        readOnly={locked}
        onChange={onChange}
        editorRef={editorRef}
      />,
    );
  };
  return { view: findView(), findView, onChange, setLocked, ...result };
}

function image(name = "shot.png", type = "image/png"): File {
  return new File([new Uint8Array(16)], name, { type });
}

function pasteImage(view: EditorView) {
  const files = [image()];
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      files,
      items: files.map((file) => ({ kind: "file", type: file.type, getAsFile: () => file })),
      types: ["Files"],
      getData: () => "",
    },
  });
  act(() => {
    view.contentDOM.dispatchEvent(event);
  });
}

function ctrlKey(view: EditorView, key: string): boolean {
  return runScopeHandlers(
    view,
    new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true }),
    "editor",
  );
}

describe("Editor read-only lock", () => {
  it("locking while editing keeps the same EditorView and makes it read-only", () => {
    const doc = "# Title\n**bold** text\n";
    const { view, findView, setLocked } = mountEditor(doc);
    expect(view.state.readOnly).toBe(false);
    expect(view.contentDOM.getAttribute("contenteditable")).toBe("true");
    expect(view.contentDOM.getAttribute("tabindex")).toBe("0");

    setLocked(true);
    expect(findView()).toBe(view);
    expect(view.state.readOnly).toBe(true);
    expect(view.contentDOM.getAttribute("contenteditable")).toBe("false");

    // Selection and copy keep working on a locked note: the clipboard gets the source.
    act(() => {
      view.dispatch({ selection: EditorSelection.single(0, doc.indexOf(" text")) });
      view.focus();
    });
    // The locked text stays focusable, so keyboard users can scroll and select in it.
    expect(view.contentDOM.getAttribute("tabindex")).toBe("0");
    expect(view.hasFocus).toBe(true);
    const setData = vi.fn();
    const event = new Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { clearData: vi.fn(), setData } });
    view.contentDOM.dispatchEvent(event);
    expect(setData).toHaveBeenCalledWith("text/plain", "# Title\n**bold**");

    setLocked(false);
    expect(findView()).toBe(view);
    expect(view.state.readOnly).toBe(false);
    expect(view.contentDOM.getAttribute("contenteditable")).toBe("true");
    expect(view.contentDOM.getAttribute("tabindex")).toBe("0");
    expect(view.state.doc.toString()).toBe(doc);
  });

  it("starts read-only when the lock is already on", () => {
    const { view } = mountEditor("text", undefined, true);
    expect(view.state.readOnly).toBe(true);
    expect(view.contentDOM.getAttribute("contenteditable")).toBe("false");
  });

  it("disables task checkboxes and kanban rewrites when locked live", async () => {
    const doc = "- [ ] task\n\n```kanban\n## Todo\n- One\n```\n\nafter\n";
    const { view, setLocked } = mountEditor(doc);
    act(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });
    });
    const board = await waitFor(() =>
      within(view.dom).getByRole("region", { name: "Kanban board" }),
    );
    expect(within(board).getByRole("button", { name: "Add card to Todo" })).toBeEnabled();
    const checkbox = view.contentDOM.querySelector<HTMLInputElement>("input.cm-md-task");
    expect(checkbox).not.toBeNull();
    expect(checkbox?.disabled).toBe(false);

    setLocked(true);
    const lockedBox = view.contentDOM.querySelector<HTMLInputElement>("input.cm-md-task");
    expect(lockedBox?.disabled).toBe(true);
    if (lockedBox) {
      fireEvent.click(lockedBox);
    }
    await waitFor(() =>
      expect(
        within(within(view.dom).getByRole("region", { name: "Kanban board" })).getByRole("button", {
          name: "Add card to Todo",
        }),
      ).toBeDisabled(),
    );
    expect(view.state.doc.toString()).toBe(doc);

    setLocked(false);
    await waitFor(() =>
      expect(
        within(within(view.dom).getByRole("region", { name: "Kanban board" })).getByRole("button", {
          name: "Add card to Todo",
        }),
      ).toBeEnabled(),
    );
    expect(view.contentDOM.querySelector<HTMLInputElement>("input.cm-md-task")?.disabled).toBe(
      false,
    );
  });

  it("shows a fence's Edit button only while the note is unlocked", () => {
    const { view, setLocked } = mountEditor("```kanban\n## Todo\n- One\n```\n\nafter\n");
    act(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });
    });
    const edit = () => within(view.dom).queryByRole("button", { name: "Edit kanban" });
    const widget = () => view.dom.querySelector(".cm-kanban-widget");
    const before = widget();
    expect(edit()).not.toBeNull();

    setLocked(true);
    expect(edit()).toBeNull();
    expect(widget()).toBe(before);

    setLocked(false);
    expect(edit()).not.toBeNull();
  });

  it("refuses formatting shortcuts, list keys, and image pastes while locked but applies external sync", () => {
    const editorRef = createRef<EditorHandle>();
    const { view, onChange, setLocked } = mountEditor("- item", editorRef);
    act(() => {
      view.dispatch({ selection: EditorSelection.single(2, 6) });
    });
    // Sanity: unlocked, Mod-b wraps the selection.
    act(() => {
      expect(ctrlKey(view, "b")).toBe(true);
    });
    expect(view.state.doc.toString()).toBe("- **item**");
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: "- item" },
        selection: EditorSelection.single(2, 6),
      });
    });
    onChange.mockClear();

    setLocked(true);
    act(() => {
      ctrlKey(view, "b");
      ctrlKey(view, "i");
      ctrlKey(view, "e");
      runScopeHandlers(
        view,
        new KeyboardEvent("keydown", { key: "K", ctrlKey: true, shiftKey: true }),
        "editor",
      );
      view.dispatch({ selection: EditorSelection.cursor(6) });
      runScopeHandlers(view, new KeyboardEvent("keydown", { key: "Enter" }), "editor");
      runScopeHandlers(view, new KeyboardEvent("keydown", { key: "Tab" }), "editor");
    });
    // No upload handler is registered: an upload attempt would fail on the unhandled request.
    pasteImage(view);
    expect(view.state.doc.toString()).toBe("- item");
    expect(screen.queryByRole("status")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();

    act(() => {
      editorRef.current?.syncText("- item\n- synced");
    });
    expect(view.state.doc.toString()).toBe("- item\n- synced");
    act(() => {
      editorRef.current?.replaceText("- replaced");
    });
    expect(view.state.doc.toString()).toBe("- replaced");
  });
});
