import "@testing-library/jest-dom/vitest";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { yamlFrontmatter } from "@codemirror/lang-yaml";
import { ensureSyntaxTree, forceParsing } from "@codemirror/language";
import { Compartment, EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { Editor } from "./components/Editor";
import { matchCodeLanguage } from "./editorCodeLanguages";
import {
  editorTables,
  tableCursorLineDown,
  tableCursorLineUp,
  tableDeleteBackward,
  tableDeleteForward,
} from "./editorTables";
import { type PkmApi, PkmContext } from "./pkm";
import { resetSettings } from "./settings";

afterEach(() => {
  resetSettings();
  vi.restoreAllMocks();
});

function makePkm(overrides: Partial<PkmApi> = {}): PkmApi {
  return {
    notes: [
      {
        id: "n-current",
        name: "Current.md",
        folderId: "f-notes",
        path: ["Notes"],
        modifiedTime: "",
      },
      { id: "n-guide", name: "Guide.md", folderId: "f-notes", path: ["Notes"], modifiedTime: "" },
    ],
    currentFileId: "n-current",
    vaultPinned: false,
    openNote: vi.fn(),
    createNote: vi.fn(),
    loadTemplates: vi.fn().mockResolvedValue([]),
    ...overrides,
  };
}

function mountEditor(initialText: string, pkm: PkmApi = makePkm()) {
  const client = new QueryClient();
  const result = render(
    <QueryClientProvider client={client}>
      <PkmContext.Provider value={pkm}>
        <Editor initialText={initialText} onChange={vi.fn()} />
      </PkmContext.Provider>
    </QueryClientProvider>,
  );
  const shadow = result.getByTestId("editor-host").shadowRoot!;
  const textbox = shadow.querySelector<HTMLElement>('[role="textbox"]')!;
  const view = EditorView.findFromDOM(textbox)!;
  act(() => {
    forceParsing(view, view.state.doc.length, 5_000);
    view.dispatch({});
  });
  return { view, shadow, pkm, ...result };
}

function mountStandalone(doc: string, anchor = 0) {
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      selection: EditorSelection.cursor(anchor),
      extensions: [
        yamlFrontmatter({
          content: markdown({ base: markdownLanguage, codeLanguages: matchCodeLanguage }),
        }),
        editorTables(),
      ],
    }),
  });
  ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
  view.dispatch({});
  return {
    view,
    destroy: () => {
      view.destroy();
      parent.remove();
    },
  };
}

