import { history } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { yamlFrontmatter } from "@codemirror/lang-yaml";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { editorCodeFrames } from "./editorCodeFrames";
import { matchCodeLanguage } from "./editorCodeLanguages";
import { fencePreviewPlugins } from "./fencePreviews";
import { livePreview } from "./livePreview";

let activeViews: EditorView[] = [];

afterEach(() => {
  for (const view of activeViews) {
    view.destroy();
  }
  activeViews = [];
  document.body.innerHTML = "";
  Reflect.deleteProperty(navigator, "clipboard");
});

function mountView(
  doc: string,
  selection = 0,
  extensions: readonly Extension[] = [livePreview()],
): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(selection),
    extensions: [
      history(),
      yamlFrontmatter({
        content: markdown({ base: markdownLanguage, codeLanguages: matchCodeLanguage }),
      }),
      ...extensions,
    ],
  });
  const view = new EditorView({ state, parent });
  activeViews.push(view);
  ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
  view.dispatch({});
  return view;
}

function lines(view: EditorView): HTMLElement[] {
  return Array.from(view.contentDOM.querySelectorAll<HTMLElement>(".cm-line"));
}

function stubClipboard(): ReturnType<typeof vi.fn> {
  const writeText = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  return writeText;
}

const JS_DOC = "Intro\n```js\nconst a = 1;\nconst b = 2;\n```\nOutro";

describe("editorCodeFrames", () => {
  it("frames a ```js fence with a js label and Copy copies only the body", async () => {
    const writeText = stubClipboard();
    const view = mountView(JS_DOC);

    const label = view.contentDOM.querySelector(".cm-md-codeblock-language");
    expect(label?.textContent).toBe("js");

    const copy = view.contentDOM.querySelector<HTMLButtonElement>("button.cm-md-codeblock-copy");
    expect(copy).not.toBeNull();
    expect(copy?.getAttribute("aria-label")).toBe("Copy code");
    copy?.click();
    expect(writeText).toHaveBeenCalledWith("const a = 1;\nconst b = 2;");
    await vi.waitFor(() => expect(copy?.getAttribute("aria-label")).toBe("Copied"));
    // Copying never moves the selection into the fence or edits the document.
    expect(view.state.selection.main.head).toBe(0);
    expect(view.state.doc.toString()).toBe(JS_DOC);
  });

  it("conceals both fence lines off-cursor and keeps the frame on every fence line", () => {
    const view = mountView(JS_DOC);
    const rendered = lines(view);
    expect(rendered.map((line) => line.textContent)).toEqual([
      "Intro",
      "jsCopy",
      "const a = 1;",
      "const b = 2;",
      "",
      "Outro",
    ]);
    expect(rendered[0].classList.contains("cm-md-codeblock")).toBe(false);
    expect(rendered[1].classList.contains("cm-md-codeblock-begin")).toBe(true);
    expect(rendered[4].classList.contains("cm-md-codeblock-end")).toBe(true);
    for (const line of rendered.slice(1, 5)) {
      expect(line.classList.contains("cm-md-codeblock")).toBe(true);
    }
    expect(rendered[5].classList.contains("cm-md-codeblock")).toBe(false);
  });

  it("reveals both fence lines while the cursor is inside, keeping the frame", () => {
    const view = mountView(JS_DOC, JS_DOC.indexOf("const b"));
    const rendered = lines(view);
    expect(rendered.map((line) => line.textContent)).toEqual([
      "Intro",
      "```js",
      "const a = 1;",
      "const b = 2;",
      "```",
      "Outro",
    ]);
    expect(view.contentDOM.querySelector(".cm-md-codeblock-header")).toBeNull();
    expect(rendered[1].classList.contains("cm-md-codeblock-begin")).toBe(true);
    expect(rendered[4].classList.contains("cm-md-codeblock-end")).toBe(true);

    view.dispatch({ selection: EditorSelection.cursor(0) });
    expect(lines(view)[1].textContent).toBe("jsCopy");
    expect(lines(view)[4].textContent).toBe("");
  });

  it("reveals the fence when the cursor sits on the closing fence line", () => {
    const view = mountView(JS_DOC, JS_DOC.lastIndexOf("```") + 3);
    expect(lines(view)[1].textContent).toBe("```js");
    expect(lines(view)[4].textContent).toBe("```");
  });

  it("frames a fence without an info string with an empty label", () => {
    const writeText = stubClipboard();
    const view = mountView("Intro\n~~~\nplain\n~~~\n");
    expect(view.contentDOM.querySelector(".cm-md-codeblock-language")?.textContent).toBe("");
    view.contentDOM.querySelector<HTMLButtonElement>("button.cm-md-codeblock-copy")?.click();
    expect(writeText).toHaveBeenCalledWith("plain");
  });

  it("copies the body of a blockquoted fence without the quote prefixes", () => {
    const writeText = stubClipboard();
    const view = mountView("Intro\n\n> ```py\n> x = 1\n> y = 2\n> ```\n");
    expect(view.contentDOM.querySelector(".cm-md-codeblock-language")?.textContent).toBe("py");
    view.contentDOM.querySelector<HTMLButtonElement>("button.cm-md-codeblock-copy")?.click();
    expect(writeText).toHaveBeenCalledWith("x = 1\ny = 2");
  });

  it("leaves an unclosed fence as plain source", () => {
    const view = mountView("Intro\n```js\nconst a = 1;\n");
    expect(view.contentDOM.querySelector(".cm-md-codeblock")).toBeNull();
    expect(lines(view)[1].textContent).toBe("```js");
  });

  it("does not frame built-in live-preview plugin fences", () => {
    const view = mountView(
      "Intro\n```kanban\n## Todo\n```\n\n```mermaid\ngraph TD\n```\n\n```query\nfrom notes\n```\n",
    );
    expect(view.contentDOM.querySelector(".cm-md-codeblock")).toBeNull();
    expect(view.contentDOM.querySelector(".cm-md-codeblock-header")).toBeNull();
  });

  it("does not frame fences claimed by user plugins in the live-preview plugin facet", () => {
    const view = mountView(
      "Intro\n```chart\na,b\n```\n\n```Graph\nx\n```\n\n```ts\nlet c;\n```\n",
      0,
      [
        livePreview(),
        fencePreviewPlugins.of([
          {
            language: "chart",
            aliases: ["graph"],
            surfaces: ["live-preview"],
            capabilities: ["source"],
          },
        ]),
      ],
    );
    const labels = Array.from(
      view.contentDOM.querySelectorAll(".cm-md-codeblock-language"),
      (label) => label.textContent,
    );
    expect(labels).toEqual(["ts"]);
  });

  it("leaves YAML frontmatter untouched", () => {
    const view = mountView("---\ntitle: x\n---\nBody\n", 0, [editorCodeFrames]);
    expect(view.contentDOM.querySelector(".cm-md-codeblock")).toBeNull();
    expect(lines(view).map((line) => line.textContent)).toEqual([
      "---",
      "title: x",
      "---",
      "Body",
      "",
    ]);
  });
});
