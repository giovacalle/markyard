import { readFileSync } from "node:fs";
import path from "node:path";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { App } from "./App";
import { AttachmentsPanel } from "./components/AttachmentsView";
import { Editor } from "./components/Editor";
import { SettingsDialog } from "./components/SettingsDialog";
import { TasksPanel } from "./components/TasksView";
import { setCustomCss } from "./customCss";
import { PkmContext, type PkmApi } from "./pkm";
import type { VaultDocument } from "./vaultDocuments";

const DOCUMENTED_VARIABLES = [
  "--markyard-font-ui",
  "--markyard-font-text",
  "--markyard-font-mono",
  "--markyard-text-size",
  "--markyard-line-height",
  "--markyard-text-width",
  "--markyard-accent",
  "--markyard-stage-inset",
  "--markyard-stage-radius",
] as const;

const DOCUMENTED_REGIONS = [
  "sidebar",
  "note-header",
  "editor",
  "info-drawer",
  "tasks",
  "attachments",
  "palette",
  "settings",
] as const;

/**
 * Every `cm-md-*` class the app sources name, minus layout-only wrappers. `prefixes` are the ones
 * completed at run time, such as `cm-md-h${level}`.
 */
function editorClassesInSources(): { names: string[]; prefixes: string[] } {
  const sources = import.meta.glob<string>(["./**/*.{ts,tsx}", "!./**/*.test.{ts,tsx}"], {
    query: "?raw",
    eager: true,
    import: "default",
  });
  const text = Object.values(sources).join("\n");
  const collect = (pattern: RegExp) => [
    ...new Set(Array.from(text.matchAll(pattern), (match) => match[1])),
  ];
  return {
    names: collect(/\b(cm-md-[a-z0-9-]*[a-z0-9])(?![a-z0-9-]|\$\{)/g).filter(
      (name) => !name.endsWith("-slot"),
    ),
    prefixes: collect(/\b(cm-md-[a-z0-9-]+)\$\{/g),
  };
}

const RAW_SOURCES = import.meta.glob<string>(
  [
    "./App.tsx",
    "./components/Editor.tsx",
    "./components/DocumentView.tsx",
    "./components/InfoDrawer.tsx",
    "./components/TasksView.tsx",
    "./components/AttachmentsView.tsx",
    "./components/CommandPalette.tsx",
    "./components/SettingsDialog.tsx",
  ],
  { query: "?raw", eager: true, import: "default" },
);

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function readRepoDoc(relativePath: string): string {
  return readFileSync(path.join(REPO_ROOT, relativePath), "utf8");
}

function sourceOf(key: string): string {
  if (key === "./index.css") {
    return readRepoDoc("web/src/index.css");
  }
  const text = RAW_SOURCES[key];
  if (text === undefined || text.length === 0) {
    throw new Error(`Missing raw source for ${key}`);
  }
  return text;
}

function extractCssBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (match === null) {
    throw new Error(`CSS block not found for selector: ${selector}`);
  }
  return match[1];
}

function shadowCssText(shadowRoot: ShadowRoot | null): string {
  if (shadowRoot === null) {
    return "";
  }
  const sheetText = Array.from(shadowRoot.adoptedStyleSheets)
    .map((sheet) =>
      Array.from(sheet.cssRules)
        .map((rule) => rule.cssText)
        .join("\n"),
    )
    .join("\n");
  const tagText = Array.from(shadowRoot.querySelectorAll("style"))
    .map((el) => el.textContent ?? "")
    .join("\n");
  return `${sheetText}\n${tagText}`;
}

async function mountEditorAndSettle(
  initialText: string,
  cursorNeedle: string,
): Promise<{ shadow: ShadowRoot; view: EditorView }> {
  const pkm: PkmApi = {
    notes: [
      { id: "doc-id", name: "Contract.md", folderId: "root-id", path: [], modifiedTime: MODIFIED },
      { id: "other-id", name: "Other.md", folderId: "root-id", path: [], modifiedTime: MODIFIED },
    ],
    currentFileId: "doc-id",
    vaultPinned: false,
    openNote: vi.fn(),
    createNote: vi.fn(),
    loadTemplates: async () => [],
  };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <PkmContext.Provider value={pkm}>
        <Editor initialText={initialText} onChange={vi.fn()} />
      </PkmContext.Provider>
    </QueryClientProvider>,
  );

  const host = screen.getByTestId("editor-host");
  const view = await waitFor(() => {
    const textbox = host.shadowRoot?.querySelector<HTMLElement>(
      '[role="textbox"][aria-label="Note text"]',
    );
    const found = textbox ? EditorView.findFromDOM(textbox) : null;
    if (found === null) {
      throw new Error("EditorView not mounted");
    }
    return found;
  });

  act(() => {
    ensureSyntaxTree(view.state, view.state.doc.length, 5000);
    const pos = view.state.doc.toString().indexOf(cursorNeedle);
    if (pos >= 0) {
      view.dispatch({ selection: EditorSelection.cursor(pos) });
    } else {
      view.dispatch({});
    }
  });

  return { shadow: host.shadowRoot!, view };
}

