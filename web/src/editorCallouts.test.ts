import { defaultKeymap, history } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { yamlFrontmatter } from "@codemirror/lang-yaml";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { concealDecorations, concealMarkup } from "./concealMarkup";
import { editorCallouts } from "./editorCallouts";
import { matchCodeLanguage } from "./editorCodeLanguages";
import { livePreview } from "./livePreview";
import { CALLOUT_LABELS, parseCalloutMarker } from "./remarkCallouts";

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
      editorCallouts,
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

describe("parseCalloutMarker", () => {
  it("parses supported types case-insensitively with default or custom titles", () => {
    expect(parseCalloutMarker("[!NOTE]")).toEqual({ type: "note", title: "Note", length: 7 });
    expect(parseCalloutMarker("[!warning] Careful\nBody")).toEqual({
      type: "warning",
      title: "Careful",
      length: 19,
    });
    expect(parseCalloutMarker("[!tip]   ")).toEqual({ type: "tip", title: "Tip", length: 9 });
    expect(parseCalloutMarker("[!unknown] Title")).toBeNull();
    expect(parseCalloutMarker("Plain quote")).toBeNull();
  });

  it("handles folded markers identically to Preview remarkCallouts", () => {
    expect(parseCalloutMarker("[!note]-")).toEqual({ type: "note", title: "-", length: 8 });
    expect(parseCalloutMarker("[!note]+")).toEqual({ type: "note", title: "+", length: 8 });
    expect(parseCalloutMarker("[!note]- Details")).toEqual({
      type: "note",
      title: "- Details",
      length: 16,
    });
  });
});

