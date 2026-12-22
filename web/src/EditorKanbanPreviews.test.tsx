import { undo } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { yamlFrontmatter } from "@codemirror/lang-yaml";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { Editor } from "./components/Editor";
import { EditorFenceHost } from "./components/EditorFenceHost";
import { resolveFencePlugin } from "./components/fencePlugins";
import { matchCodeLanguage } from "./editorCodeLanguages";
import { fencePreviews, FenceWidgetRegistry } from "./fencePreviews";

const DOC = "intro\n\n```kanban\n## Todo\n- One\n- Two\n## Done\n```\n\nafter\n";

const MOUSE = { pointerId: 1, pointerType: "mouse", button: 0, isPrimary: true, composed: true };

let activeViews: EditorView[] = [];

afterEach(() => {
  for (const view of activeViews) {
    view.destroy();
  }
  activeViews = [];
  vi.restoreAllMocks();
});

function getShadowView(host: HTMLElement): { shadow: ShadowRoot; view: EditorView } {
  const shadow = host.shadowRoot;
  if (!shadow) throw new Error("Missing shadow root");
  const textbox = shadow.querySelector<HTMLElement>('[role="textbox"]');
  const view = textbox ? EditorView.findFromDOM(textbox) : null;
  if (!view) throw new Error("Missing EditorView");
  return { shadow, view };
}

function cardOf(board: HTMLElement, text: string): HTMLElement {
  const card = within(board)
    .getAllByRole("listitem")
    .find((item) => item.textContent === text);
  if (card === undefined) throw new Error(`no card ${text}`);
  return card;
}