function findTextElement(container: Element, needle: string): HTMLElement {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node.textContent?.includes(needle) && node.parentElement !== null) {
      return node.parentElement;
    }
  }
  throw new Error(`Text "${needle}" not found inside ${container.className}`);
}

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  server.resetHandlers();
  history.replaceState(null, "", "/");
  vi.restoreAllMocks();
});

afterAll(() => {
  server.close();
});

const MODIFIED = "2026-11-26T10:00:00.000Z";

function openNote(
  text = "# Contract\n\nBody text with [link](https://example.com) and [[Other]].\n",
) {
  history.replaceState(null, "", "/?file=doc-id");
  server.use(
    http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
    http.get("/api/root", () =>
      HttpResponse.json({ id: "root-id", name: "Notes", kind: "folder", modifiedTime: MODIFIED }),
    ),
    http.get("/api/folders/:id/children", () =>
      HttpResponse.json({
        nodes: [
          { id: "doc-id", name: "contract.md", kind: "markdown", modifiedTime: MODIFIED },
          { id: "other-id", name: "Other.md", kind: "markdown", modifiedTime: MODIFIED },
        ],
      }),
    ),
    http.get("/api/changes/start-token", () => HttpResponse.json({ token: "tok-1" })),
    http.get(
      "/api/files/:id/content",
      () =>
        new HttpResponse(text, {
          status: 200,
          headers: { "Content-Type": "application/octet-stream", ETag: '"etag-1"' },
        }),
    ),
  );
  render(<App />);
  return screen.findByRole("region", { name: "Editor" });
}