describe("editorCallouts", () => {
  it("renders > [!warning] Careful as a warning callout with title Careful off-cursor", () => {
    const doc = "> [!warning] Careful\n> Details here\n\nAfter";
    const view = mountView(doc, doc.indexOf("After"));

    const lines = lineElements(view);
    expect(lines[0]).toHaveClass("cm-md-callout", "cm-md-callout-warning", "cm-md-callout-first");
    expect(lines[0]).not.toHaveClass("cm-md-blockquote");
    expect(lines[1]).toHaveClass("cm-md-callout", "cm-md-callout-warning", "cm-md-callout-last");
    expect(lines[1]).not.toHaveClass("cm-md-blockquote");
    expect(lines[3]).not.toHaveClass("cm-md-callout");

    const title = lines[0].querySelector(".cm-md-callout-title");
    expect(title).not.toBeNull();
    expect(title?.getAttribute("data-callout")).toBe("warning");
    expect(title?.textContent).toBe("Careful");
    expect(title?.querySelector("svg.cm-md-callout-icon")).not.toBeNull();
    expect(lines[0].textContent).toBe("Careful");
    expect(lines[1].textContent).toBe("Details here");
    expect(view.contentDOM.querySelector("[style]")).toBeNull();
  });

  it.each(Object.entries(CALLOUT_LABELS) as [keyof typeof CALLOUT_LABELS, string][])(
    "renders every supported callout type (%s) with its class, icon, and default title",
    (type, label) => {
      const doc = `> [!${type.toUpperCase()}]\n> Body text\n\nTail`;
      const view = mountView(doc, doc.indexOf("Tail"));

      const lines = lineElements(view);
      expect(lines[0]).toHaveClass("cm-md-callout", `cm-md-callout-${type}`);
      expect(lines[1]).toHaveClass("cm-md-callout", `cm-md-callout-${type}`);

      const title = lines[0].querySelector(".cm-md-callout-title");
      expect(title?.textContent).toBe(label);
      expect(title?.getAttribute("data-callout")).toBe(type);
      expect(title?.querySelector("svg.cm-md-callout-icon")).not.toBeNull();
      expect(lines[1].textContent).toBe("Body text");
    },
  );

  it("leaves unknown callout types and plain blockquotes as plain blockquotes", () => {
    const doc = "> Plain quote\n\n> [!FOO] Odd title\n> Body\n\nTail";
    const view = mountView(doc, doc.indexOf("Tail"));

    const lines = lineElements(view);
    expect(lines[0]).toHaveClass("cm-md-blockquote");
    expect(lines[0]).not.toHaveClass("cm-md-callout");
    expect(lines[2]).toHaveClass("cm-md-blockquote");
    expect(lines[2]).not.toHaveClass("cm-md-callout");
    expect(lines[3]).toHaveClass("cm-md-blockquote");
    expect(lines[3]).not.toHaveClass("cm-md-callout");
    expect(view.contentDOM.querySelector(".cm-md-callout-title")).toBeNull();
    expect(lines[2].textContent).toBe("[!FOO] Odd title");
    expect(lines[3].textContent).toBe("Body");
  });

  it("handles folded callout markers the same way as Preview", () => {
    const doc = "> [!note]-\n> Folded body\n\n> [!tip]+ Expanded title\n> More\n\nTail";
    const view = mountView(doc, doc.indexOf("Tail"));

    const titles = Array.from(view.contentDOM.querySelectorAll(".cm-md-callout-title"));
    expect(titles).toHaveLength(2);
    expect(titles[0].textContent).toBe("-");
    expect(titles[0].getAttribute("data-callout")).toBe("note");
    expect(titles[1].textContent).toBe("+ Expanded title");
    expect(titles[1].getAttribute("data-callout")).toBe("tip");
  });

  it("reveals raw source when the cursor enters the title line or body and refolds when it leaves", () => {
    const doc = "> [!warning] Careful\n> Line one\n> Line two\n\nTail";
    const view = mountView(doc, doc.indexOf("Tail"));

    expect(view.contentDOM.querySelector(".cm-md-callout-title")?.textContent).toBe("Careful");

    // Cursor inside body line reveals the whole callout's raw blockquote/marker source.
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Line one")) });
    expect(view.contentDOM.querySelector(".cm-md-callout-title")).toBeNull();
    expect(lineTexts(view).slice(0, 3)).toEqual([
      "> [!warning] Careful",
      "> Line one",
      "> Line two",
    ]);
    // Callout container line classes stay applied while editing inside.
    expect(lineElements(view)[0]).toHaveClass("cm-md-callout", "cm-md-callout-warning");
    expect(lineElements(view)[1]).toHaveClass("cm-md-callout", "cm-md-callout-warning");

    // Cursor on the title line also reveals the raw source.
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Careful")) });
    expect(view.contentDOM.querySelector(".cm-md-callout-title")).toBeNull();
    expect(lineTexts(view).slice(0, 3)).toEqual([
      "> [!warning] Careful",
      "> Line one",
      "> Line two",
    ]);

    // Moving cursor back outside re-renders the title widget and hides body quote marks.
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Tail")) });
    expect(view.contentDOM.querySelector(".cm-md-callout-title")?.textContent).toBe("Careful");
    expect(lineTexts(view).slice(0, 3)).toEqual(["Careful", "Line one", "Line two"]);
  });

  it("conceals inline markup inside callout body lines without conflicting with the title line", () => {
    const doc = "> [!important] Check **title**\n> Body with **bold** and `code`\n\nTail";
    const view = mountView(doc, doc.indexOf("Tail"));

    expect(lineElements(view)[0].querySelector(".cm-md-callout-title")?.textContent).toBe(
      "Check **title**",
    );
    expect(lineTexts(view)[1]).toBe("Body with bold and code");
  });

  it("handles single-line callouts, blank quoted lines, and multi-cursor reveal", () => {
    const doc = "> [!tip] Solo\n\n> [!caution]\n>\n> Second para\n\nTail";
    const view = mountView(doc, doc.indexOf("Tail"), [
      EditorState.allowMultipleSelections.of(true),
    ]);

    const lines = lineElements(view);
    expect(lines[0]).toHaveClass(
      "cm-md-callout",
      "cm-md-callout-tip",
      "cm-md-callout-first",
      "cm-md-callout-last",
    );
    expect(lines[2]).toHaveClass("cm-md-callout", "cm-md-callout-caution", "cm-md-callout-first");
    expect(lines[3]).toHaveClass("cm-md-callout", "cm-md-callout-caution");
    expect(lines[4]).toHaveClass("cm-md-callout", "cm-md-callout-caution", "cm-md-callout-last");

    // Secondary cursor touching the second callout reveals only that callout.
    view.dispatch({
      selection: EditorSelection.create([
        EditorSelection.cursor(doc.indexOf("Tail")),
        EditorSelection.cursor(doc.indexOf("Second para")),
      ]),
    });
    expect(lines[0].querySelector(".cm-md-callout-title")?.textContent).toBe("Solo");
    expect(lines[2].querySelector(".cm-md-callout-title")).toBeNull();
    expect(lineTexts(view)[2]).toBe("> [!caution]");
  });

  it("respects visibleRanges bounds for partially visible callouts", () => {
    const doc = "> [!note] Hidden title\n> Visible body\n\nTail";
    const state = EditorState.create({
      doc,
      selection: EditorSelection.cursor(doc.indexOf("Tail")),
      extensions: [
        yamlFrontmatter({
          content: markdown({ base: markdownLanguage, codeLanguages: matchCodeLanguage }),
        }),
        concealMarkup,
        editorCallouts,
      ],
    });
    ensureSyntaxTree(state, state.doc.length, 5_000);
    const bodyLine = state.doc.line(2);
    const deco = concealDecorations(state, [{ from: bodyLine.from, to: state.doc.length }]);
    const classes: string[] = [];
    deco.between(0, state.doc.length, (from, _to, value) => {
      expect(from).toBeGreaterThanOrEqual(bodyLine.from);
      if (typeof value.spec.class === "string") {
        classes.push(value.spec.class);
      }
    });
    expect(classes.some((c) => c.includes("cm-md-callout-note"))).toBe(true);
  });

  it("ignores non-paragraph blockquote starts like indented code or headings and supports tight >[!type]", () => {
    const doc = ">     [!note] Code\n\n> # [!warning] Heading\n\n>[!tip] Tight\n>Body\n\nTail";
    const view = mountView(doc, doc.indexOf("Tail"));

    const lines = lineElements(view);
    expect(lines[0]).toHaveClass("cm-md-blockquote");
    expect(lines[0]).not.toHaveClass("cm-md-callout");
    expect(lines[2]).toHaveClass("cm-md-blockquote");
    expect(lines[2]).not.toHaveClass("cm-md-callout");
    expect(lines[4]).toHaveClass("cm-md-callout", "cm-md-callout-tip", "cm-md-callout-first");
    expect(lines[4].querySelector(".cm-md-callout-title")?.textContent).toBe("Tight");
    expect(lines[5]).toHaveClass("cm-md-callout", "cm-md-callout-tip", "cm-md-callout-last");
    expect(lines[5].textContent).toBe("Body");
  });

  it("composes cleanly inside the full livePreview bundle with links, tasks, and math", () => {
    const doc =
      "> [!note] See [[Other]] and [docs](https://example.com) and $x^2$\n> - [ ] Ship **it**\n\nTail";
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const state = EditorState.create({
      doc,
      selection: EditorSelection.cursor(doc.indexOf("Tail")),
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

    const lines = lineElements(view);
    expect(lines[0]).toHaveClass("cm-md-callout", "cm-md-callout-note");
    expect(lines[0].querySelector(".cm-md-callout-title")?.textContent).toBe(
      "See [[Other]] and [docs](https://example.com) and $x^2$",
    );
    expect(lines[1]).toHaveClass("cm-md-callout", "cm-md-callout-note");
    expect(lines[1].querySelector("input.cm-md-task")).not.toBeNull();
    expect(lines[1].textContent).toBe(" Ship it");
  });
});
