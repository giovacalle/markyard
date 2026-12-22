import { defaultKeymap, history, undo, undoDepth } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { yamlFrontmatter } from "@codemirror/lang-yaml";
import { ensureSyntaxTree } from "@codemirror/language";
import { Compartment, EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  concealDecorations,
  concealMarkup,
  concealRules,
  linesTouched,
  selectionTouches,
} from "./concealMarkup";
import { matchCodeLanguage } from "./editorCodeLanguages";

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

function lineTexts(view: EditorView): string[] {
  return Array.from(view.contentDOM.querySelectorAll(".cm-line")).map(
    (line) => line.textContent ?? "",
  );
}

describe("concealMarkup", () => {
  it("hides heading markers when the cursor is on another line and reveals them on the heading line", () => {
    const doc = "# Heading 1\n## Heading 2\n###### Heading 6\nBody";
    const view = mountView(doc, doc.indexOf("Body"));

    expect(lineTexts(view)).toEqual(["Heading 1", "Heading 2", "Heading 6", "Body"]);
    const lines = view.contentDOM.querySelectorAll(".cm-line");
    expect(lines[0]).toHaveClass("cm-md-heading", "cm-md-h1");
    expect(lines[1]).toHaveClass("cm-md-heading", "cm-md-h2");
    expect(lines[2]).toHaveClass("cm-md-heading", "cm-md-h6");
    expect(lines[3]).not.toHaveClass("cm-md-heading");

    // Moving the cursor onto line 1 reveals `# ` while keeping line 2 concealed.
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Heading 1")) });
    expect(lineTexts(view)).toEqual(["# Heading 1", "Heading 2", "Heading 6", "Body"]);
    expect(view.contentDOM.querySelectorAll(".cm-line")[0]).toHaveClass(
      "cm-md-heading",
      "cm-md-h1",
    );

    // Selection crossing line 2 reveals line 2.
    view.dispatch({
      selection: EditorSelection.range(doc.indexOf("Heading 2"), doc.indexOf("Body")),
    });
    expect(lineTexts(view)).toEqual(["Heading 1", "## Heading 2", "###### Heading 6", "Body"]);
  });

  it("exposes ATX and setext headings with role=heading and aria-level matching their Markdown level", () => {
    const doc = [
      "# Heading 1",
      "## Tasks",
      "###### Heading 6",
      "",
      "Setext One",
      "===",
      "",
      "Setext Two",
      "---",
      "",
      "Body",
    ].join("\n");
    const view = mountView(doc, doc.indexOf("Body"));

    const lines = Array.from(view.contentDOM.querySelectorAll<HTMLElement>(".cm-line"));
    expect(lines[0]).toHaveAttribute("role", "heading");
    expect(lines[0]).toHaveAttribute("aria-level", "1");
    expect(lines[1]).toHaveAttribute("role", "heading");
    expect(lines[1]).toHaveAttribute("aria-level", "2");
    expect(lines[2]).toHaveAttribute("role", "heading");
    expect(lines[2]).toHaveAttribute("aria-level", "6");

    // Setext heading text lines expose heading semantics; underline lines do not.
    expect(lines[4]).toHaveAttribute("role", "heading");
    expect(lines[4]).toHaveAttribute("aria-level", "1");
    expect(lines[5]).not.toHaveAttribute("role");
    expect(lines[5]).not.toHaveAttribute("aria-level");

    expect(lines[7]).toHaveAttribute("role", "heading");
    expect(lines[7]).toHaveAttribute("aria-level", "2");
    expect(lines[8]).not.toHaveAttribute("role");
    expect(lines[8]).not.toHaveAttribute("aria-level");

    // Plain body lines have no heading attributes.
    expect(lines[10]).not.toHaveAttribute("role");
    expect(lines[10]).not.toHaveAttribute("aria-level");

    // Moving the cursor onto a heading line keeps its heading role and level while source reveals.
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Tasks")) });
    const revealedLine = view.contentDOM.querySelectorAll<HTMLElement>(".cm-line")[1];
    expect(revealedLine.textContent).toBe("## Tasks");
    expect(revealedLine).toHaveAttribute("role", "heading");
    expect(revealedLine).toHaveAttribute("aria-level", "2");
  });

  it("hides closing ATX heading hashes off-cursor and leaves setext underlines and YAML frontmatter untouched", () => {
    const doc = "---\ntitle: Note\n---\n\n# Closed ##\n\nSetext\n---\n\nBody";
    const view = mountView(doc, doc.indexOf("Body"));

    const texts = lineTexts(view);
    expect(texts[0]).toBe("---");
    expect(texts[1]).toBe("title: Note");
    expect(texts[2]).toBe("---");
    expect(texts[4]).toBe("Closed");
    expect(texts[6]).toBe("Setext");
    expect(texts[7]).toBe("---");
    expect(view.contentDOM.querySelector("hr.cm-md-hr")).toBeNull();
  });

  it("hides inline strong, emphasis, strikethrough, and inline code marks off-cursor and reveals them when touched", () => {
    const doc = "A **bold** __strong__ *italic* _em_ ~~strike~~ `code` ***both***\nCursor line";
    const view = mountView(doc, doc.indexOf("Cursor"));

    expect(lineTexts(view)[0]).toBe("A bold strong italic em strike code both");

    // Touch each construct in turn with a single cursor.
    for (const [needle, expected] of [
      ["bold", "A **bold** strong italic em strike code both"],
      ["strong", "A bold __strong__ italic em strike code both"],
      ["italic", "A bold strong *italic* em strike code both"],
      ["em", "A bold strong italic _em_ strike code both"],
      ["strike", "A bold strong italic em ~~strike~~ code both"],
      ["code", "A bold strong italic em strike `code` both"],
      ["both", "A bold strong italic em strike code ***both***"],
    ] as const) {
      view.dispatch({ selection: EditorSelection.cursor(doc.indexOf(needle)) });
      expect(lineTexts(view)[0]).toBe(expected);
    }

    // Selection crossing two constructs reveals both.
    view.dispatch({
      selection: EditorSelection.range(doc.indexOf("italic"), doc.indexOf("strike") + 2),
    });
    expect(lineTexts(view)[0]).toBe("A bold strong *italic* _em_ ~~strike~~ code both");
  });

  it("reveals constructs touched only by a secondary range in a multi-cursor selection", () => {
    const doc = "# Title\n**bold** and ~~strike~~\nPlain";
    const view = mountView(
      doc,
      EditorSelection.create([
        EditorSelection.cursor(doc.indexOf("Plain")),
        EditorSelection.cursor(doc.indexOf("bold") + 1),
        EditorSelection.cursor(doc.indexOf("Title")),
      ]),
      [EditorState.allowMultipleSelections.of(true)],
    );

    expect(lineTexts(view)).toEqual(["# Title", "**bold** and strike", "Plain"]);
  });

  it("never hides fenced code backticks", () => {
    const doc = "```js\nconst x = 1;\n```\nAfter";
    const view = mountView(doc, doc.indexOf("After"));

    expect(lineTexts(view)).toEqual(["```js", "const x = 1;", "```", "After"]);
  });

  it("hides blockquote markers per line with a left-border line class", () => {
    const doc = "> Quote one\n> Quote two\n> > Nested\n\nAfter";
    const view = mountView(doc, doc.indexOf("After"));

    expect(lineTexts(view)).toEqual(["Quote one", "Quote two", "Nested", "", "After"]);
    const lines = view.contentDOM.querySelectorAll(".cm-line");
    expect(lines[0]).toHaveClass("cm-md-blockquote");
    expect(lines[1]).toHaveClass("cm-md-blockquote");
    expect(lines[2]).toHaveClass("cm-md-blockquote");
    expect(lines[4]).not.toHaveClass("cm-md-blockquote");

    // Cursor on line 1 reveals only line 1's `> `.
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Quote one")) });
    expect(lineTexts(view)).toEqual(["> Quote one", "Quote two", "Nested", "", "After"]);
    expect(view.contentDOM.querySelectorAll(".cm-line")[0]).toHaveClass("cm-md-blockquote");
  });

  it("replaces horizontal rules with an hr widget off-cursor and reveals source on-cursor", () => {
    const doc = "Above\n\n---\n\nBelow";
    const view = mountView(doc, doc.indexOf("Below"));

    expect(view.contentDOM.querySelector("hr.cm-md-hr")).not.toBeNull();
    expect(lineTexts(view)[2]).toBe("");

    // Cursor on the HR line reveals `---`.
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("---")) });
    expect(view.contentDOM.querySelector("hr.cm-md-hr")).toBeNull();
    expect(lineTexts(view)[2]).toBe("---");
  });

  it("keeps raw HTML visible as source text with the dimmed cm-md-html class", () => {
    const doc = "Text <span>inline</span>\n\n<div>\nblock\n</div>\n\nAfter";
    const view = mountView(doc, doc.indexOf("After"));

    expect(lineTexts(view)[0]).toBe("Text <span>inline</span>");
    expect(lineTexts(view)[2]).toBe("<div>");
    const htmlSpans = view.contentDOM.querySelectorAll(".cm-md-html");
    expect(htmlSpans.length).toBeGreaterThan(0);
    expect(Array.from(htmlSpans, (el) => el.textContent).join(" ")).toContain("<span>");
    expect(Array.from(htmlSpans, (el) => el.textContent).join(" ")).toContain("<div>");
  });

  it("copies source Markdown when copying a selection over concealed markup", () => {
    const doc = "# Heading\n**bold** and *italic*\nTail";
    const view = mountView(doc, EditorSelection.single(0, doc.indexOf("\nTail")));
    view.focus();

    const setData = vi.fn();
    const clearData = vi.fn();
    const event = new Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { clearData, setData } });
    view.contentDOM.dispatchEvent(event);

    const expected = "# Heading\n**bold** and *italic*";
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe(
      expected,
    );
    expect(clearData).toHaveBeenCalledTimes(1);
    expect(setData).toHaveBeenCalledWith("text/plain", expected);
  });

  it("adds no undo history on cursor moves and restores typed edits on undo", () => {
    const doc = "# Title\n**bold**\nTail";
    const view = mountView(doc, doc.indexOf("Tail"));

    expect(undoDepth(view.state)).toBe(0);
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Title")) });
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("bold")) });
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Tail")) });
    expect(undoDepth(view.state)).toBe(0);

    const pos = doc.indexOf("bold");
    view.dispatch({ changes: { from: pos, to: pos, insert: "very " } });
    expect(view.state.doc.toString()).toContain("**very bold**");
    expect(undoDepth(view.state)).toBe(1);

    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);
  });

  it("maps decorations without recomputing during IME composition and recomputes when composition ends", () => {
    const doc = "**bold**\nTail";
    const computeSpy = vi.fn();
    const view = mountView(doc, doc.indexOf("Tail"), [
      concealRules.of({
        nodes: ["StrongEmphasis"],
        decorate: () => {
          computeSpy();
        },
      }),
    ]);
    expect(lineTexts(view)[0]).toBe("bold");
    computeSpy.mockClear();

    view.contentDOM.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    expect(view.compositionStarted).toBe(true);

    // CodeMirror sets `view.composing = true` once the first IME DOM mutation arrives.
    let composing = true;
    Object.defineProperty(view, "composing", {
      configurable: true,
      get: () => composing,
    });

    view.dispatch({ changes: { from: doc.indexOf("Tail"), insert: "あ" } });
    expect(computeSpy).not.toHaveBeenCalled();
    expect(lineTexts(view)[0]).toBe("bold");

    composing = false;
    view.contentDOM.dispatchEvent(new Event("compositionend", { bubbles: true }));
    view.dispatch({});
    expect(computeSpy).toHaveBeenCalled();
  });

  it("produces no decorations outside the requested visible ranges", () => {
    const lines = Array.from({ length: 5_000 }, (_, i) => `**b${i}** # h${i}`);
    const doc = lines.join("\n");
    const parent = document.createElement("div");
    parent.style.setProperty("height", "300px");
    parent.style.setProperty("overflow", "auto");
    document.body.appendChild(parent);
    const visitedStarts: number[] = [];
    const state = EditorState.create({
      doc,
      selection: EditorSelection.cursor(0),
      extensions: [
        yamlFrontmatter({
          content: markdown({ base: markdownLanguage, codeLanguages: matchCodeLanguage }),
        }),
        concealMarkup,
        concealRules.of({
          nodes: ["StrongEmphasis"],
          decorate(node) {
            visitedStarts.push(node.from);
          },
        }),
      ],
    });
    const view = new EditorView({ state, parent });
    activeViews.push(view);
    ensureSyntaxTree(view.state, view.viewport.to, 5_000);
    visitedStarts.length = 0;
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("h0")) });

    // Precondition: the 5,000-line document exceeds the editor viewport.
    expect(view.viewport.to).toBeLessThan(doc.length);
    // Live ViewPlugin only visited nodes inside the viewport.
    expect(visitedStarts.length).toBeGreaterThan(0);
    for (const start of visitedStarts) {
      expect(start).toBeLessThanOrEqual(view.viewport.to);
    }

    // No decoration computed for visibleRanges starts after view.viewport.to.
    const viewportDecos = concealDecorations(view.state, view.visibleRanges);
    let viewportCount = 0;
    viewportDecos.between(0, doc.length, (from) => {
      viewportCount += 1;
      expect(from).toBeLessThanOrEqual(view.viewport.to);
    });
    expect(viewportCount).toBeGreaterThan(0);

    // Pure range-bounded API check: strictly within 0..100.
    const bounded = concealDecorations(view.state, [{ from: 0, to: 100 }]);
    let boundedCount = 0;
    bounded.between(0, doc.length, (from, to) => {
      boundedCount += 1;
      expect(from).toBeGreaterThanOrEqual(0);
      expect(to).toBeLessThanOrEqual(100);
    });
    expect(boundedCount).toBeGreaterThan(0);
  });

  it("exposes selectionTouches, linesTouched, and the concealRules facet for downstream slices", () => {
    const doc = "Hello **world**\nSecond line";
    const view = mountView(doc, doc.indexOf("Second"), [
      concealRules.of({
        nodes: ["StrongEmphasis"],
        decorate(node, ctx) {
          if (!ctx.touched(node.from, node.to)) {
            ctx.mark(node.from, node.to, { class: "cm-custom-strong" });
          }
        },
      }),
    ]);

    expect(selectionTouches(view.state, 6, 15)).toBe(false);
    expect(linesTouched(view.state, 0, 5)).toBe(false);
    expect(linesTouched(view.state, doc.indexOf("Second"), doc.indexOf("Second") + 3)).toBe(true);
    expect(view.contentDOM.querySelector(".cm-custom-strong")).not.toBeNull();
  });

  it("handles nested headings and emphasis inside blockquotes and lets rules skip descendants", () => {
    const doc = "> # **Quoted bold**\n\n[skip **inner**](https://example.com)\n\nTail";
    const view = mountView(doc, doc.indexOf("Tail"), [
      concealRules.of({
        nodes: ["Link"],
        decorate(node, ctx) {
          if (!ctx.touched(node.from, node.to)) {
            ctx.mark(node.from, node.to, { class: "cm-custom-link" });
            return false;
          }
        },
      }),
    ]);

    const lines = view.contentDOM.querySelectorAll(".cm-line");
    expect(lines[0]).toHaveClass("cm-md-blockquote", "cm-md-heading", "cm-md-h1");
    expect(lines[0].textContent).toBe("Quoted bold");
    // Returning false from the Link rule kept the inner `**inner**` untouched instead of colliding.
    expect(lines[2].textContent).toBe("[skip **inner**](https://example.com)");
    expect(view.contentDOM.querySelector(".cm-custom-link")).not.toBeNull();
  });

  it("conceals markup even at the cursor or inside a selection while read-only and preserves source on copy", () => {
    const doc = "# Title\n**bold** and *italic*\n> Quote\n\n---\n\nBody";
    const readOnlyCompartment = new Compartment();
    const view = mountView(doc, 0, [readOnlyCompartment.of(EditorState.readOnly.of(true))]);

    expect(lineTexts(view)[0]).toBe("Title");
    expect(selectionTouches(view.state, 0, 7)).toBe(false);
    expect(linesTouched(view.state, 0, 7)).toBe(false);

    // Selecting across heading, emphasis, blockquote, and HR keeps everything concealed while read-only.
    view.dispatch({ selection: EditorSelection.single(0, doc.indexOf("\nBody")) });
    expect(lineTexts(view)[0]).toBe("Title");
    expect(lineTexts(view)[1]).toBe("bold and italic");
    expect(lineTexts(view)[2]).toBe("Quote");
    expect(view.contentDOM.querySelector("hr.cm-md-hr")).not.toBeNull();
    expect(view.state.doc.toString()).toBe(doc);

    // Copying a selection in read-only still copies the Markdown source.
    view.focus();
    const setData = vi.fn();
    const clearData = vi.fn();
    const event = new Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { clearData, setData } });
    view.contentDOM.dispatchEvent(event);
    expect(setData).toHaveBeenCalledWith("text/plain", doc.slice(0, doc.indexOf("\nBody")));

    // Unlocking via Compartment reveals the selection immediately with no selection or doc change.
    view.dispatch({ effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(false)) });
    expect(lineTexts(view)[0]).toBe("# Title");
    expect(lineTexts(view)[1]).toBe("**bold** and *italic*");
    expect(lineTexts(view)[2]).toBe("> Quote");
    expect(view.contentDOM.querySelector("hr.cm-md-hr")).toBeNull();

    // Locking again conceals immediately with no selection or doc change.
    view.dispatch({ effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(true)) });
    expect(lineTexts(view)[0]).toBe("Title");
    expect(lineTexts(view)[1]).toBe("bold and italic");
    expect(lineTexts(view)[2]).toBe("Quote");
    expect(view.contentDOM.querySelector("hr.cm-md-hr")).not.toBeNull();
  });

  it("renders bullet list markers as a bullet widget off-cursor and keeps ordered lists and code fences raw", () => {
    const doc = [
      "- dash item",
      "* star item",
      "+ plus item",
      "  - nested item",
      "> - quoted item",
      "1. ordered one",
      "2) ordered two",
      "```md",
      "- inside code",
      "```",
      "Tail",
    ].join("\n");
    const view = mountView(doc, doc.indexOf("Tail"));

    expect(lineTexts(view)).toEqual([
      "• dash item",
      "• star item",
      "• plus item",
      "  • nested item",
      "• quoted item",
      "1. ordered one",
      "2) ordered two",
      "```md",
      "- inside code",
      "```",
      "Tail",
    ]);
    expect(view.contentDOM.querySelectorAll(".cm-md-bullet")).toHaveLength(5);
    expect(view.state.doc.toString()).toBe(doc);

    // Touching a bullet marker reveals its raw character while other markers stay bullets.
    view.dispatch({ selection: EditorSelection.cursor(0) });
    expect(lineTexts(view)[0]).toBe("- dash item");
    expect(lineTexts(view)[1]).toBe("• star item");

    // Cursor on item text (not touching the marker) keeps the bullet widget.
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("dash")) });
    expect(lineTexts(view)[0]).toBe("• dash item");
  });
});