describe("Custom CSS contract — editor classes and specificity (#213)", () => {
  it("user CSS on .cm-md-h1 beats the editor theme", async () => {
    const { shadow } = await mountEditorAndSettle("# Heading 1\n\nBody line", "Body line");

    const h1Line = shadow.querySelector<HTMLElement>(".cm-md-h1");
    expect(h1Line).not.toBeNull();
    expect(h1Line).toHaveClass("cm-md-heading");

    setCustomCss(".cm-editor .cm-md-h1 { color: rgb(255, 0, 0); font-size: 32px; }");

    const textEl = findTextElement(h1Line!, "Heading 1");
    expect(getComputedStyle(h1Line!).color).toBe("rgb(255, 0, 0)");
    expect(getComputedStyle(h1Line!).fontSize).toBe("32px");
    expect(getComputedStyle(textEl).color).toBe("rgb(255, 0, 0)");
    expect(getComputedStyle(textEl).fontSize).toBe("32px");
  });

  it("emits every documented .cm-md-* class and lets .cm-editor .cm-md-* user rules beat the editor theme", async () => {
    const doc = [
      "# H1",
      "## H2",
      "### H3",
      "#### H4",
      "##### H5",
      "###### H6",
      "> Plain quote",
      "---",
      "See [Ext](https://example.com) and [[Other]] and [[Missing]].",
      "- [ ] Task item",
      "Inline math $x^2$ and <span>raw</span>",
      "$$",
      "y = mx + b",
      "$$",
      "| Col A | Col B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "```js",
      "const n = 1;",
      "```",
      "Text with footnote[^fn].",
      "[^fn]: Footnote body",
      "Cursor anchor",
    ].join("\n");

    const { shadow } = await mountEditorAndSettle(doc, "Cursor anchor");

    for (const selector of [
      ".cm-md-heading",
      ".cm-md-h1",
      ".cm-md-h2",
      ".cm-md-h3",
      ".cm-md-h4",
      ".cm-md-h5",
      ".cm-md-h6",
      ".cm-md-blockquote",
      ".cm-md-hr",
      ".cm-md-link",
      ".cm-md-wikilink",
      ".cm-md-wikilink-unresolved",
      ".cm-md-task",
      ".cm-md-math",
      ".cm-md-math-inline",
      ".cm-md-math-block",
      ".cm-md-table-wrap",
      ".cm-md-table",
      ".cm-md-codeblock",
      ".cm-md-codeblock-begin",
      ".cm-md-codeblock-end",
      ".cm-md-codeblock-header",
      ".cm-md-codeblock-language",
      ".cm-md-codeblock-copy",
      ".cm-md-footnote-ref",
      ".cm-md-footnote-def",
      ".cm-md-footnote-backref",
      ".cm-md-html",
    ]) {
      expect(shadow.querySelector(selector), `Editor must render ${selector}`).not.toBeNull();
    }

    setCustomCss(
      [
        ".cm-editor .cm-md-blockquote { border-left-color: rgb(11, 22, 33); color: rgb(12, 23, 34); }",
        ".cm-editor .cm-md-hr { border-top-color: rgb(21, 32, 43); }",
        ".cm-editor .cm-md-link { color: rgb(31, 42, 53); }",
        ".cm-editor .cm-md-wikilink { color: rgb(41, 52, 63); }",
        ".cm-editor .cm-md-wikilink-unresolved { color: rgb(51, 62, 73); }",
        ".cm-editor .cm-md-task { accent-color: rgb(71, 82, 93); }",
        ".cm-editor .cm-md-math { color: rgb(81, 92, 103); }",
        ".cm-editor .cm-md-table { border-color: rgb(121, 132, 143); }",
        ".cm-editor .cm-md-table th { background-color: rgb(131, 142, 153); }",
        ".cm-editor .cm-md-codeblock { background-color: rgb(141, 152, 163); }",
        ".cm-editor .cm-md-codeblock-header { color: rgb(151, 162, 173); }",
        ".cm-editor .cm-md-footnote-ref { color: rgb(161, 172, 183); }",
        ".cm-editor .cm-md-footnote-def { border-left-color: rgb(171, 182, 193); }",
        ".cm-editor .cm-md-html { color: rgb(181, 192, 203); }",
      ].join("\n"),
    );

    const quoteLine = shadow.querySelector<HTMLElement>(".cm-md-blockquote")!;
    expect(getComputedStyle(quoteLine).borderLeftColor).toBe("rgb(11, 22, 33)");
    expect(getComputedStyle(findTextElement(quoteLine, "Plain quote")).color).toBe(
      "rgb(12, 23, 34)",
    );
    expect(getComputedStyle(shadow.querySelector<HTMLElement>(".cm-md-hr")!).borderTopColor).toBe(
      "rgb(21, 32, 43)",
    );
    expect(getComputedStyle(shadow.querySelector<HTMLElement>("a.cm-md-link")!).color).toBe(
      "rgb(31, 42, 53)",
    );
    expect(
      getComputedStyle(
        shadow.querySelector<HTMLElement>(".cm-md-wikilink:not(.cm-md-wikilink-unresolved)")!,
      ).color,
    ).toBe("rgb(41, 52, 63)");
    expect(
      getComputedStyle(shadow.querySelector<HTMLElement>(".cm-md-wikilink-unresolved")!).color,
    ).toBe("rgb(51, 62, 73)");
    expect(
      getComputedStyle(shadow.querySelector<HTMLElement>(".cm-md-task")!).getPropertyValue(
        "accent-color",
      ),
    ).toBe("rgb(71, 82, 93)");
    expect(getComputedStyle(shadow.querySelector<HTMLElement>(".cm-md-math")!).color).toBe(
      "rgb(81, 92, 103)",
    );
    expect(getComputedStyle(shadow.querySelector<HTMLElement>(".cm-md-table")!).borderColor).toBe(
      "rgb(121, 132, 143)",
    );
    expect(
      getComputedStyle(shadow.querySelector<HTMLElement>(".cm-md-table th")!).backgroundColor,
    ).toBe("rgb(131, 142, 153)");
    expect(
      getComputedStyle(shadow.querySelector<HTMLElement>(".cm-md-codeblock")!).backgroundColor,
    ).toBe("rgb(141, 152, 163)");
    expect(
      getComputedStyle(shadow.querySelector<HTMLElement>(".cm-md-codeblock-header")!).color,
    ).toBe("rgb(151, 162, 173)");
    expect(getComputedStyle(shadow.querySelector<HTMLElement>(".cm-md-footnote-ref")!).color).toBe(
      "rgb(161, 172, 183)",
    );
    expect(
      getComputedStyle(shadow.querySelector<HTMLElement>(".cm-md-footnote-def")!).borderLeftColor,
    ).toBe("rgb(171, 182, 193)");
    expect(getComputedStyle(shadow.querySelector<HTMLElement>(".cm-md-html")!).color).toBe(
      "rgb(181, 192, 203)",
    );
  });

  it("emits every callout and bookmark .cm-md-* class and lets .cm-editor .cm-md-* user rules win", async () => {
    server.use(
      http.get("/api/link-preview", () =>
        HttpResponse.json({
          url: "https://bookmark.example/article",
          finalUrl: "https://bookmark.example/article",
          hostname: "bookmark.example",
          title: "Bookmark Article",
          description: "Card summary",
          siteName: "bookmark.example",
        }),
      ),
    );

    const doc = [
      "Intro",
      "",
      "https://bookmark.example/article",
      "",
      "> [!note] Note title",
      "> Body",
      "",
      "> [!tip] Tip",
      "",
      "> [!important] Important",
      "",
      "> [!warning] Warning",
      "",
      "> [!caution] Caution",
      "",
      "Cursor anchor",
    ].join("\n");

    const { shadow } = await mountEditorAndSettle(doc, "Cursor anchor");

    await waitFor(() => {
      expect(shadow.querySelector(".cm-md-bookmark")).not.toBeNull();
    });

    for (const selector of [
      ".cm-md-bookmark",
      ".cm-md-callout",
      ".cm-md-callout-note",
      ".cm-md-callout-tip",
      ".cm-md-callout-important",
      ".cm-md-callout-warning",
      ".cm-md-callout-caution",
      ".cm-md-callout-title",
    ]) {
      expect(shadow.querySelector(selector), `Editor must render ${selector}`).not.toBeNull();
    }

    setCustomCss(
      [
        ".cm-editor .cm-md-bookmark { background-color: rgb(61, 72, 83); }",
        ".cm-editor .cm-md-callout { background-color: rgb(91, 102, 113); }",
        ".cm-editor .cm-md-callout-note { border-left-color: rgb(101, 112, 123); }",
        ".cm-editor .cm-md-callout-title { color: rgb(111, 122, 133); }",
      ].join("\n"),
    );

    expect(
      getComputedStyle(shadow.querySelector<HTMLElement>(".cm-md-bookmark")!).backgroundColor,
    ).toBe("rgb(61, 72, 83)");
    const noteCallout = shadow.querySelector<HTMLElement>(".cm-md-callout-note")!;
    expect(getComputedStyle(noteCallout).backgroundColor).toBe("rgb(91, 102, 113)");
    expect(getComputedStyle(noteCallout).borderLeftColor).toBe("rgb(101, 112, 123)");
    expect(getComputedStyle(shadow.querySelector<HTMLElement>(".cm-md-callout-title")!).color).toBe(
      "rgb(111, 122, 133)",
    );
  });
});

