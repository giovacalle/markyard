import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { yamlFrontmatter } from "@codemirror/lang-yaml";
import { ensureSyntaxTree } from "@codemirror/language";
import { Compartment, EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { concealMarkup } from "./concealMarkup";
import { adoptUserSheet, getCustomCssSheet, setCustomCss } from "./customCss";
import { matchCodeLanguage } from "./editorCodeLanguages";
import { editorMath, hasMath, inlineMathDecorations, type KatexRenderer } from "./editorMath";
import { lazyModule } from "./lazyModule";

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
  options: {
    loader?: ReturnType<typeof lazyModule<KatexRenderer>>;
    extraExtensions?: readonly Extension[];
    inShadow?: boolean;
  } = {},
): { view: EditorView; shadow: ShadowRoot | null } {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const shadow = options.inShadow ? host.attachShadow({ mode: "open" }) : null;
  const state = EditorState.create({
    doc,
    selection: typeof selection === "number" ? EditorSelection.cursor(selection) : selection,
    extensions: [
      yamlFrontmatter({
        content: markdown({ base: markdownLanguage, codeLanguages: matchCodeLanguage }),
      }),
      concealMarkup,
      editorMath(options.loader ? { loader: options.loader } : undefined),
      ...(options.extraExtensions ?? []),
    ],
  });
  const view = new EditorView({
    state,
    parent: shadow ?? host,
    root: shadow ?? document,
  });
  activeViews.push(view);
  ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
  view.dispatch({});
  return { view, shadow };
}

function lineTexts(view: EditorView): string[] {
  return Array.from(view.contentDOM.querySelectorAll(".cm-line")).map(
    (line) => line.textContent ?? "",
  );
}

describe("hasMath", () => {
  it("detects inline and block math while ignoring prices, escaped dollars, code, and frontmatter", () => {
    expect(hasMath("Euler: $e^{i\\pi}+1=0$")).toBe(true);
    expect(hasMath("$$\n\\int_0^1 x\\,dx\n$$")).toBe(true);
    expect(hasMath("$$E = mc^2$$")).toBe(true);
    expect(hasMath("Inline $$a + b$$ end")).toBe(true);
    expect(hasMath("Single char $x$ ok")).toBe(true);

    expect(hasMath("Plain paragraph without math")).toBe(false);
    expect(hasMath("It costs $5 and $10.")).toBe(false);
    expect(hasMath("Price range $5-$10 or ($5/$10)")).toBe(false);
    expect(hasMath("Escaped \\$x^2\\$ is not math")).toBe(false);
    expect(hasMath("No math, `$code$` only.")).toBe(false);
    expect(hasMath("```js\nconst a = '$x^2$';\n```")).toBe(false);
    expect(hasMath("~~~\n$$\nx^2\n$$\n~~~")).toBe(false);
    expect(hasMath("---\nprice: $x^2$\n---\nBody only")).toBe(false);
    expect(hasMath("$$\n\n$$")).toBe(false);
  });
});