describe("editorTables", () => {
  it("renders a GFM table as a grid when the cursor is outside", () => {
    const doc = [
      "Intro",
      "",
      "| Name | Role |",
      "| --- | --- |",
      "| Ada | Engineer |",
      "| Grace | Rear Admiral |",
      "",
      "Tail",
    ].join("\n");

    const { view } = mountEditor(doc);

    const table = view.contentDOM.querySelector("table.cm-md-table");
    expect(table).not.toBeNull();
    const headers = Array.from(table!.querySelectorAll("thead th")).map((th) => th.textContent);
    expect(headers).toEqual(["Name", "Role"]);
    const rows = Array.from(table!.querySelectorAll("tbody tr")).map((tr) =>
      Array.from(tr.querySelectorAll("td")).map((td) => td.textContent),
    );
    expect(rows).toEqual([
      ["Ada", "Engineer"],
      ["Grace", "Rear Admiral"],
    ]);
    // Raw pipe source is replaced while the cursor sits on "Intro".
    expect(view.contentDOM.textContent).not.toContain("| --- | --- |");
  });

  it("applies alignment classes from :-, :-:, and -:", () => {
    const doc = [
      "Intro",
      "",
      "| Left | Center | Right | Plain |",
      "| :- | :-: | -: | --- |",
      "| a | b | c | d |",
    ].join("\n");

    const { view } = mountEditor(doc);

    const headers = Array.from(view.contentDOM.querySelectorAll("table.cm-md-table thead th"));
    expect(headers).toHaveLength(4);
    expect(headers[0]).toHaveClass("cm-md-table-align-left");
    expect(headers[1]).toHaveClass("cm-md-table-align-center");
    expect(headers[2]).toHaveClass("cm-md-table-align-right");
    expect(headers[3].className).toBe("");

    const cells = Array.from(view.contentDOM.querySelectorAll("table.cm-md-table tbody td"));
    expect(cells[0]).toHaveClass("cm-md-table-align-left");
    expect(cells[1]).toHaveClass("cm-md-table-align-center");
    expect(cells[2]).toHaveClass("cm-md-table-align-right");
    expect(cells[3].className).toBe("");
  });

  it("renders inline Markdown, escaped pipes, and empty cells accurately", () => {
    const doc = [
      "Intro",
      "",
      "| Feature | Snippet | Notes |",
      "| --- | --- | --- |",
      "| **bold** | `code` | a \\| b |",
      "| | middle | ~~old~~ |",
    ].join("\n");

    const { view } = mountEditor(doc);

    const rows = Array.from(view.contentDOM.querySelectorAll("table.cm-md-table tbody tr"));
    expect(rows).toHaveLength(2);

    const row0 = Array.from(rows[0].querySelectorAll("td"));
    expect(row0[0].querySelector("strong")?.textContent).toBe("bold");
    expect(row0[1].querySelector("code")?.textContent).toBe("code");
    expect(row0[2].textContent).toBe("a | b");

    const row1 = Array.from(rows[1].querySelectorAll("td"));
    expect(row1[0].textContent).toBe("");
    expect(row1[1].textContent).toBe("middle");
    expect(row1[2].querySelector("del")?.textContent).toBe("old");
  });

  it("places the cursor inside the matching cell source on click and refolds when leaving", () => {
    const doc = [
      "Intro",
      "",
      "| Name | Notes |",
      "| --- | --- |",
      "| Ada | **bold** text |",
      "| Grace | `code` |",
      "",
      "Tail",
    ].join("\n");

    const { view } = mountEditor(doc);

    const secondRowCells = Array.from(
      view.contentDOM.querySelectorAll("table.cm-md-table tbody tr")[1].querySelectorAll("td"),
    );
    fireEvent.click(secondRowCells[1]);

    expect(view.contentDOM.querySelector("table.cm-md-table")).toBeNull();
    expect(view.state.selection.main.head).toBe(doc.indexOf("`code`"));
    expect(view.contentDOM.textContent).toContain("| --- | --- |");

    // Moving the cursor back out refolds the table into a grid widget.
    act(() => {
      view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Tail")) });
    });
    expect(view.contentDOM.querySelector("table.cm-md-table")).not.toBeNull();

    // Clicking a header cell jumps into the header source.
    const headers = Array.from(view.contentDOM.querySelectorAll("table.cm-md-table thead th"));
    fireEvent.click(headers[1]);
    expect(view.state.selection.main.head).toBe(doc.indexOf("Notes"));
    expect(view.contentDOM.querySelector("table.cm-md-table")).toBeNull();

    // Editing above the table keeps click-to-edit offsets aligned to the shifted cell source.
    act(() => {
      view.dispatch({
        changes: { from: 0, to: 0, insert: "Prefix line\n" },
        selection: EditorSelection.cursor(0),
      });
    });
    const shiftedCells = Array.from(
      view.contentDOM.querySelectorAll("table.cm-md-table tbody tr")[0].querySelectorAll("td"),
    );
    fireEvent.click(shiftedCells[1]);
    expect(view.state.selection.main.head).toBe(view.state.doc.toString().indexOf("**bold**"));
  });

  it("opens links and wikilinks inside cells without unfolding the table", () => {
    const pkm = makePkm();
    const doc = [
      "Intro",
      "",
      "| Doc | Link |",
      "| --- | --- |",
      "| [[Guide]] | [Docs](https://example.com) |",
    ].join("\n");

    const { view } = mountEditor(doc, pkm);

    const wiki = within(view.dom).getByRole("link", { name: "Guide" });
    fireEvent.click(wiki);
    expect(pkm.openNote).toHaveBeenCalledWith("n-guide", { heading: undefined });
    expect(view.contentDOM.querySelector("table.cm-md-table")).not.toBeNull();

    const external = within(view.dom).getByRole("link", { name: "Docs" });
    expect(external).toHaveAttribute("href", "https://example.com");
    expect(external).toHaveAttribute("target", "_blank");
  });

  it("reserves height via CSSOM min-height without setAttribute('style', ...)", () => {
    const setAttrSpy = vi.spyOn(Element.prototype, "setAttribute");
    const doc = ["Intro", "", "| A | B |", "| --- | --- |", "| 1 | 2 |", "", "Tail"].join("\n");

    const { view } = mountEditor(doc);

    const wrap = view.contentDOM.querySelector<HTMLElement>(".cm-md-table-wrap");
    expect(wrap).not.toBeNull();
    expect(wrap!.style.getPropertyValue("min-height")).toMatch(/^\d+px$/);
    const styleSetCalls = setAttrSpy.mock.calls.filter(
      ([name]) => typeof name === "string" && name.toLowerCase() === "style",
    );
    expect(styleSetCalls).toEqual([]);

    // Stub a real measured height, unfold, then refold and confirm the measured height is reused.
    vi.spyOn(wrap!, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      width: 400,
      height: 148,
      top: 0,
      right: 400,
      bottom: 148,
      left: 0,
      toJSON: () => ({}),
    });
    act(() => {
      view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("| A |")) });
    });
    expect(view.contentDOM.querySelector(".cm-md-table-wrap")).toBeNull();

    act(() => {
      view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Tail")) });
    });
    const refolded = view.contentDOM.querySelector<HTMLElement>(".cm-md-table-wrap");
    expect(refolded).not.toBeNull();
    expect(refolded!.style.getPropertyValue("min-height")).toBe("148px");
  });

  it("renders header-only and pipe-less outer tables", () => {
    const doc = ["Intro", "", "A | B", "--- | ---:", "1 | 2", "", "| Solo |", "| --- |"].join("\n");

    const { view } = mountEditor(doc);

    const tables = Array.from(view.contentDOM.querySelectorAll("table.cm-md-table"));
    expect(tables).toHaveLength(2);

    const firstCells = Array.from(tables[0].querySelectorAll("tbody td"));
    expect(firstCells.map((td) => td.textContent)).toEqual(["1", "2"]);
    expect(firstCells[1]).toHaveClass("cm-md-table-align-right");

    const soloHeaders = Array.from(tables[1].querySelectorAll("thead th"));
    expect(soloHeaders.map((th) => th.textContent)).toEqual(["Solo"]);
    expect(tables[1].querySelector("tbody")).toBeNull();
  });

  it("enters a folded table from the keyboard (ArrowDown, ArrowUp, Backspace, Delete)", () => {
    const doc = ["Before", "| A | B |", "| --- | --- |", "| 1 | 2 |", "", "After"].join("\n");
    const tableFrom = doc.indexOf("| A | B |");
    const tableTo = doc.indexOf("| 1 | 2 |") + "| 1 | 2 |".length;
    const blankAfterTable = tableTo + 1;
    const afterStart = doc.indexOf("After");
    const beforeEnd = "Before".length;

    const { view, destroy } = mountStandalone(doc, 0);
    try {
      expect(view.contentDOM.querySelector("table.cm-md-table")).not.toBeNull();

      // ArrowDown from "Before" lands on the opening edge of the table instead of skipping it.
      vi.spyOn(view, "moveVertically").mockReturnValueOnce(EditorSelection.cursor(afterStart));
      expect(tableCursorLineDown(view)).toBe(true);
      expect(view.state.selection.main.head).toBe(tableFrom);
      expect(view.contentDOM.querySelector("table.cm-md-table")).toBeNull();

      // Move to "After" so it refolds, then ArrowUp lands on the closing edge.
      view.dispatch({ selection: EditorSelection.cursor(afterStart) });
      expect(view.contentDOM.querySelector("table.cm-md-table")).not.toBeNull();
      vi.spyOn(view, "moveVertically").mockReturnValueOnce(EditorSelection.cursor(0));
      expect(tableCursorLineUp(view)).toBe(true);
      expect(view.state.selection.main.head).toBe(tableTo);
      expect(view.contentDOM.querySelector("table.cm-md-table")).toBeNull();

      // Backspace at start of line immediately after table unfolds onto closing edge without deleting text.
      view.dispatch({ selection: EditorSelection.cursor(blankAfterTable) });
      expect(tableDeleteBackward(view)).toBe(true);
      expect(view.state.selection.main.head).toBe(tableTo);
      expect(view.state.doc.toString()).toBe(doc);

      // Delete at end of line before table unfolds onto opening edge without deleting text.
      view.dispatch({ selection: EditorSelection.cursor(beforeEnd) });
      expect(tableDeleteForward(view)).toBe(true);
      expect(view.state.selection.main.head).toBe(tableFrom);
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      destroy();
    }
  });

  it("keeps a table folded at the cursor in read-only and toggles immediately via Compartment", () => {
    const readOnlyCompartment = new Compartment();
    const doc = ["Before", "| A | B |", "| --- | --- |", "| 1 | 2 |", "After"].join("\n");
    const parent = document.createElement("div");
    document.body.append(parent);
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc,
        selection: EditorSelection.cursor(doc.indexOf("| 1 |")),
        extensions: [
          yamlFrontmatter({
            content: markdown({ base: markdownLanguage, codeLanguages: matchCodeLanguage }),
          }),
          editorTables(),
          readOnlyCompartment.of(EditorState.readOnly.of(false)),
        ],
      }),
    });
    try {
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({});

      // Editable with cursor inside the table: raw table source is revealed.
      expect(view.contentDOM.querySelector("table.cm-md-table")).toBeNull();

      // Locking via Compartment folds the table immediately with no selection or doc change.
      view.dispatch({
        effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(true)),
      });
      expect(view.contentDOM.querySelector("table.cm-md-table")).not.toBeNull();

      // Unlocking via Compartment reveals raw source immediately with no selection or doc change.
      view.dispatch({
        effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(false)),
      });
      expect(view.contentDOM.querySelector("table.cm-md-table")).toBeNull();
    } finally {
      view.destroy();
      parent.remove();
    }
  });
});