describe("Custom CSS contract — source surface (C1a, C6, C7, C10)", () => {
  it("reads every documented --markyard-* variable without defining any on :root or components", () => {
    const scannedEntries: [string, string][] = [
      ["./index.css", sourceOf("./index.css")],
      ...Object.entries(RAW_SOURCES),
    ];
    for (const [file, content] of scannedEntries) {
      expect(content.length, `${file} must be non-empty`).toBeGreaterThan(0);
    }

    const css = sourceOf("./index.css");
    expect(extractCssBlock(css, "html")).toContain("var(--markyard-font-ui");
    expect(extractCssBlock(css, ".inline-markdown a")).toContain("var(--markyard-accent");
    expect(extractCssBlock(css, ".inline-markdown code")).toContain("var(--markyard-font-mono");
    expect(css).not.toContain(".markdown-preview");

    const editor = sourceOf("./components/Editor.tsx");
    for (const variable of [
      "--markyard-font-text",
      "--markyard-font-mono",
      "--markyard-text-size",
      "--markyard-line-height",
      "--markyard-accent",
    ]) {
      expect(editor, `Editor.tsx must read ${variable}`).toContain(`var(${variable}`);
    }

    const textWidthReads =
      sourceOf("./components/DocumentView.tsx").match(/var\(--markyard-text-width\b/g) ?? [];
    expect(textWidthReads).toHaveLength(2);

    for (const [file, content] of scannedEntries) {
      expect(content, `${file} must leave --markyard-* unset`).not.toMatch(
        /--markyard-[a-z-]+\s*:/,
      );
    }
  });

  it("declares every documented data-region hook in its owning component", () => {
    expect(sourceOf("./App.tsx")).toContain('data-region="sidebar"');
    expect(sourceOf("./components/InfoDrawer.tsx")).toContain('data-region="info-drawer"');
    expect(sourceOf("./components/TasksView.tsx")).toContain('data-region="tasks"');
    expect(sourceOf("./components/AttachmentsView.tsx")).toContain('data-region="attachments"');
    expect(sourceOf("./components/CommandPalette.tsx")).toContain('data-region="palette"');
    expect(sourceOf("./components/SettingsDialog.tsx")).toContain('data-region="settings"');

    const documentView = sourceOf("./components/DocumentView.tsx");
    const noteHeaderMatches = documentView.match(/data-region="note-header"/g) ?? [];
    expect(noteHeaderMatches).toHaveLength(2);

    // The note view is always the editor: one fixed hook per branch, no preview/editor switch.
    expect(documentView.match(/data-region="editor"/g) ?? []).toHaveLength(2);
    expect(documentView).not.toContain('"preview"');
  });

  it("routes html UI font and inline-markdown tokens through the documented variables", () => {
    const css = sourceOf("./index.css");

    expect(extractCssBlock(css, ".inline-markdown a")).toContain("var(--markyard-accent");
    expect(extractCssBlock(css, ".inline-markdown code")).toContain("var(--markyard-font-mono");
    expect(css).toContain("var(--markyard-font-ui, var(--default-font-family, ui-sans-serif");
  });

  it("layers borderless layout rules after Tailwind utilities without !important and reads stage variables", () => {
    const css = sourceOf("./index.css");
    const tailwindImport = css.indexOf('@import "tailwindcss";');
    const layoutLayerDecl = css.indexOf("@layer markyard-layout;");
    const layoutLayerBlock = css.indexOf("@layer markyard-layout {");
    expect(tailwindImport).toBeGreaterThanOrEqual(0);
    expect(layoutLayerDecl).toBeGreaterThan(tailwindImport);
    expect(layoutLayerBlock).toBeGreaterThan(layoutLayerDecl);

    const layoutCss = css.slice(layoutLayerBlock);
    expect(layoutCss).toContain(':root[data-layout="borderless"]');
    expect(layoutCss).toContain("var(--markyard-stage-inset");
    expect(layoutCss).toContain("var(--markyard-stage-radius");
    expect(layoutCss).not.toContain("!important");
  });
});

describe("Custom CSS contract — rendered regions & nesting (C1b, C1c, C2)", () => {
  it("tags sidebar, editor document-column, note-header, info-drawer and palette with correct nesting", async () => {
    const editorSection = await openNote();
    await within(editorSection).findByRole("button", { name: "Document info" });

    // The editor region sits on the document-column div, not on the outer <section>.
    expect(editorSection).not.toHaveAttribute("data-region");
    const editorCol = document.querySelector<HTMLElement>('[data-region="editor"]');
    expect(editorCol).not.toBeNull();
    expect(editorCol?.tagName).toBe("DIV");
    expect(editorCol).toHaveAttribute("data-slot", "document-column");
    expect(document.querySelector('[data-region="preview"]')).toBeNull();

    // Sidebar and note-header exist.
    expect(document.querySelector('[data-region="sidebar"]')).not.toBeNull();
    const noteHeader = document.querySelector<HTMLElement>('[data-region="note-header"]');
    expect(noteHeader).not.toBeNull();
    expect(editorCol?.contains(noteHeader)).toBe(true);

    // Open Info drawer: sibling outside the editor region.
    fireEvent.click(screen.getByRole("button", { name: "Document info" }));
    const drawer = await screen.findByRole("complementary", { name: "Document info" });
    expect(drawer).toHaveAttribute("data-region", "info-drawer");
    expect(document.querySelector('[data-region="info-drawer"]')).toBe(drawer);
    expect(editorCol?.contains(drawer)).toBe(false);

    // Open Command Palette via Cmd+K.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    await waitFor(() => {
      expect(document.querySelector('[data-region="palette"]')).not.toBeNull();
    });
  });

  it("tags the not-loaded branch wrapper as the editor region and keeps note-header inside it", async () => {
    // The App always passes a leading control (sidebar toggle), so the not-loaded header renders.
    history.replaceState(null, "", "/?file=doc-id");
    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/root", () =>
        HttpResponse.json({ id: "root-id", name: "Notes", kind: "folder", modifiedTime: MODIFIED }),
      ),
      http.get("/api/folders/:id/children", () => HttpResponse.json({ nodes: [] })),
      http.get("/api/changes/start-token", () => HttpResponse.json({ token: "tok-1" })),
      http.get("/api/files/:id/content", () => new Promise<never>(() => {})),
    );

    render(<App />);

    const section = await screen.findByRole("region", { name: "Editor" });
    expect(section).not.toHaveAttribute("data-region");

    const status = await within(section).findByRole("status");
    expect(status).toHaveTextContent("Loading note…");

    const editorWrapper = document.querySelector<HTMLElement>('[data-region="editor"]');
    expect(editorWrapper).not.toBeNull();
    expect(editorWrapper?.contains(status)).toBe(true);

    const header = section.querySelector<HTMLElement>('[data-region="note-header"]');
    expect(header).not.toBeNull();
    expect(editorWrapper?.contains(header)).toBe(true);
  });

  const sampleDocs: VaultDocument[] = [
    {
      id: "d1",
      name: "Plan.md",
      path: [],
      folderId: "root-id",
      text: "- [ ] item\n",
      revision: "r1",
    },
  ];

  it("tags the Settings region when rendered", () => {
    render(
      <SettingsDialog
        open
        onClose={vi.fn()}
        vaultName="Notes"
        onChangeVault={vi.fn()}
        theme="system"
        onThemeChange={vi.fn()}
        vaultPinned={false}
        pendingSyncCount={0}
        onClearCache={vi.fn(async () => undefined)}
      />,
    );
    expect(document.querySelector('[data-region="settings"]')).not.toBeNull();
  });

  it("tags the Tasks region when rendered", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TasksPanel docs={sampleDocs} vaultPinned={false} onToggle={vi.fn()} onOpenNote={vi.fn()} />
      </QueryClientProvider>,
    );
    expect(document.querySelector('[data-region="tasks"]')).not.toBeNull();
  });

  it("tags the Attachments region when rendered", () => {
    server.use(http.get("/api/attachments", () => HttpResponse.json({ attachments: [] })));
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <AttachmentsPanel
          docs={sampleDocs}
          vaultPinned={false}
          offline={false}
          onOpenNote={vi.fn()}
        />
      </QueryClientProvider>,
    );
    expect(document.querySelector('[data-region="attachments"]')).not.toBeNull();
  });

  it("wires --markyard-font-text, --markyard-text-size and --markyard-line-height into the Editor shadow root", async () => {
    render(<Editor initialText={"# Heading\n\nBody text"} onChange={vi.fn()} />);

    const host = screen.getByTestId("editor-host");
    await waitFor(() => {
      expect(host.shadowRoot).not.toBeNull();
    });

    const cssText = shadowCssText(host.shadowRoot);
    expect(cssText).toContain("var(--markyard-font-text");
    expect(cssText).toContain("var(--markyard-text-size");
    expect(cssText).toContain("var(--markyard-line-height");
  });
});

