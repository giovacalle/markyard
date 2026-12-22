import { ensureSyntaxTree } from "@codemirror/language";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act, render, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { Editor } from "./components/Editor";

const lazyModules = vi.hoisted(() => ({ mermaid: 0 }));
const renderMermaidInto = vi.hoisted(() =>
  vi.fn(async (host: HTMLElement, source: string) => {
    host.setAttribute("data-rendered", source);
  }),
);

vi.mock("./mermaidRender", () => {
  lazyModules.mermaid += 1;
  return { renderMermaidInto };
});

afterEach(() => {
  renderMermaidInto.mockClear();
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

describe("Editor inline Mermaid previews", () => {
  it("does not load Mermaid for notes without a mermaid fence", async () => {
    const { getByTestId } = render(
      <Editor initialText={"# Plain\n\n```js\nconst x = 1;\n```\n"} onChange={vi.fn()} />,
    );
    const { view } = getShadowView(getByTestId("editor-host"));
    act(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({});
    });
    expect(lazyModules.mermaid).toBe(0);
    expect(renderMermaidInto).not.toHaveBeenCalled();
  });

  it("renders a collapsed diagram outside the fence and does not re-render on cursor moves or unrelated edits", async () => {
    const doc = "intro\n\n```mermaid\ngraph TD\n  A-->B\n```\n\nafter\n";
    const { getByTestId } = render(<Editor initialText={doc} onChange={vi.fn()} />);
    const { view } = getShadowView(getByTestId("editor-host"));
    act(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({ selection: EditorSelection.cursor(0) });
    });

    const diagram = await waitFor(() => {
      const img = within(view.dom).getByRole("img", { name: "Mermaid diagram" });
      expect(img).toHaveAttribute("data-rendered", "graph TD\n  A-->B");
      return img;
    });

    expect(view.dom.querySelector(".cm-mermaid-widget")).not.toBeNull();
    expect(view.dom.querySelector(".cm-mermaid-widget-live")).toBeNull();
    expect(renderMermaidInto).toHaveBeenCalledTimes(1);

    act(() => {
      view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("after")) });
      view.dispatch({ changes: { from: 0, to: 0, insert: "prefix\n" } });
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    });

    expect(renderMermaidInto).toHaveBeenCalledTimes(1);
    expect(within(view.dom).getByRole("img", { name: "Mermaid diagram" })).toBe(diagram);
  });

  it("shows editable source and a live diagram when the cursor enters the fence", async () => {
    const doc = "intro\n\n```mermaid\ngraph TD\n  A-->B\n```\n\nafter\n";
    const { getByTestId } = render(<Editor initialText={doc} onChange={vi.fn()} />);
    const { view } = getShadowView(getByTestId("editor-host"));
    act(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({ selection: EditorSelection.cursor(0) });
    });

    await waitFor(() => {
      const img = within(view.dom).getByRole("img", { name: "Mermaid diagram" });
      expect(img).toHaveAttribute("data-rendered", "graph TD\n  A-->B");
    });

    act(() => {
      view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("A-->B")) });
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    });

    const liveWidget = await waitFor(() => {
      const widget = view.dom.querySelector<HTMLElement>(".cm-mermaid-widget-live");
      expect(widget).not.toBeNull();
      const img = within(widget!).getByRole("img", { name: "Mermaid diagram" });
      expect(img).toHaveAttribute("data-rendered", "graph TD\n  A-->B");
      return widget!;
    });

    expect(liveWidget).toBeInTheDocument();
    const lines = Array.from(view.dom.querySelectorAll(".cm-line"), (el) => el.textContent);
    expect(lines).toContain("  A-->B");
  });

  it("resolves the fence language case-insensitively", async () => {
    const doc = "intro\n\n```MERMAID\ngraph TD\n```\n\nafter\n";
    const { getByTestId } = render(<Editor initialText={doc} onChange={vi.fn()} />);
    const { view } = getShadowView(getByTestId("editor-host"));
    act(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({ selection: EditorSelection.cursor(0) });
    });
    const diagram = await waitFor(() =>
      within(view.dom).getByRole("img", { name: "Mermaid diagram" }),
    );
    await waitFor(() => expect(diagram).toHaveAttribute("data-rendered", "graph TD"));
  });

  it("shows the error alert when Mermaid fails to render", async () => {
    renderMermaidInto.mockRejectedValueOnce(new Error("Parse error on line 1"));
    const doc = "intro\n\n```mermaid\nnot a diagram\n```\n\nafter\n";
    const { getByTestId } = render(<Editor initialText={doc} onChange={vi.fn()} />);
    const { view } = getShadowView(getByTestId("editor-host"));
    act(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({ selection: EditorSelection.cursor(0) });
    });

    const alert = await waitFor(() => within(view.dom).getByRole("alert"));
    expect(alert).toHaveTextContent("Unable to render this diagram.");
    expect(alert).toHaveTextContent("not a diagram");
  });

  it("releases CSSOM min-height reservation once Mermaid settles after an edit", async () => {
    const doc = "intro\n\n```mermaid\ngraph TD\n  A-->B\n```\n\nafter\n";
    const { getByTestId } = render(<Editor initialText={doc} onChange={vi.fn()} />);
    const { view } = getShadowView(getByTestId("editor-host"));
    act(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("A-->B")) });
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    });

    await waitFor(() => {
      const img = within(view.dom).getByRole("img", { name: "Mermaid diagram" });
      expect(img).toHaveAttribute("data-rendered", "graph TD\n  A-->B");
    });

    const body = view.dom.querySelector<HTMLElement>(".cm-mermaid-widget-live .cm-fence-body");
    expect(body).not.toBeNull();
    vi.spyOn(body!, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      width: 400,
      height: 140,
      top: 0,
      left: 0,
      right: 400,
      bottom: 140,
      toJSON: () => ({}),
    });

    let resolveNext!: () => void;
    renderMermaidInto.mockImplementationOnce(
      (host: HTMLElement, source: string) =>
        new Promise<void>((resolve) => {
          resolveNext = () => {
            host.setAttribute("data-rendered", source);
            resolve();
          };
        }),
    );

    const targetPos = view.state.doc.toString().indexOf("A-->B");
    act(() => {
      view.dispatch({ changes: { from: targetPos, to: targetPos + 5, insert: "A-->C" } });
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    });

    expect(body!.style.getPropertyValue("min-height")).toBe("140px");

    await waitFor(() => expect(renderMermaidInto).toHaveBeenCalledTimes(2));
    expect(body!.style.getPropertyValue("min-height")).toBe("140px");

    await act(async () => {
      resolveNext();
    });

    await waitFor(() => {
      expect(body!.style.getPropertyValue("min-height")).toBe("");
      expect(body!.hasAttribute("style")).toBe(false);
    });

    // Also release reserved height when a subsequent render rejects.
    let rejectNext!: (error: Error) => void;
    renderMermaidInto.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectNext = reject;
        }),
    );

    const nextPos = view.state.doc.toString().indexOf("A-->C");
    act(() => {
      view.dispatch({ changes: { from: nextPos, to: nextPos + 5, insert: "bad syntax" } });
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    });

    expect(body!.style.getPropertyValue("min-height")).toBe("140px");
    await waitFor(() => expect(renderMermaidInto).toHaveBeenCalledTimes(3));

    await act(async () => {
      rejectNext(new Error("Parse error"));
    });

    await waitFor(() => {
      expect(within(view.dom).getByRole("alert")).toHaveTextContent(
        "Unable to render this diagram.",
      );
      expect(body!.style.getPropertyValue("min-height")).toBe("");
      expect(body!.hasAttribute("style")).toBe(false);
    });
  });
});
