import { defaultKeymap, history, undoDepth } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { yamlFrontmatter } from "@codemirror/lang-yaml";
import { ensureSyntaxTree } from "@codemirror/language";
import { Compartment, EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { concealMarkup } from "./concealMarkup";
import { matchCodeLanguage } from "./editorCodeLanguages";
import { editorFootnotes, footnoteDecorations, footnoteIndexField } from "./editorFootnotes";
import { editorLinks } from "./editorLinks";
import { livePreview } from "./livePreview";

let activeViews: EditorView[] = [];

afterEach(() => {
  for (const view of activeViews) {
    view.destroy();
  }
  activeViews = [];
  document.body.innerHTML = "";
});

function mountView(
  doc: string,
  selection: EditorSelection | number = 0,
  extraExtensions: readonly Extension[] = [],
): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const state = EditorState.create({
    doc,
    selection: typeof selection === "number" ? EditorSelection.cursor(selection) : selection,
    extensions: [
      history(),
      yamlFrontmatter({
        content: markdown({ base: markdownLanguage, codeLanguages: matchCodeLanguage }),
      }),
      concealMarkup,
      editorLinks(),
      editorFootnotes,
      keymap.of(defaultKeymap),
      ...extraExtensions,
    ],
  });
  const view = new EditorView({ state, parent });
  activeViews.push(view);
  ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
  view.dispatch({});
  return view;
}

function lineElements(view: EditorView): HTMLElement[] {
  return Array.from(view.contentDOM.querySelectorAll<HTMLElement>(".cm-line"));
}

function lineTexts(view: EditorView): string[] {
  return lineElements(view).map((line) => line.textContent ?? "");
}

function refMarkers(view: EditorView): HTMLElement[] {
  return Array.from(view.contentDOM.querySelectorAll<HTMLElement>("sup.cm-md-footnote-ref"));
}

function backrefs(view: EditorView): HTMLButtonElement[] {
  return Array.from(
    view.contentDOM.querySelectorAll<HTMLButtonElement>("button.cm-md-footnote-backref"),
  );
}