describe("Custom CSS contract — documentation and ADR 0011 (#213)", () => {
  it("documents every variable, region, editor class, .dark mode, migration table, synced settings, ?nocss=1 and README link", () => {
    const doc = readRepoDoc("docs/custom-css.md");
    const readme = readRepoDoc("README.md");

    expect(readme).toContain("docs/custom-css.md");
    expect(readme).toContain("docs/adr/0011-editor-is-the-only-note-view.md");

    for (const variable of DOCUMENTED_VARIABLES) {
      expect(doc).toContain(variable);
    }
    for (const region of DOCUMENTED_REGIONS) {
      expect(doc).toContain(`[data-region="${region}"]`);
    }
    const documented = new Set(
      Array.from(
        doc.matchAll(/`(?:\.cm-editor )?\.(cm-md-[a-z0-9-]*[a-z0-9])/g),
        (match) => match[1],
      ),
    );
    const { names, prefixes } = editorClassesInSources();
    expect(names).toContain("cm-md-bullet");
    // Classes completed at run time: a new template needs its values listed here.
    const templated: Record<string, string[]> = {
      "cm-md-h": ["1", "2", "3", "4", "5", "6"],
      "cm-md-callout-": ["note", "tip", "important", "warning", "caution"],
    };
    expect(prefixes.sort()).toEqual(Object.keys(templated).sort());
    const expected = new Set([
      ...names,
      ...Object.entries(templated).flatMap(([prefix, values]) =>
        values.map((value) => prefix + value),
      ),
    ]);
    expect([...expected].filter((name) => !documented.has(name))).toEqual([]);
    expect([...documented].filter((name) => !expected.has(name))).toEqual([]);
    expect(doc).toContain(".cm-editor .cm-md-");
    expect(doc).toContain(".dark");
    expect(doc).toContain('data-layout="borderless"');
    expect(doc).toMatch(/Cloud State/);
    expect(doc).toMatch(/off on every device/);
    expect(doc).toContain("?nocss=1");
    expect(doc).toMatch(/^## Migrating from /m);
    expect(doc).toContain(".markdown-preview");
  });

  it("documents CodeMirror and KaTeX specificity limits without unqualified any-specificity claims", () => {
    const doc = readRepoDoc("docs/custom-css.md");

    expect(doc).toMatch(/CodeMirror/);
    expect(doc).toMatch(/KaTeX/);
    expect(doc).toMatch(/--cm-/);

    const paragraphs = doc.split(/\r?\n\r?\n/);
    for (const paragraph of paragraphs) {
      if (/any specificity/i.test(paragraph)) {
        expect(paragraph).toMatch(/CodeMirror/);
        expect(paragraph).toMatch(/layer/i);
      }
    }
  });

  it("documents exact editor/note-header and info-drawer nesting on dedicated lines", () => {
    const lines = readRepoDoc("docs/custom-css.md").split(/\r?\n/);

    expect(
      lines.some(
        (line) =>
          line.includes('data-region="editor"') &&
          line.includes("note-header") &&
          !line.includes("info-drawer") &&
          /(contain|inside)/i.test(line),
      ),
    ).toBe(true);

    expect(lines.some((line) => line.includes("info-drawer") && /outside/i.test(line))).toBe(true);

    for (const line of lines) {
      if (line.includes("info-drawer")) {
        expect(line).not.toMatch(/inside|contain/i);
      }
      expect(line).not.toMatch(/not nested/i);
    }
  });

  it("records ADR 0011 as accepted, amending ADRs 0006, 0008, 0009 and 0010, without legacy preview selectors", () => {
    const adr11 = readRepoDoc("docs/adr/0011-editor-is-the-only-note-view.md");

    expect(adr11).toMatch(/^---\r?\nstatus:\s*accepted\r?\n---/);
    expect(adr11).toContain("0006-fence-plugins-and-user-plugin-sandbox.md");
    expect(adr11).toContain("0008-attachment-references-are-relative-paths.md");
    expect(adr11).toContain("0009-user-plugins-sandbox-and-approvals.md");
    expect(adr11).toContain("0010-fence-plugins-render-live-in-the-editor.md");
    expect(adr11).toContain("../custom-css.md");
    expect(adr11).not.toContain("markdown-preview");
  });
});