describe("editorMath", () => {
  it("renders $x^2$ as KaTeX off-cursor and shows the source when the cursor enters", async () => {
    const doc = "Intro\nValue $x^2$ done";
    const { view } = mountView(doc, 0);

    await waitFor(() => {
      expect(view.contentDOM.querySelector(".cm-md-math-inline .katex")).not.toBeNull();
    });
    expect(view.contentDOM.querySelector(".cm-md-math-error")).toBeNull();

    // Moving the cursor inside `$x^2$` reveals the Markdown source.
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("x^2")) });
    expect(view.contentDOM.querySelector(".cm-md-math-inline .katex")).toBeNull();
    expect(lineTexts(view)[1]).toBe("Value $x^2$ done");

    // Moving the cursor back outside re-renders KaTeX.
    view.dispatch({ selection: EditorSelection.cursor(0) });
    expect(view.contentDOM.querySelector(".cm-md-math-inline .katex")).not.toBeNull();
  });

  it("renders inline $$...$$ on a text line and reveals on cursor", async () => {
    const doc = "Intro\nFormula $$a + b$$ end";
    const { view } = mountView(doc, 0);

    await waitFor(() => {
      expect(view.contentDOM.querySelector(".cm-md-math-inline .katex")).not.toBeNull();
    });

    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("a + b")) });
    expect(view.contentDOM.querySelector(".cm-md-math-inline .katex")).toBeNull();
    expect(lineTexts(view)[1]).toBe("Formula $$a + b$$ end");
  });

  it("renders multi-line and single-line block $$...$$ math with .katex-display and reveals on cursor", async () => {
    const doc = "Intro\n\n$$\n\\int_0^1 x\\,dx\n$$\n\n$$E = mc^2$$\n\nTail";
    const { view } = mountView(doc, 0);

    await waitFor(() => {
      expect(view.contentDOM.querySelectorAll(".cm-md-math-block .katex-display")).toHaveLength(2);
    });

    // Cursor inside the multi-line block reveals its source while the second block stays rendered.
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("\\int_0^1")) });
    expect(view.contentDOM.querySelectorAll(".cm-md-math-block .katex-display")).toHaveLength(1);
    expect(view.contentDOM.textContent).toContain("\\int_0^1 x\\,dx");

    // Cursor on the single-line block reveals it while the multi-line block re-renders.
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("E = mc^2")) });
    expect(view.contentDOM.querySelectorAll(".cm-md-math-block .katex-display")).toHaveLength(1);
    expect(view.contentDOM.textContent).toContain("$$E = mc^2$$");

    // Cursor at tail renders both blocks again.
    view.dispatch({ selection: EditorSelection.cursor(doc.length) });
    expect(view.contentDOM.querySelectorAll(".cm-md-math-block .katex-display")).toHaveLength(2);
  });

  it("shows the source with cm-md-math-error and a title when KaTeX fails to parse", async () => {
    const doc = "Intro\nBad inline $\\frac{1$ end\n\n$$\n\\frac{1\n$$";
    const { view } = mountView(doc, 0);

    await waitFor(() => {
      expect(view.contentDOM.querySelectorAll(".cm-md-math-error")).toHaveLength(2);
    });

    const errors = Array.from(view.contentDOM.querySelectorAll<HTMLElement>(".cm-md-math-error"));
    expect(errors[0].textContent).toBe("$\\frac{1$");
    expect(errors[0].title.length).toBeGreaterThan(0);
    expect(errors[1].textContent).toBe("$$\n\\frac{1\n$$");
    expect(errors[1].title.length).toBeGreaterThan(0);
  });

  it("does not invoke the lazy KaTeX loader for documents without math", () => {
    const importer = vi.fn<() => Promise<KatexRenderer>>();
    const loader = lazyModule(importer);
    const doc = [
      "---",
      "price: $x^2$",
      "---",
      "",
      "It costs $5 and $10, or $5-$10.",
      "Escaped \\$x^2\\$ and `$code$`.",
      "",
      "```js",
      "const eq = '$x^2$';",
      "```",
    ].join("\n");

    const { view } = mountView(doc, 0, { loader });

    expect(importer).not.toHaveBeenCalled();
    expect(view.contentDOM.querySelector(".cm-md-math")).toBeNull();
  });

  it("loads KaTeX when math is typed into an initially plain note and ignores adjacent prices", async () => {
    const importer = vi.fn<() => Promise<KatexRenderer>>(async () => ({
      render(source, element) {
        const span = document.createElement("span");
        span.className = "katex";
        span.textContent = `rendered:${source}`;
        element.replaceChildren(span);
      },
    }));
    const loader = lazyModule(importer);
    const { view } = mountView("Plain note", 0, { loader });
    expect(importer).not.toHaveBeenCalled();

    // Insert a price alongside an inline math expression, with the cursor back at 0.
    view.dispatch({
      changes: { from: 10, insert: "\nIt costs $5 and $x^2$." },
      selection: EditorSelection.cursor(0),
    });

    await waitFor(() => {
      expect(view.contentDOM.querySelector(".cm-md-math-inline .katex")?.textContent).toBe(
        "rendered:x^2",
      );
    });
    expect(importer).toHaveBeenCalledTimes(1);
    expect(lineTexts(view)[1]).toContain("It costs $5 and ");
  });

  it("preserves LaTeX asterisks and underscores inside inline math alongside concealMarkup", async () => {
    const doc = "Intro\nProduct $a * b * c$ and $x_1 + x_2$";
    const { view } = mountView(doc, 0);

    await waitFor(() => {
      expect(view.contentDOM.querySelectorAll(".cm-md-math-inline .katex")).toHaveLength(2);
    });
  });

  it("shows the source while KaTeX is loading and re-decorates once the loader resolves", async () => {
    let resolveLoader!: (renderer: KatexRenderer) => void;
    const importer = vi.fn(
      () =>
        new Promise<KatexRenderer>((resolve) => {
          resolveLoader = resolve;
        }),
    );
    const loader = lazyModule(importer);
    const doc = "Intro\nInline $x^2$";
    const { view } = mountView(doc, 0, { loader });

    expect(importer).toHaveBeenCalledTimes(1);
    const pending = view.contentDOM.querySelector(".cm-md-math-inline");
    expect(pending).not.toBeNull();
    expect(pending?.textContent).toBe("$x^2$");
    expect(view.contentDOM.querySelector(".katex")).toBeNull();

    resolveLoader({
      render(source, element) {
        const span = document.createElement("span");
        span.className = "katex";
        span.textContent = `rendered:${source}`;
        element.replaceChildren(span);
      },
    });

    await waitFor(() => {
      expect(view.contentDOM.querySelector(".cm-md-math-inline .katex")?.textContent).toBe(
        "rendered:x^2",
      );
    });
  });

  it("adopts the KaTeX sheet in a shadow root while keeping the user custom CSS sheet last", async () => {
    setCustomCss(".cm-editor .cm-md-math { color: red; }");
    const userSheet = getCustomCssSheet();
    expect(userSheet).not.toBeNull();

    const doc = "Intro\nFormula $x^2$";
    const { view, shadow } = mountView(doc, 0, { inShadow: true });
    expect(shadow).not.toBeNull();
    adoptUserSheet(shadow!);

    await waitFor(() => {
      expect(view.contentDOM.querySelector(".cm-md-math-inline .katex")).not.toBeNull();
    });

    const sheets = shadow!.adoptedStyleSheets;
    expect(sheets.at(-1)).toBe(userSheet);
    const katexSheet = sheets.find(
      (sheet) =>
        sheet !== userSheet &&
        Array.from(sheet.cssRules).some((rule) => rule.cssText.includes(".katex")),
    );
    expect(katexSheet).toBeDefined();
    const hasFontFace = Array.from(katexSheet!.cssRules).some((rule) =>
      rule.cssText.startsWith("@font-face"),
    );
    expect(hasFontFace).toBe(false);
  });

  it("reveals math when a secondary multi-cursor range touches it", async () => {
    const doc = "Intro\nFirst $a$ and second $b$";
    const { view } = mountView(
      doc,
      EditorSelection.create([
        EditorSelection.cursor(0),
        EditorSelection.cursor(doc.indexOf("$b$") + 1),
      ]),
      { extraExtensions: [EditorState.allowMultipleSelections.of(true)] },
    );

    await waitFor(() => {
      expect(view.contentDOM.querySelectorAll(".cm-md-math-inline .katex")).toHaveLength(1);
    });
    expect(lineTexts(view)[1]).toContain("$b$");
  });

  it("restricts inline math decorations to the given visible ranges and handles a >64 KB document", () => {
    const filler = "Plain prose line without any math expressions at all.\n".repeat(1400);
    const doc = `${filler}Near end $x^2$\n\n$$\ny^2\n$$\n`;
    expect(doc.length).toBeGreaterThan(64 * 1024);

    const state = EditorState.create({
      doc,
      selection: EditorSelection.cursor(0),
      extensions: [
        yamlFrontmatter({
          content: markdown({ base: markdownLanguage, codeLanguages: matchCodeLanguage }),
        }),
        editorMath(),
      ],
    });
    const early = inlineMathDecorations(state, [{ from: 0, to: 200 }]);
    expect(early.size).toBe(0);

    const lateStart = doc.indexOf("Near end");
    const late = inlineMathDecorations(state, [{ from: lateStart, to: doc.length }]);
    expect(late.size).toBe(1);
  });

  it("keeps inline and block math concealed at the cursor in read-only and toggles immediately via Compartment", async () => {
    const readOnlyCompartment = new Compartment();
    const doc = "Inline $x^2$\n\n$$\ny^2\n$$\nTail";
    const { view } = mountView(doc, doc.indexOf("x^2"), {
      extraExtensions: [readOnlyCompartment.of(EditorState.readOnly.of(false))],
    });

    await waitFor(() => {
      expect(view.contentDOM.querySelector(".cm-md-math-block .katex")).not.toBeNull();
    });
    // Editable with cursor inside `$x^2$`: inline source is revealed.
    expect(view.contentDOM.querySelector(".cm-md-math-inline")).toBeNull();
    expect(lineTexts(view)[0]).toBe("Inline $x^2$");

    // Locking via Compartment with no selection or doc change conceals inline math at once.
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(true)),
    });
    expect(view.contentDOM.querySelector(".cm-md-math-inline .katex")).not.toBeNull();

    // Moving cursor into block math while read-only keeps block math concealed.
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("y^2")) });
    expect(view.contentDOM.querySelector(".cm-md-math-block .katex")).not.toBeNull();

    // Unlocking via Compartment with cursor inside block math reveals block math at once.
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(false)),
    });
    expect(view.contentDOM.querySelector(".cm-md-math-block")).toBeNull();

    // Locking again conceals block math at once with no selection or doc change.
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(true)),
    });
    expect(view.contentDOM.querySelector(".cm-md-math-block .katex")).not.toBeNull();
  });
});