describe("editorFootnotes", () => {
  it("renders [^1] as a superscript 1 and jumps to its definition on click", () => {
    const doc = "Intro\nClaim with source[^1].\n\n[^1]: Proof details.";
    let scrolledTo: number | null = null;
    const view = mountView(doc, 0, [
      EditorView.updateListener.of((update) => {
        for (const tr of update.transactions) {
          for (const effect of tr.effects) {
            if (effect.value && typeof effect.value === "object" && "range" in effect.value) {
              const range = (effect.value as { range?: { from?: number } }).range;
              if (typeof range?.from === "number") {
                scrolledTo = range.from;
              }
            }
          }
        }
      }),
    ]);

    const refs = refMarkers(view);
    expect(refs).toHaveLength(1);
    expect(refs[0].textContent).toBe("1");
    expect(lineTexts(view)[1]).toBe("Claim with source1.");

    const lines = lineElements(view);
    expect(lines[3]).toHaveClass("cm-md-footnote-def");
    expect(lines[3].querySelector(".cm-md-footnote-def-label")?.textContent).toBe("1.");

    expect(undoDepth(view.state)).toBe(0);

    fireEvent.click(refs[0]);

    const expectedDefPos = doc.indexOf("Proof details.");
    expect(view.state.selection.main.head).toBe(expectedDefPos);
    expect(scrolledTo).toBe(expectedDefPos);
    expect(undoDepth(view.state)).toBe(0);
    // Definition line reveals source marker when cursor lands on it.
    expect(lineTexts(view)[3]).toContain("[^1]: Proof details.");
  });

  it("jumps back to the first reference when clicking the definition back-link", () => {
    const doc = "Intro\nFirst[^note] and second[^note].\n\n[^note]: Shared explanation.";
    const view = mountView(doc, doc.indexOf("Shared"));

    const buttons = backrefs(view);
    expect(buttons).toHaveLength(1);

    fireEvent.click(buttons[0]);

    const firstRefPos = doc.indexOf("[^note]");
    expect(view.state.selection.main.head).toBe(firstRefPos);
    // The first reference reveals its source while the second stays rendered as superscript 1.
    expect(lineTexts(view)[1]).toBe("First[^note] and second1.");
    expect(refMarkers(view)).toHaveLength(1);
    expect(refMarkers(view)[0].textContent).toBe("1");
  });

  it("numbers footnotes in order of first use and matches labels case-insensitively", () => {
    const doc = [
      "Intro",
      "First[^Beta], then[^Alpha], then[^beta] again.",
      "",
      "[^alpha]: Alpha text.",
      "[^BETA]: Beta text.",
    ].join("\n");
    const view = mountView(doc, 0);

    const refs = refMarkers(view);
    expect(refs.map((el) => el.textContent)).toEqual(["1", "2", "1"]);
    expect(lineTexts(view)[1]).toBe("First1, then2, then1 again.");

    const lines = lineElements(view);
    expect(lines[3].querySelector(".cm-md-footnote-def-label")?.textContent).toBe("2.");
    expect(lines[4].querySelector(".cm-md-footnote-def-label")?.textContent).toBe("1.");

    // Clicking the first ref (Beta) jumps to [^BETA]: Beta text.
    fireEvent.click(refs[0]);
    expect(view.state.selection.main.head).toBe(doc.indexOf("Beta text."));

    // Clicking the second ref (Alpha) jumps to [^alpha]: Alpha text.
    view.dispatch({ selection: EditorSelection.cursor(0) });
    fireEvent.click(refMarkers(view)[1]);
    expect(view.state.selection.main.head).toBe(doc.indexOf("Alpha text."));
  });

  it("leaves references without a matching definition as source and does not consume a number", () => {
    const doc = "Intro\nMissing[^nope] and real[^ok].\n\n[^ok]: Defined here.";
    const view = mountView(doc, 0);

    expect(lineTexts(view)[1]).toBe("Missing[^nope] and real1.");
    expect(refMarkers(view).map((el) => el.textContent)).toEqual(["1"]);

    // Removing the definition reverts [^ok] back to source.
    const defStart = doc.indexOf("\n\n[^ok]:");
    view.dispatch({ changes: { from: defStart, to: doc.length, insert: "" } });
    expect(lineTexts(view)[1]).toBe("Missing[^nope] and real[^ok].");
    expect(refMarkers(view)).toHaveLength(0);
  });

  it("reveals source when cursor or a secondary multi-cursor selection touches a reference", () => {
    const doc = "Intro\nOne[^a] and two[^b].\n\n[^a]: First.\n[^b]: Second.";
    const view = mountView(doc, 0, [EditorState.allowMultipleSelections.of(true)]);

    expect(lineTexts(view)[1]).toBe("One1 and two2.");

    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("[^a]") + 2) });
    expect(lineTexts(view)[1]).toBe("One[^a] and two2.");

    view.dispatch({
      selection: EditorSelection.create([
        EditorSelection.cursor(0),
        EditorSelection.cursor(doc.indexOf("[^b]") + 1),
      ]),
    });
    expect(lineTexts(view)[1]).toBe("One1 and two[^b].");

    view.dispatch({ selection: EditorSelection.cursor(0) });
    expect(lineTexts(view)[1]).toBe("One1 and two2.");
  });

  it("renders adjacent [^1][^2] and comma-separated [^1],[^2] footnote references", () => {
    const doc = "Intro\nAdjacent[^1][^2] and comma[^1],[^2].\n\n[^1]: One.\n[^2]: Two.";
    const view = mountView(doc, 0);

    expect(refMarkers(view).map((el) => el.textContent)).toEqual(["1", "2", "1", "2"]);
    expect(lineTexts(view)[1]).toBe("Adjacent12 and comma1,2.");
  });

  it("handles LinkReference single-word definitions, multi-line definitions, and unreferenced definitions", () => {
    const doc = [
      "Intro",
      "Refs[^single] and [^multi].",
      "",
      "[^single]: OneWord",
      "",
      "[^multi]: First line",
      "    continuation line",
      "",
      "[^orphan]: Never referenced.",
    ].join("\n");
    const view = mountView(doc, 0);

    expect(refMarkers(view).map((el) => el.textContent)).toEqual(["1", "2"]);

    const lines = lineElements(view);
    expect(lines[3]).toHaveClass("cm-md-footnote-def");
    expect(lines[3].querySelector(".cm-md-footnote-def-label")?.textContent).toBe("1.");
    expect(lines[3].querySelector("button.cm-md-footnote-backref")).not.toBeNull();

    expect(lines[5]).toHaveClass("cm-md-footnote-def");
    expect(lines[6]).toHaveClass("cm-md-footnote-def");
    expect(lines[6].querySelector("button.cm-md-footnote-backref")).not.toBeNull();

    expect(lines[8]).toHaveClass("cm-md-footnote-def");
    expect(lines[8].textContent).toBe("[^orphan]: Never referenced.");
    expect(lines[8].querySelector("button.cm-md-footnote-backref")).toBeNull();
  });

  it("skips frontmatter, inline code, fenced code, indented code, escapes, and real Markdown links", () => {
    const doc = [
      "---",
      "ref: [^1]",
      "---",
      "Intro",
      "Real[^1], code `[^1]`, escaped \\[^1], link [^1](https://example.com), img ![^1](a.png).",
      "```",
      "[^1]",
      "[^code]: fenced",
      "```",
      "",
      "    [^indent]: indented code",
      "",
      "[^1]: Actual definition.",
    ].join("\n");
    const view = mountView(doc, doc.indexOf("Intro"));

    expect(refMarkers(view).map((el) => el.textContent)).toEqual(["1"]);
    const link = view.contentDOM.querySelector<HTMLAnchorElement>("a.cm-md-link");
    expect(link).not.toBeNull();
    expect(link?.getAttribute("href")).toBe("https://example.com");
    expect(link?.textContent).toBe("^1");

    const index = view.state.field(footnoteIndexField);
    expect(index.byKey.has("1")).toBe(true);
    expect(index.byKey.has("code")).toBe(false);
    expect(index.byKey.has("indent")).toBe(false);
  });

  it("still jumps to definitions and back when EditorState.readOnly is true", () => {
    const doc = "Intro\nNote[^1].\n\n[^1]: Locked footnote.";
    const view = mountView(doc, 0, [EditorState.readOnly.of(true)]);

    fireEvent.click(refMarkers(view)[0]);
    expect(view.state.selection.main.head).toBe(doc.indexOf("Locked footnote."));

    fireEvent.click(backrefs(view)[0]);
    expect(view.state.selection.main.head).toBe(doc.indexOf("[^1]"));
  });

  it("numbers footnotes across a 70 KB note while emitting decorations only for visible ranges", () => {
    const filler = "Plain paragraph line with some prose for padding.\n".repeat(1500);
    const doc = `Intro\nTop reference[^bottom].\n\n${filler}\n[^bottom]: Far below.`;
    expect(doc.length).toBeGreaterThan(70_000);

    const state = EditorState.create({
      doc,
      selection: EditorSelection.cursor(0),
      extensions: [
        yamlFrontmatter({
          content: markdown({ base: markdownLanguage, codeLanguages: matchCodeLanguage }),
        }),
        concealMarkup,
        editorFootnotes,
      ],
    });

    const index = state.field(footnoteIndexField);
    expect(index.byKey.get("bottom")?.number).toBe(1);

    const decos = footnoteDecorations(state, [{ from: 0, to: 100 }]);
    const positions: number[] = [];
    decos.between(0, doc.length, (from) => {
      positions.push(from);
    });
    expect(positions.length).toBeGreaterThan(0);
    expect(positions.every((pos) => pos <= 100)).toBe(true);
  });

  it("supports duplicate definitions (first wins), nested footnote references, and empty opening lines", () => {
    const doc = [
      "Intro",
      "Claim[^dup] and body[^empty].",
      "",
      "[^dup]: First wins, see[^nested].",
      "[^dup]: Second duplicate ignored.",
      "[^nested]: Nested note.",
      "[^empty]:",
      "    Indented body.",
    ].join("\n");
    const view = mountView(doc, 0);

    // Order of first use: dup=1, empty=2, nested=3.
    expect(refMarkers(view).map((el) => el.textContent)).toEqual(["1", "2", "3"]);

    fireEvent.click(refMarkers(view)[0]);
    expect(view.state.selection.main.head).toBe(doc.indexOf("First wins"));

    const lines = lineElements(view);
    expect(lines[3]).toHaveClass("cm-md-footnote-def");
    expect(lines[4]).not.toHaveClass("cm-md-footnote-def");
    expect(lines[6]).toHaveClass("cm-md-footnote-def");
    expect(lines[7]).toHaveClass("cm-md-footnote-def");
    expect(lines[7].querySelector("button.cm-md-footnote-backref")).not.toBeNull();
  });

  it("is wired into livePreview() alongside links and tables", () => {
    const doc = [
      "Intro",
      "See[^1] and [Site](https://example.com).",
      "",
      "| Col |",
      "| --- |",
      "| Val |",
      "",
      "[^1]: Details at https://example.com/ref",
    ].join("\n");
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const state = EditorState.create({
      doc,
      selection: EditorSelection.cursor(0),
      extensions: [
        yamlFrontmatter({
          content: markdown({ base: markdownLanguage, codeLanguages: matchCodeLanguage }),
        }),
        livePreview(),
      ],
    });
    const view = new EditorView({ state, parent });
    activeViews.push(view);
    ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    view.dispatch({});

    expect(refMarkers(view).map((el) => el.textContent)).toEqual(["1"]);
    const defLine = lineElements(view).find((el) => el.classList.contains("cm-md-footnote-def"));
    expect(defLine).toBeDefined();
    expect(defLine?.querySelector("a.cm-md-link")?.getAttribute("href")).toBe(
      "https://example.com/ref",
    );
  });

  it("keeps footnote refs and definition labels concealed at the cursor in read-only and toggles immediately via Compartment", () => {
    const readOnlyCompartment = new Compartment();
    const doc = "Note[^1].\n\n[^1]: Definition text.";
    const view = mountView(doc, doc.indexOf("[^1]"), [
      readOnlyCompartment.of(EditorState.readOnly.of(false)),
    ]);

    // Editable with cursor on the reference: raw `[^1]` is revealed.
    expect(refMarkers(view)).toHaveLength(0);
    expect(lineTexts(view)[0]).toBe("Note[^1].");

    // Locking via Compartment conceals the reference immediately with no selection or doc change.
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(true)),
    });
    expect(refMarkers(view).map((el) => el.textContent)).toEqual(["1"]);

    // Moving cursor onto the definition line while read-only keeps its label concealed.
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Definition")) });
    expect(view.contentDOM.querySelector(".cm-md-footnote-def-label")?.textContent).toBe("1.");

    // Unlocking reveals raw `[^1]:` immediately with no selection or doc change.
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(false)),
    });
    expect(view.contentDOM.querySelector(".cm-md-footnote-def-label")?.textContent).toBe("[^1]:");

    // Locking again conceals the label immediately with no selection or doc change.
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(true)),
    });
    expect(view.contentDOM.querySelector(".cm-md-footnote-def-label")?.textContent).toBe("1.");
  });
});