function dragCard(card: Element, target: Element) {
  fireEvent.pointerDown(card, { ...MOUSE, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(target, { ...MOUSE, clientX: 40, clientY: 70 });
  fireEvent.pointerUp(target, { ...MOUSE, clientX: 40, clientY: 70 });
}

function stubPopover(): () => void {
  const proto = HTMLElement.prototype as Partial<Pick<HTMLElement, "showPopover" | "hidePopover">>;
  const original = { show: proto.showPopover, hide: proto.hidePopover };
  proto.showPopover = function showPopover() {};
  proto.hidePopover = function hidePopover() {};
  return () => {
    if (original.show === undefined) delete proto.showPopover;
    else proto.showPopover = original.show;
    if (original.hide === undefined) delete proto.hidePopover;
    else proto.hidePopover = original.hide;
  };
}

describe("Editor interactive kanban previews", () => {
  it("moves a card via its menu in a single undoable transaction and reaches onChange", async () => {
    const restorePopover = stubPopover();
    try {
      const onChange = vi.fn();
      const { getByTestId } = render(<Editor initialText={DOC} onChange={onChange} />);
      const { shadow, view } = getShadowView(getByTestId("editor-host"));
      act(() => {
        ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
        view.dispatch({ selection: EditorSelection.cursor(0) });
      });

      const board = await waitFor(() =>
        within(view.dom).getByRole("region", { name: "Kanban board" }),
      );
      expect(view.dom.querySelector(".cm-kanban-widget")).not.toBeNull();
      expect(view.dom.querySelector(".cm-kanban-widget-live")).toBeNull();

      // Verify kanban interactive styles reach the editor shadow root.
      const shadowCss = [
        ...shadow.adoptedStyleSheets,
        ...Array.from(shadow.querySelectorAll("style"), (style) => style.sheet),
      ]
        .flatMap((sheet) => Array.from(sheet?.cssRules ?? [], (rule) => rule.cssText))
        .join("\n");
      expect(shadowCss).toMatch(/\.cm-kanban-widget \.kanban-add \{/);
      expect(shadowCss).toMatch(/\.cm-kanban-widget \.kanban-card-dragging \{[^}]*--kanban-drag-x/);
      expect(shadowCss).toMatch(/\.cm-kanban-widget \.kanban-drop-before \{/);
      expect(shadowCss).toMatch(/\.cm-kanban-widget \.kanban-drop-end \{/);
      expect(shadowCss).toMatch(/\.kanban-error/);

      fireEvent.click(within(board).getByRole("button", { name: "Actions for One" }));
      const menu = await waitFor(() => within(view.dom).getByRole("menu", { hidden: true }));
      const doneItem = within(menu).getByRole("menuitem", { name: "Done", hidden: true });
      fireEvent.click(doneItem);

      const expectedMoved = "intro\n\n```kanban\n## Todo\n- Two\n## Done\n- One\n```\n\nafter\n";
      expect(view.state.doc.toString()).toBe(expectedMoved);
      expect(onChange).toHaveBeenLastCalledWith(expectedMoved);

      act(() => {
        expect(undo(view)).toBe(true);
      });
      expect(view.state.doc.toString()).toBe(DOC);
      expect(onChange).toHaveBeenLastCalledWith(DOC);
    } finally {
      restorePopover();
    }
  });

  it("drags a card inside the editor shadow root without unfolding, updates the doc, and one undo restores it", async () => {
    const onChange = vi.fn();
    const { getByTestId } = render(<Editor initialText={DOC} onChange={onChange} />);
    const { view } = getShadowView(getByTestId("editor-host"));
    act(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({ selection: EditorSelection.cursor(0) });
    });

    const board = await waitFor(() =>
      within(view.dom).getByRole("region", { name: "Kanban board" }),
    );
    const two = cardOf(board, "Two");
    const doneDrop = within(board).getByText("No cards");

    dragCard(two, doneDrop);

    const expectedMoved = "intro\n\n```kanban\n## Todo\n- One\n## Done\n- Two\n```\n\nafter\n";
    expect(view.state.doc.toString()).toBe(expectedMoved);
    expect(onChange).toHaveBeenLastCalledWith(expectedMoved);
    // Card interaction must not unfold the collapsed board.
    expect(view.dom.querySelector(".cm-kanban-widget-live")).toBeNull();

    act(() => {
      expect(undo(view)).toBe(true);
    });
    expect(view.state.doc.toString()).toBe(DOC);
    expect(onChange).toHaveBeenLastCalledWith(DOC);
  });

  it("does not remount the board on unrelated cursor moves or edits outside the fence", async () => {
    const { getByTestId } = render(<Editor initialText={DOC} onChange={vi.fn()} />);
    const { view } = getShadowView(getByTestId("editor-host"));
    act(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({ selection: EditorSelection.cursor(0) });
    });

    const boardBefore = await waitFor(() =>
      within(view.dom).getByRole("region", { name: "Kanban board" }),
    );

    act(() => {
      view.dispatch({ selection: EditorSelection.cursor(DOC.indexOf("after")) });
      view.dispatch({ changes: { from: 0, to: 0, insert: "prefix\n" } });
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    });

    const boardAfter = within(view.dom).getByRole("region", { name: "Kanban board" });
    expect(boardAfter).toBe(boardBefore);
  });

  it("rewrites the fence body from the live-preview board when the cursor is inside the fence", async () => {
    const restorePopover = stubPopover();
    try {
      const onChange = vi.fn();
      const { getByTestId } = render(<Editor initialText={DOC} onChange={onChange} />);
      const { view } = getShadowView(getByTestId("editor-host"));
      act(() => {
        ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
        view.dispatch({ selection: EditorSelection.cursor(DOC.indexOf("- One")) });
        ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      });

      const liveWidget = await waitFor(() => {
        const widget = view.dom.querySelector<HTMLElement>(".cm-kanban-widget-live");
        expect(widget).not.toBeNull();
        within(widget!).getByRole("region", { name: "Kanban board" });
        return widget!;
      });

      const board = within(liveWidget).getByRole("region", { name: "Kanban board" });
      fireEvent.click(within(board).getByRole("button", { name: "Actions for One" }));
      const menu = await waitFor(() => within(view.dom).getByRole("menu", { hidden: true }));
      fireEvent.click(within(menu).getByRole("menuitem", { name: "Done", hidden: true }));

      const expectedMoved = "intro\n\n```kanban\n## Todo\n- Two\n## Done\n- One\n```\n\nafter\n";
      expect(view.state.doc.toString()).toBe(expectedMoved);
      expect(onChange).toHaveBeenLastCalledWith(expectedMoved);

      act(() => {
        expect(undo(view)).toBe(true);
      });
      expect(view.state.doc.toString()).toBe(DOC);
    } finally {
      restorePopover();
    }
  });

  it("renders a read-only board with disabled actions and no drag when view.state.readOnly is true", async () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const registry = new FenceWidgetRegistry();
    const state = EditorState.create({
      doc: DOC,
      selection: EditorSelection.cursor(0),
      extensions: [
        EditorState.readOnly.of(true),
        yamlFrontmatter({
          content: markdown({ base: markdownLanguage, codeLanguages: matchCodeLanguage }),
        }),
        fencePreviews(registry),
      ],
    });
    const view = new EditorView({ state, parent });
    activeViews.push(view);
    ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    view.dispatch({});

    const slot = registry.getSnapshot()[0];
    expect(slot?.language).toBe("kanban");
    const plugin = resolveFencePlugin("kanban", "live-preview");
    expect(plugin).toBeDefined();

    const { container } = render(<EditorFenceHost slot={slot!} plugin={plugin!} view={view} />);
    const board = await waitFor(() =>
      within(container).getByRole("region", { name: "Kanban board" }),
    );
    expect(within(board).getByRole("button", { name: "Actions for One" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(within(board).getByRole("button", { name: "Add card to Todo" })).toBeDisabled();
    expect(board.querySelector(".kanban-card-movable")).toBeNull();
  });

  it("shows the stale notice when the fence changes during a drag and adds cards in one undoable step", async () => {
    const onChange = vi.fn();
    const { getByTestId } = render(<Editor initialText={DOC} onChange={onChange} />);
    const { view } = getShadowView(getByTestId("editor-host"));
    act(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({ selection: EditorSelection.cursor(0) });
    });

    const board = await waitFor(() =>
      within(view.dom).getByRole("region", { name: "Kanban board" }),
    );

    // Add a card via the inline input: one transaction, one undo restores.
    fireEvent.click(within(board).getByRole("button", { name: "Add card to Done" }));
    const input = within(board).getByRole("textbox", { name: "New card in Done" });
    fireEvent.change(input, { target: { value: "Three" } });
    fireEvent.keyDown(input, { key: "Enter" });

    const withAdded = "intro\n\n```kanban\n## Todo\n- One\n- Two\n## Done\n- Three\n```\n\nafter\n";
    expect(view.state.doc.toString()).toBe(withAdded);
    expect(onChange).toHaveBeenLastCalledWith(withAdded);

    act(() => {
      expect(undo(view)).toBe(true);
    });
    expect(view.state.doc.toString()).toBe(DOC);

    // Start dragging "Two", then mutate the fence concurrently before releasing.
    const two = cardOf(board, "Two");
    const doneDrop = within(board).getByText("No cards");
    fireEvent.pointerDown(two, { ...MOUSE, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(doneDrop, { ...MOUSE, clientX: 40, clientY: 70 });

    const onePos = view.state.doc.toString().indexOf("- One");
    act(() => {
      view.dispatch({ changes: { from: onePos, to: onePos + 5, insert: "- One edited" } });
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    });
    const concurrentDoc = view.state.doc.toString();

    fireEvent.pointerUp(doneDrop, { ...MOUSE, clientX: 40, clientY: 70 });

    expect(view.state.doc.toString()).toBe(concurrentDoc);
    expect(within(board).getByRole("status")).toHaveTextContent(
      "This board changed before your edit. Try again.",
    );
  });

  it("releases CSSOM min-height reservation once KanbanBlock renders after an edit", async () => {
    const { getByTestId } = render(<Editor initialText={DOC} onChange={vi.fn()} />);
    const { view } = getShadowView(getByTestId("editor-host"));
    act(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({ selection: EditorSelection.cursor(DOC.indexOf("- One")) });
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    });

    await waitFor(() => {
      expect(view.dom.querySelector(".cm-kanban-widget-live")).not.toBeNull();
      within(view.dom).getByRole("region", { name: "Kanban board" });
    });

    const body = view.dom.querySelector<HTMLElement>(".cm-kanban-widget-live .cm-fence-body");
    expect(body).not.toBeNull();
    vi.spyOn(body!, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      width: 400,
      height: 160,
      top: 0,
      left: 0,
      right: 400,
      bottom: 160,
      toJSON: () => ({}),
    });

    const onePos = view.state.doc.toString().indexOf("- One");
    act(() => {
      view.dispatch({ changes: { from: onePos, to: onePos + 5, insert: "- Uno" } });
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    });

    await waitFor(() => {
      expect(within(view.dom).getByText("Uno")).toBeInTheDocument();
      expect(body!.style.getPropertyValue("min-height")).toBe("");
      expect(body!.hasAttribute("style")).toBe(false);
    });
  });
});
