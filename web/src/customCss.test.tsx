import { EditorView } from "@codemirror/view";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { App } from "./App";
import { ConflictMerge } from "./components/ConflictMerge";
import { Editor } from "./components/Editor";
import { RevisionDiff } from "./components/RevisionDiff";
import { mountSvgInShadow } from "./cspSafeSvg";
import {
  adoptUserSheet,
  bootCustomCss,
  compileCustomCssWithNotes,
  customCssDisabledByQuery,
  extractCssBlocks,
  getCustomCssSheet,
  getCustomCssStatusText,
  renderAfterCustomCss,
  resetCustomCssForTests,
  setCustomCss,
  setCustomCssLoadedNotes,
  useCustomCss,
} from "./customCss";
import type { DriveNode } from "./api";
import { DriveChanges, DriveChangesContext } from "./driveChanges";
import {
  CACHE_STALE_TIMESTAMP,
  clearLocalCache,
  clearVaultCache,
  localCacheToken,
  hasCachedCustomCssMarker,
  readCachedCustomCss,
  updateChangesState,
  writeCachedCustomCss,
  writeCachedFile,
  writeCachedFolder,
  writeCachedRoot,
  writeCachedSession,
} from "./localCache";
import { usePluginTheme } from "./pluginThemeTokens";
import { updateSettings } from "./settings";
import { clearSelfWrites } from "./selfWrites";
import { childrenKey } from "./treeCache";
import { readFolderNotes } from "./vaultDocuments";

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  server.resetHandlers();
  clearSelfWrites();
  history.replaceState(null, "", "/");
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  vi.restoreAllMocks();
});

afterAll(() => {
  server.close();
});

const MODIFIED = "2026-11-20T12:00:00.000Z";

function node(id: string, name: string, kind: "folder" | "markdown", modifiedTime = MODIFIED) {
  return { id, name, kind, modifiedTime };
}

function markdown(text: string, etag: string) {
  return new HttpResponse(text, {
    headers: { "Content-Type": "application/octet-stream", ETag: `"${etag}"` },
  });
}

function sheetCssText(): string {
  const sheet = getCustomCssSheet();
  if (sheet === null) {
    return "";
  }
  return Array.from(sheet.cssRules, (rule) => rule.cssText).join("\n");
}

async function getEditorView(region: HTMLElement): Promise<EditorView> {
  return vi.waitFor(() => {
    const textbox = region
      .querySelector('[data-testid="editor-host"]')
      ?.shadowRoot?.querySelector<HTMLElement>('[role="textbox"][aria-label="Note text"]');
    const view = textbox ? EditorView.findFromDOM(textbox) : null;
    if (!view) {
      throw new Error("CodeMirror EditorView not mounted");
    }
    return view;
  });
}

function pressSave() {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true }),
    );
  });
}

describe("extractCssBlocks and compileCustomCssWithNotes", () => {
  it("extracts only exact css fenced blocks in document order", () => {
    const md = [
      "# Styles",
      "",
      "```css",
      ".a { color: red; }",
      "```",
      "",
      "```css2",
      ".ignored-1 { color: green; }",
      "```",
      "",
      "```scss",
      ".ignored-2 { color: yellow; }",
      "```",
      "",
      "```CSS x",
      ".ignored-3 { color: pink; }",
      "```",
      "",
      "```CSS",
      ".ignored-4 { color: purple; }",
      "```",
      "",
      "~~~  css  ",
      ".b { color: blue; }",
      "~~~",
      "",
      "````markdown",
      "```css",
      ".nested-ignored { color: orange; }",
      "```",
      "````",
      "",
      "````css",
      "/* fence with 3 backticks inside stays in block */",
      "```",
      ".c { color: teal; }",
      "````",
    ].join("\n");

    expect(extractCssBlocks(md)).toEqual([
      ".a { color: red; }",
      ".b { color: blue; }",
      "/* fence with 3 backticks inside stays in block */\n```\n.c { color: teal; }",
    ]);
  });

  it("reads fences indented by up to three spaces, and a last one left open", () => {
    const md = [
      "   ```css",
      ".a { color: red; }",
      "   ```",
      "    ```css",
      ".indented-code { color: green; }",
      "    ```",
      "```css",
      ".b { color: blue; }",
    ].join("\n");
    expect(extractCssBlocks(md)).toEqual([".a { color: red; }", ".b { color: blue; }"]);
  });

  it("concatenates notes in localeCompare name order and blocks in document order", () => {
    const { css } = compileCustomCssWithNotes([
      { name: "z.md", text: "```css\n.z { opacity: 0.5; }\n```" },
      {
        name: "a.md",
        text: "```css\n.a1 { color: red; }\n```\n\n```css\n.a2 { color: blue; }\n```",
      },
      { name: "m.md", text: "No css blocks here." },
    ]);

    expect(css).toBe(".a1 { color: red; }\n\n.a2 { color: blue; }\n\n.z { opacity: 0.5; }");
  });
});

describe("shared constructable sheet and shadow roots", () => {
  it("adopts the shared sheet last on document and all four shadow-root hosts and updates in place", async () => {
    setCustomCss(".x { color: red; }");
    const sheet = getCustomCssSheet();
    expect(sheet).not.toBeNull();
    expect(document.adoptedStyleSheets.at(-1)).toBe(sheet);

    const { unmount: unmountEditor } = render(<Editor initialText="# Hi" onChange={vi.fn()} />);
    const { unmount: unmountMerge } = render(
      <ConflictMerge mine={"a\n"} remote={"b\n"} onSave={vi.fn()} onCancel={vi.fn()} />,
    );
    const { unmount: unmountDiff } = render(<RevisionDiff current={"a\n"} revision={"b\n"} />);
    const svgHost = document.createElement("div");
    document.body.append(svgHost);
    mountSvgInShadow(svgHost, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', "");

    try {
      const roots = await vi.waitFor(() => {
        const editorShadow = screen.getByTestId("editor-host").shadowRoot;
        const mergeShadow = screen.getByTestId("merge-host").shadowRoot;
        const diffShadow = screen.getByTestId("revision-diff-host").shadowRoot;
        const svgShadow = svgHost.shadowRoot;
        if (!editorShadow || !mergeShadow || !diffShadow || !svgShadow) {
          throw new Error("Shadow root not mounted yet");
        }
        return [editorShadow, mergeShadow, diffShadow, svgShadow] as const;
      });

      for (const root of roots) {
        expect(root.adoptedStyleSheets.at(-1)).toBe(sheet);
      }
      expect(sheet!.cssRules[0]?.cssText).toContain("red");

      setCustomCss(".y { color: blue; }");
      expect(getCustomCssSheet()).toBe(sheet);
      expect(document.adoptedStyleSheets.at(-1)).toBe(sheet);
      for (const root of roots) {
        expect(root.adoptedStyleSheets.at(-1)).toBe(sheet);
      }
      expect(sheet!.cssRules[0]?.cssText).toContain("blue");
    } finally {
      unmountEditor();
      unmountMerge();
      unmountDiff();
      svgHost.remove();
    }
  });

  it("lets unlayered user rules beat layered app rules without !important", () => {
    const appSheet = new CSSStyleSheet();
    appSheet.replaceSync(
      '@layer components { [data-region="editor"] h1 { color: rgb(0, 0, 255); } }',
    );
    document.adoptedStyleSheets = [appSheet];

    const container = document.createElement("div");
    container.setAttribute("data-region", "editor");
    const heading = document.createElement("h1");
    heading.textContent = "Title";
    container.append(heading);
    document.body.append(container);

    try {
      expect(getComputedStyle(heading).color).toBe("rgb(0, 0, 255)");
      setCustomCss('[data-region="editor"] h1 { color: rgb(255, 0, 0); }');
      expect(getComputedStyle(heading).color).toBe("rgb(255, 0, 0)");
    } finally {
      container.remove();
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== appSheet);
    }
  });

  it("stays unadopted and empty when disabled by ?nocss=1", () => {
    history.replaceState(null, "", "/?nocss=1");
    resetCustomCssForTests();

    expect(customCssDisabledByQuery()).toBe(true);
    setCustomCss(".x { color: red; }");

    const sheet = getCustomCssSheet();
    expect(sheet === null || sheet.cssRules.length === 0).toBe(true);
    expect(sheet === null || !document.adoptedStyleSheets.includes(sheet)).toBe(true);

    const host = document.createElement("div");
    const shadow = host.attachShadow({ mode: "open" });
    adoptUserSheet(shadow);
    expect(shadow.adoptedStyleSheets).toHaveLength(0);
    expect(getCustomCssStatusText()).toBe("Disabled for this load by ?nocss=1");
  });
});

const TOKEN = "--ui-primary";

describe("setCustomCss changes", () => {
  it("updates the plugin theme when a loaded style note changes a token", () => {
    setCustomCss(`:root { ${TOKEN}: rgb(1, 2, 3); }`);
    setCustomCssLoadedNotes(["look.md"]);
    const { result } = renderHook(() => usePluginTheme());
    expect(result.current.tokens[TOKEN]).toBe("rgb(1, 2, 3)");

    act(() => {
      setCustomCss(`:root { ${TOKEN}: rgb(4, 5, 6); }`);
      setCustomCssLoadedNotes(["look.md"]);
    });
    expect(result.current.tokens[TOKEN]).toBe("rgb(4, 5, 6)");

    act(() => setCustomCss(""));
    expect(result.current.tokens[TOKEN]).not.toBe("rgb(4, 5, 6)");
  });

  it("does not parse identical CSS again", () => {
    setCustomCss(".same { color: red; }");
    const replaceSync = vi.spyOn(getCustomCssSheet()!, "replaceSync");
    setCustomCss(".same { color: red; }");
    expect(replaceSync).not.toHaveBeenCalled();
    setCustomCss(".other { color: red; }");
    expect(replaceSync).toHaveBeenCalledTimes(1);
  });

  it("writes the cached CSS again only when the CSS or the note names change", async () => {
    const write = async (css: string, notes: string[], updatedAt: number) => {
      await writeCachedCustomCss({ css, notes, updatedAt }, localCacheToken());
      return (await readCachedCustomCss())?.updatedAt;
    };
    expect(await write(".a {}", ["a.md"], 1)).toBe(1);
    expect(await write(".a {}", ["a.md"], 2)).toBe(1);
    expect(await write(".a {}", ["b.md"], 3)).toBe(3);
    expect(await write(".b {}", ["b.md"], 4)).toBe(4);
  });
});

describe("test-setup custom CSS isolation", () => {
  it("applies custom CSS in the first test", () => {
    setCustomCss(".leak-check { color: red; }");
    const sheet = getCustomCssSheet()!;
    expect(sheet.cssRules.length).toBe(1);
    expect(document.adoptedStyleSheets).toContain(sheet);
  });

  it("starts with an empty, unadopted sheet in the next test", () => {
    const sheet = getCustomCssSheet()!;
    expect(sheet.cssRules.length).toBe(0);
    expect(document.adoptedStyleSheets).not.toContain(sheet);
  });
});

describe("bootCustomCss", () => {
  it("applies cached CSS and loaded notes at boot with no network", async () => {
    await writeCachedCustomCss(
      { css: ".boot-cached { color: rgb(7, 8, 9); }", notes: ["look.md"] },
      localCacheToken(),
    );

    await bootCustomCss();

    const sheet = getCustomCssSheet()!;
    expect(document.adoptedStyleSheets.at(-1)).toBe(sheet);
    expect(sheetCssText()).toContain("rgb(7, 8, 9)");
    expect(getCustomCssStatusText()).toBe("Loaded: look.md");
  });

  it("skips applying cached CSS at boot when ?nocss=1 or customCss is off", async () => {
    await writeCachedCustomCss(
      { css: ".boot-cached { color: rgb(7, 8, 9); }", notes: ["look.md"] },
      localCacheToken(),
    );

    history.replaceState(null, "", "/?nocss=1");
    resetCustomCssForTests();
    await bootCustomCss();
    expect(getCustomCssSheet()!.cssRules.length).toBe(0);
    expect(document.adoptedStyleSheets).not.toContain(getCustomCssSheet());

    history.replaceState(null, "", "/");
    resetCustomCssForTests();
    updateSettings({ customCss: false });
    await bootCustomCss();
    expect(getCustomCssSheet()!.cssRules.length).toBe(0);
    expect(document.adoptedStyleSheets).not.toContain(getCustomCssSheet());
  });
});

describe("custom CSS boot marker", () => {
  it("sets the marker when non-empty CSS is cached and clears it when the cache is emptied", async () => {
    expect(hasCachedCustomCssMarker()).toBe(false);

    await writeCachedCustomCss({ css: ".a { color: red; }", notes: ["a.md"] }, localCacheToken());
    expect(hasCachedCustomCssMarker()).toBe(true);

    await writeCachedCustomCss({ css: "", notes: [] }, localCacheToken());
    expect(hasCachedCustomCssMarker()).toBe(false);
  });

  it("leaves the marker unset when a stale-token write is dropped", async () => {
    const stale = localCacheToken();
    await clearLocalCache();
    await writeCachedCustomCss({ css: ".a { color: red; }", notes: ["a.md"] }, stale);
    expect(hasCachedCustomCssMarker()).toBe(false);
  });

  it("clears the marker on clearLocalCache, clearVaultCache and account switch", async () => {
    const cache = () =>
      writeCachedCustomCss({ css: ".a { color: red; }", notes: ["a.md"] }, localCacheToken());

    await cache();
    await clearLocalCache();
    expect(hasCachedCustomCssMarker()).toBe(false);

    await cache();
    await clearVaultCache();
    expect(hasCachedCustomCssMarker()).toBe(false);

    await writeCachedSession("one@example.com");
    await cache();
    expect(hasCachedCustomCssMarker()).toBe(true);
    await writeCachedSession("two@example.com");
    expect(hasCachedCustomCssMarker()).toBe(false);
  });

  it("renders synchronously without awaiting boot when no CSS is cached", () => {
    const render = vi.fn();
    renderAfterCustomCss(render);
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("applies cached CSS before rendering when the marker is present", async () => {
    await writeCachedCustomCss(
      { css: ".marker-boot { color: rgb(1, 2, 3); }", notes: ["look.md"] },
      localCacheToken(),
    );
    let cssAtRender = "";
    const render = vi.fn(() => {
      cssAtRender = sheetCssText();
    });

    renderAfterCustomCss(render);
    expect(render).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
    expect(cssAtRender).toContain("rgb(1, 2, 3)");
  });
});

describe("custom CSS cache generation fencing", () => {
  it("drops stale writes after clearLocalCache and clearVaultCache", async () => {
    const token1 = localCacheToken();
    await clearLocalCache();
    await writeCachedCustomCss({ css: ".stale { color: red; }", notes: ["look.md"] }, token1);
    expect(await readCachedCustomCss()).toBeUndefined();

    const token2 = localCacheToken();
    await clearVaultCache();
    await writeCachedCustomCss({ css: ".stale2 { color: blue; }", notes: ["look.md"] }, token2);
    expect(await readCachedCustomCss()).toBeUndefined();
  });

  it("drops an in-flight style note compile write when clearLocalCache runs before it settles", async () => {
    let releaseContent!: () => void;
    const contentBlocked = new Promise<void>((resolve) => {
      releaseContent = resolve;
    });
    let contentRequested!: () => void;
    const contentStarted = new Promise<void>((resolve) => {
      contentRequested = resolve;
    });

    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
      http.get("/api/folders/root-id/children", () =>
        HttpResponse.json({ nodes: [node("styles-dir", "_styles", "folder")] }),
      ),
      http.get("/api/folders/styles-dir/children", () =>
        HttpResponse.json({ nodes: [node("look-id", "look.md", "markdown")] }),
      ),
      http.get("/api/files/look-id/content", async () => {
        contentRequested();
        await contentBlocked;
        return markdown("```css\n.delayed { color: red; }\n```", "e1");
      }),
    );

    render(<App />);
    await contentStarted;
    await clearLocalCache();
    releaseContent();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(await readCachedCustomCss()).toBeUndefined();
  });
});

describe("custom CSS live loading, updates, offline safety and vault switches", () => {
  it("loads _styles/look.md, updates live after editing and saving, creates no style elements, and keeps the sheet across an unmount", async () => {
    const nonUiSdkStyleCountBefore = document.querySelectorAll('style:not([id^="ui-sdk-"])').length;
    let savedText = "```css\n.cm-editor .cm-md-h1 { color: rgb(255, 0, 0); }\n```";

    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
      http.get("/api/folders/root-id/children", () =>
        HttpResponse.json({ nodes: [node("styles-dir", "_styles", "folder")] }),
      ),
      http.get("/api/folders/styles-dir/children", () =>
        HttpResponse.json({ nodes: [node("look-id", "look.md", "markdown")] }),
      ),
      http.get("/api/files/look-id/content", () => markdown(savedText, "e1")),
      http.put("/api/files/look-id/content", async ({ request }) => {
        savedText = await request.text();
        return HttpResponse.json(
          { id: "look-id", modifiedTime: MODIFIED },
          { headers: { ETag: '"e2"' } },
        );
      }),
    );

    const { unmount } = render(<App />);
    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(255, 0, 0)");
    });
    expect(document.querySelectorAll('style:not([id^="ui-sdk-"])').length).toBe(
      nonUiSdkStyleCountBefore,
    );
    expect(
      Array.from(document.querySelectorAll("style"), (el) => el.textContent ?? "").join("\n"),
    ).not.toContain("cm-md-h1");

    // Open _styles/look.md, edit it, and save through Editor + SyncQueue.
    fireEvent.click(await screen.findByRole("treeitem", { name: /_styles/ }));
    fireEvent.click(await screen.findByRole("treeitem", { name: /look\.md/ }));
    const preview = await screen.findByRole("region", { name: "Editor" });
    fireEvent.click(await within(preview).findByTestId("editor-canvas"));
    const editor = await screen.findByRole("region", { name: "Editor" });
    const view = await getEditorView(editor);

    act(() => {
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: "```css\n.cm-editor .cm-md-h1 { color: rgb(0, 128, 0); }\n```",
        },
      });
    });
    pressSave();

    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(0, 128, 0)");
    });
    expect(sheetCssText()).not.toContain("rgb(255, 0, 0)");
    expect(document.querySelectorAll('style:not([id^="ui-sdk-"])').length).toBe(
      nonUiSdkStyleCountBefore,
    );
    expect(
      Array.from(document.querySelectorAll("style"), (el) => el.textContent ?? "").join("\n"),
    ).not.toContain("cm-md-h1");

    // A StrictMode-style unmount must not wipe applied CSS; sign-out and account switch clear it.
    unmount();
    expect(sheetCssText()).toContain("rgb(0, 128, 0)");
  });

  it("never wipes boot-cached CSS while offline before the styles folder is listed", async () => {
    const bootCss = ".boot-rule { color: rgb(10, 20, 30); }";
    await writeCachedSession("owner@example.com");
    await writeCachedRoot(node("root-id", "Notes", "folder"));
    await writeCachedFolder("root-id", [node("styles-dir", "_styles", "folder")]);
    await writeCachedCustomCss(
      { css: bootCss, notes: ["look.md"], updatedAt: 1234 },
      localCacheToken(),
    );
    setCustomCss(bootCss);
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });

    server.use(
      http.get("/api/session", () => HttpResponse.error()),
      http.get("/api/root", () => HttpResponse.error()),
      http.get("/api/folders/root-id/children", () => HttpResponse.error()),
    );

    render(<App />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });

    expect(sheetCssText()).toContain("rgb(10, 20, 30)");
    expect(await readCachedCustomCss()).toMatchObject({ css: bootCss, updatedAt: 1234 });
  });

  it("keeps boot-cached CSS and cache row when a listed style note fails to fetch with 500", async () => {
    const bootCss = ".rule-a { color: rgb(11, 22, 33); }";
    await writeCachedCustomCss(
      { css: bootCss, notes: ["look.md"], updatedAt: 4321 },
      localCacheToken(),
    );
    setCustomCss(bootCss);

    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
      http.get("/api/folders/root-id/children", () =>
        HttpResponse.json({ nodes: [node("styles-dir", "_styles", "folder")] }),
      ),
      http.get("/api/folders/styles-dir/children", () =>
        HttpResponse.json({ nodes: [node("look-id", "look.md", "markdown")] }),
      ),
      http.get("/api/files/look-id/content", () => new HttpResponse(null, { status: 500 })),
    );

    render(<App />);
    await screen.findByRole("treeitem", { name: /_styles/ });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });

    expect(sheetCssText()).toContain("rgb(11, 22, 33)");
    expect(await readCachedCustomCss()).toMatchObject({ css: bootCss, updatedAt: 4321 });
  });

  it("keeps boot-cached CSS and cache row when offline with an uncached listed style note", async () => {
    const bootCss = ".rule-a { color: rgb(44, 55, 66); }";
    await writeCachedSession("owner@example.com");
    await writeCachedRoot(node("root-id", "Notes", "folder"));
    await writeCachedFolder("root-id", [node("styles-dir", "_styles", "folder")]);
    await writeCachedFolder("styles-dir", [node("look-id", "look.md", "markdown")]);
    await writeCachedCustomCss(
      { css: bootCss, notes: ["look.md"], updatedAt: 5678 },
      localCacheToken(),
    );
    setCustomCss(bootCss);
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });

    server.use(
      http.get("/api/session", () => HttpResponse.error()),
      http.get("/api/root", () => HttpResponse.error()),
      http.get("/api/folders/root-id/children", () => HttpResponse.error()),
      http.get("/api/folders/styles-dir/children", () => HttpResponse.error()),
    );

    render(<App />);
    await screen.findByRole("treeitem", { name: /_styles/ });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });

    expect(sheetCssText()).toContain("rgb(44, 55, 66)");
    expect(await readCachedCustomCss()).toMatchObject({ css: bootCss, updatedAt: 5678 });
  });

  it("falls back to the local copy when a forced fetch returns 500", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(["root"], node("root-id", "Notes", "folder"));
    queryClient.setQueryData(childrenKey("root-id"), [node("styles-dir", "_styles", "folder")]);
    queryClient.setQueryData(childrenKey("styles-dir"), [node("look-id", "look.md", "markdown")]);
    await writeCachedFile("look-id", "```css\n.local-rule { color: rgb(1, 2, 3); }\n```", '"r1"');

    server.use(
      http.get("/api/files/look-id/content", () => new HttpResponse(null, { status: 500 })),
    );

    const result = await readFolderNotes(queryClient, "_styles", {
      forceIds: new Set(["look-id"]),
      requireRootListing: true,
    });
    expect(result.state).toBe("known");
    expect(compileCustomCssWithNotes(result.notes).css).toContain("rgb(1, 2, 3)");
  });

  it("skips persisted Drive changes after hydrate and force-fetches only unseen style note changes", async () => {
    await writeCachedSession("owner@example.com");
    await writeCachedRoot(node("root-id", "Notes", "folder"));
    await writeCachedFolder("root-id", [
      node("styles-dir", "_styles", "folder"),
      node("other-id", "other.md", "markdown"),
    ]);
    await writeCachedFolder("styles-dir", [node("look-id", "look.md", "markdown")]);
    await writeCachedFile("look-id", "```css\n.v1 { color: rgb(1, 1, 1); }\n```", '"r1"');
    await updateChangesState({
      startPageToken: "t1",
      recent: [
        {
          id: "look-id",
          name: "look.md",
          parentId: "styles-dir",
          time: "2026-11-20T12:00:00.000Z",
        },
      ],
    });

    let lookRequests = 0;
    let otherRequests = 0;
    let queuedChanges: unknown[] = [];
    let poll = 0;

    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
      http.get("/api/folders/root-id/children", () =>
        HttpResponse.json({
          nodes: [
            node("styles-dir", "_styles", "folder"),
            node("other-id", "other.md", "markdown"),
          ],
        }),
      ),
      http.get("/api/folders/styles-dir/children", () =>
        HttpResponse.json({ nodes: [node("look-id", "look.md", "markdown")] }),
      ),
      http.get("/api/changes", () => {
        const changes = queuedChanges;
        queuedChanges = [];
        poll += 1;
        return HttpResponse.json({ nextPageToken: `t${poll + 1}`, hasMore: false, changes });
      }),
      http.get("/api/files/look-id/content", () => {
        lookRequests += 1;
        return markdown("```css\n.v2 { color: rgb(2, 2, 2); }\n```", "r2");
      }),
      http.get("/api/files/other-id/content", () => {
        otherRequests += 1;
        return markdown("# Other", "o1");
      }),
    );

    render(<App />);
    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(1, 1, 1)");
    });
    await vi.waitFor(() => {
      expect(poll).toBeGreaterThanOrEqual(1);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(lookRequests).toBe(0);
    expect(otherRequests).toBe(0);

    // Queue a new Drive change for look.md and trigger a poll via window focus.
    queuedChanges = [
      {
        fileId: "look-id",
        removed: false,
        time: "2026-11-20T13:00:00.000Z",
        node: node("look-id", "look.md", "markdown", "2026-11-20T13:00:00.000Z"),
        parentIds: ["styles-dir"],
      },
      {
        fileId: "other-id",
        removed: false,
        time: "2026-11-20T13:00:00.000Z",
        node: node("other-id", "other.md", "markdown", "2026-11-20T13:00:00.000Z"),
        parentIds: ["root-id"],
      },
    ];
    const pollsBefore = poll;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    await vi.waitFor(() => {
      expect(poll).toBeGreaterThan(pollsBefore);
    });
    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(2, 2, 2)");
    });
    expect(lookRequests).toBe(1);
    expect(otherRequests).toBe(0);
  });

  it("switches live when stylesFolder setting changes without remounting", async () => {
    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
      http.get("/api/folders/root-id/children", () =>
        HttpResponse.json({
          nodes: [node("styles-dir", "_styles", "folder"), node("theme-dir", "theme", "folder")],
        }),
      ),
      http.get("/api/folders/styles-dir/children", () =>
        HttpResponse.json({ nodes: [node("a-id", "a.md", "markdown")] }),
      ),
      http.get("/api/folders/theme-dir/children", () =>
        HttpResponse.json({ nodes: [node("b-id", "b.md", "markdown")] }),
      ),
      http.get("/api/files/a-id/content", () =>
        markdown("```css\n.from-styles { color: rgb(100, 0, 0); }\n```", "e1"),
      ),
      http.get("/api/files/b-id/content", () =>
        markdown("```css\n.from-theme { color: rgb(0, 0, 100); }\n```", "e2"),
      ),
    );

    render(<App />);
    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(100, 0, 0)");
    });

    act(() => {
      updateSettings({ stylesFolder: "theme" });
    });

    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(0, 0, 100)");
    });
    expect(sheetCssText()).not.toContain("rgb(100, 0, 0)");
  });

  it("replaces custom CSS when switching to a vault with different styles", async () => {
    let activeRoot = node("root-a", "Vault A", "folder");

    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/root", () => HttpResponse.json(activeRoot)),
      http.get("/api/drive/folders", () =>
        HttpResponse.json({
          parent: { id: "root", name: "My Drive" },
          folders: [node("root-a", "Vault A", "folder"), node("root-b", "Vault B", "folder")],
        }),
      ),
      http.put("/api/vault/root", () => {
        activeRoot = node("root-b", "Vault B", "folder");
        return HttpResponse.json({ root: activeRoot });
      }),
      http.get("/api/folders/root-a/children", () =>
        HttpResponse.json({ nodes: [node("styles-a", "_styles", "folder")] }),
      ),
      http.get("/api/folders/styles-a/children", () =>
        HttpResponse.json({ nodes: [node("note-a", "a.md", "markdown")] }),
      ),
      http.get("/api/files/note-a/content", () =>
        markdown("```css\n.vault-a { color: rgb(111, 0, 0); }\n```", "ea"),
      ),
      http.get("/api/folders/root-b/children", () =>
        HttpResponse.json({ nodes: [node("styles-b", "_styles", "folder")] }),
      ),
      http.get("/api/folders/styles-b/children", () =>
        HttpResponse.json({ nodes: [node("note-b", "b.md", "markdown")] }),
      ),
      http.get("/api/files/note-b/content", () =>
        markdown("```css\n.vault-b { color: rgb(0, 111, 0); }\n```", "eb"),
      ),
    );

    render(<App />);
    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(111, 0, 0)");
    });

    fireEvent.click(await screen.findByRole("button", { name: /Account:/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    fireEvent.click(within(dialog).getByRole("tab", { name: "Vault" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Change vault…" }));
    const picker = await screen.findByRole("dialog", { name: "Choose vault folder" });
    fireEvent.click(await within(picker).findByRole("option", { name: /Vault B/ }));
    fireEvent.click(within(picker).getByRole("button", { name: "Use “Vault B”" }));

    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(0, 111, 0)");
    });
    expect(sheetCssText()).not.toContain("rgb(111, 0, 0)");
  });

  it("empties custom CSS when switching to a vault with no _styles folder", async () => {
    let activeRoot = node("root-a", "Vault A", "folder");

    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/root", () => HttpResponse.json(activeRoot)),
      http.get("/api/drive/folders", () =>
        HttpResponse.json({
          parent: { id: "root", name: "My Drive" },
          folders: [node("root-a", "Vault A", "folder"), node("root-b", "Vault B", "folder")],
        }),
      ),
      http.put("/api/vault/root", () => {
        activeRoot = node("root-b", "Vault B", "folder");
        return HttpResponse.json({ root: activeRoot });
      }),
      http.get("/api/folders/root-a/children", () =>
        HttpResponse.json({ nodes: [node("styles-a", "_styles", "folder")] }),
      ),
      http.get("/api/folders/styles-a/children", () =>
        HttpResponse.json({ nodes: [node("note-a", "a.md", "markdown")] }),
      ),
      http.get("/api/files/note-a/content", () =>
        markdown("```css\n.vault-a { color: rgb(111, 0, 0); }\n```", "ea"),
      ),
      http.get("/api/folders/root-b/children", () =>
        HttpResponse.json({ nodes: [node("doc-b", "hello.md", "markdown")] }),
      ),
    );

    render(<App />);
    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(111, 0, 0)");
    });

    fireEvent.click(await screen.findByRole("button", { name: /Account:/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    fireEvent.click(within(dialog).getByRole("tab", { name: "Vault" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Change vault…" }));
    const picker = await screen.findByRole("dialog", { name: "Choose vault folder" });
    fireEvent.click(await within(picker).findByRole("option", { name: /Vault B/ }));
    fireEvent.click(within(picker).getByRole("button", { name: "Use “Vault B”" }));

    await vi.waitFor(() => {
      expect(getCustomCssSheet()!.cssRules.length).toBe(0);
    });
  });

  it("keeps custom CSS applied without flashing empty when clearing local cache on the same vault", async () => {
    server.use(
      http.get("/api/session", () =>
        HttpResponse.json({ email: "owner@example.com", cloudSync: true }),
      ),
      http.get("/api/state", () =>
        HttpResponse.json({ enabled: true, state: { theme: "light" }, updatedAt: 5000 }),
      ),
      http.put("/api/state", async ({ request }) =>
        HttpResponse.json({ enabled: true, ...((await request.json()) as object) }),
      ),
      http.get("/api/root", () => HttpResponse.json(node("root-a", "Vault A", "folder"))),
      http.get("/api/folders/root-a/children", () =>
        HttpResponse.json({ nodes: [node("styles-a", "_styles", "folder")] }),
      ),
      http.get("/api/folders/styles-a/children", () =>
        HttpResponse.json({ nodes: [node("note-a", "look.md", "markdown")] }),
      ),
      http.get("/api/files/note-a/content", () =>
        markdown("```css\n.same-vault { color: rgb(200, 10, 10); }\n```", "ea"),
      ),
    );

    render(<App />);
    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(200, 10, 10)");
    });

    const replaceSpy = vi.spyOn(getCustomCssSheet()!, "replaceSync");

    fireEvent.click(await screen.findByRole("button", { name: /Account:/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    fireEvent.click(within(dialog).getByRole("tab", { name: "Sync & Storage" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear local cache" }));
    const confirm = within(dialog).getByRole("group", { name: "Confirm clearing the local cache" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Clear cache" }));

    await within(dialog).findByText("Local cache cleared.");
    await vi.waitFor(async () => {
      expect(await readCachedCustomCss()).toBeDefined();
    });
    expect(replaceSpy).not.toHaveBeenCalledWith("");
    expect(sheetCssText()).toContain("rgb(200, 10, 10)");
  });
});

describe("nested Styles folder paths and live path-watching sync", () => {
  it("loads CSS from a nested Styles folder preferring exact case, and updates live after editing and saving", async () => {
    updateSettings({ stylesFolder: "Meta/Styles" });
    let savedText = "```css\n.nested-exact { color: rgb(25, 50, 75); }\n```";

    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
      http.get("/api/folders/root-id/children", () =>
        HttpResponse.json({
          nodes: [node("meta-lower", "meta", "folder"), node("meta-exact", "Meta", "folder")],
        }),
      ),
      http.get("/api/folders/meta-lower/children", () =>
        HttpResponse.json({ nodes: [node("styles-lower-branch", "Styles", "folder")] }),
      ),
      http.get("/api/folders/styles-lower-branch/children", () =>
        HttpResponse.json({ nodes: [node("wrong-1", "wrong.md", "markdown")] }),
      ),
      http.get("/api/folders/meta-exact/children", () =>
        HttpResponse.json({
          nodes: [
            node("styles-lower", "styles", "folder"),
            node("styles-exact", "Styles", "folder"),
          ],
        }),
      ),
      http.get("/api/folders/styles-lower/children", () =>
        HttpResponse.json({ nodes: [node("wrong-2", "wrong2.md", "markdown")] }),
      ),
      http.get("/api/folders/styles-exact/children", () =>
        HttpResponse.json({ nodes: [node("look-id", "look.md", "markdown")] }),
      ),
      http.get("/api/files/wrong-1/content", () =>
        markdown("```css\n.wrong-1 { color: rgb(1, 1, 1); }\n```", "w1"),
      ),
      http.get("/api/files/wrong-2/content", () =>
        markdown("```css\n.wrong-2 { color: rgb(2, 2, 2); }\n```", "w2"),
      ),
      http.get("/api/files/look-id/content", () => markdown(savedText, "e1")),
      http.put("/api/files/look-id/content", async ({ request }) => {
        savedText = await request.text();
        return HttpResponse.json(
          { id: "look-id", modifiedTime: MODIFIED },
          { headers: { ETag: '"e2"' } },
        );
      }),
    );

    render(<App />);
    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(25, 50, 75)");
    });
    expect(sheetCssText()).not.toContain("rgb(1, 1, 1)");
    expect(sheetCssText()).not.toContain("rgb(2, 2, 2)");
    expect(getCustomCssStatusText()).toBe("Loaded: look.md");

    // Expand Meta -> Styles, open look.md, edit and save -> CSS updates live.
    const metaTreeItem = await screen.findByRole("treeitem", { name: /^Meta$/ });
    fireEvent.click(metaTreeItem);
    const stylesTreeItem = await within(metaTreeItem).findByRole("treeitem", { name: /^Styles$/ });
    fireEvent.click(stylesTreeItem);
    fireEvent.click(await within(stylesTreeItem).findByRole("treeitem", { name: /look\.md/ }));

    const preview = await screen.findByRole("region", { name: "Editor" });
    fireEvent.click(await within(preview).findByTestId("editor-canvas"));
    const editor = await screen.findByRole("region", { name: "Editor" });
    const view = await getEditorView(editor);

    act(() => {
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: "```css\n.nested-exact { color: rgb(75, 150, 225); }\n```",
        },
      });
    });
    pressSave();

    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(75, 150, 225)");
    });
    expect(sheetCssText()).not.toContain("rgb(25, 50, 75)");
  });

  it("updates CSS live from Drive changes for a style note in a nested Styles folder", async () => {
    updateSettings({ stylesFolder: "meta/styles" });
    await writeCachedSession("owner@example.com");
    await writeCachedRoot(node("root-id", "Notes", "folder"));
    await writeCachedFolder("root-id", [node("meta-dir", "Meta", "folder")]);
    await writeCachedFolder("meta-dir", [node("styles-dir", "Styles", "folder")]);
    await writeCachedFolder("styles-dir", [node("look-id", "look.md", "markdown")]);
    await writeCachedFile("look-id", "```css\n.v1 { color: rgb(3, 3, 3); }\n```", '"r1"');
    await updateChangesState({
      startPageToken: "t1",
      recent: [
        {
          id: "look-id",
          name: "look.md",
          parentId: "styles-dir",
          time: "2026-11-20T12:00:00.000Z",
        },
      ],
    });

    let lookRequests = 0;
    let queuedChanges: unknown[] = [];
    let poll = 0;

    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
      http.get("/api/folders/root-id/children", () =>
        HttpResponse.json({ nodes: [node("meta-dir", "Meta", "folder")] }),
      ),
      http.get("/api/folders/meta-dir/children", () =>
        HttpResponse.json({ nodes: [node("styles-dir", "Styles", "folder")] }),
      ),
      http.get("/api/folders/styles-dir/children", () =>
        HttpResponse.json({ nodes: [node("look-id", "look.md", "markdown")] }),
      ),
      http.get("/api/changes", () => {
        const changes = queuedChanges;
        queuedChanges = [];
        poll += 1;
        return HttpResponse.json({ nextPageToken: `t${poll + 1}`, hasMore: false, changes });
      }),
      http.get("/api/files/look-id/content", () => {
        lookRequests += 1;
        return markdown("```css\n.v2 { color: rgb(4, 4, 4); }\n```", "r2");
      }),
    );

    render(<App />);
    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(3, 3, 3)");
    });
    await vi.waitFor(() => {
      expect(poll).toBeGreaterThanOrEqual(1);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(lookRequests).toBe(0);

    queuedChanges = [
      {
        fileId: "look-id",
        removed: false,
        time: "2026-11-20T13:00:00.000Z",
        node: node("look-id", "look.md", "markdown", "2026-11-20T13:00:00.000Z"),
        parentIds: ["styles-dir"],
      },
    ];
    const pollsBefore = poll;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    await vi.waitFor(() => {
      expect(poll).toBeGreaterThan(pollsBefore);
    });
    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(4, 4, 4)");
    });
    expect(lookRequests).toBe(1);
  });

  it("re-resolves and recomputes CSS when a nested Styles folder is renamed or recreated inside a collapsed ancestor via Drive changes", async () => {
    updateSettings({ stylesFolder: "Meta/Styles" });
    await writeCachedSession("owner@example.com");
    await writeCachedRoot(node("root-id", "Notes", "folder"));
    await updateChangesState({ startPageToken: "t1", recent: [] });

    let metaChildren = [node("styles-dir", "Styles", "folder")];
    let queuedChanges: unknown[] = [];
    let poll = 0;

    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
      http.get("/api/folders/root-id/children", () =>
        HttpResponse.json({ nodes: [node("meta-dir", "Meta", "folder")] }),
      ),
      http.get("/api/folders/meta-dir/children", () => HttpResponse.json({ nodes: metaChildren })),
      http.get("/api/folders/styles-dir/children", () =>
        HttpResponse.json({ nodes: [node("look-id", "look.md", "markdown")] }),
      ),
      http.get("/api/folders/styles-2/children", () =>
        HttpResponse.json({ nodes: [node("fresh-id", "fresh.md", "markdown")] }),
      ),
      http.get("/api/files/look-id/content", () =>
        markdown("```css\n.inner-v1 { color: rgb(70, 80, 90); }\n```", "e1"),
      ),
      http.get("/api/files/fresh-id/content", () =>
        markdown("```css\n.inner-v2 { color: rgb(91, 92, 93); }\n```", "e2"),
      ),
      http.get("/api/changes", () => {
        const changes = queuedChanges;
        queuedChanges = [];
        poll += 1;
        return HttpResponse.json({ nextPageToken: `t${poll + 1}`, hasMore: false, changes });
      }),
    );

    render(<App />);
    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(70, 80, 90)");
    });
    expect(getCustomCssStatusText()).toBe("Loaded: look.md");
    await vi.waitFor(() => {
      expect(poll).toBeGreaterThanOrEqual(1);
    });

    // Meta stays collapsed (not expanded in FileTree). Rename Styles -> OldStyles on Drive.
    metaChildren = [node("styles-dir", "OldStyles", "folder", "2026-11-20T13:00:00.000Z")];
    queuedChanges = [
      {
        fileId: "styles-dir",
        removed: false,
        time: "2026-11-20T13:00:00.000Z",
        node: node("styles-dir", "OldStyles", "folder", "2026-11-20T13:00:00.000Z"),
        parentIds: ["meta-dir"],
      },
    ];
    let pollsBefore = poll;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    await vi.waitFor(() => {
      expect(poll).toBeGreaterThan(pollsBefore);
    });
    await vi.waitFor(() => {
      expect(getCustomCssSheet()!.cssRules.length).toBe(0);
    });
    expect(getCustomCssStatusText()).toBe("Meta/Styles does not exist");

    // Recreate Styles inside the still-collapsed Meta folder on Drive.
    metaChildren = [
      node("styles-dir", "OldStyles", "folder", "2026-11-20T13:00:00.000Z"),
      node("styles-2", "Styles", "folder", "2026-11-20T14:00:00.000Z"),
    ];
    queuedChanges = [
      {
        fileId: "styles-2",
        removed: false,
        time: "2026-11-20T14:00:00.000Z",
        node: node("styles-2", "Styles", "folder", "2026-11-20T14:00:00.000Z"),
        parentIds: ["meta-dir"],
      },
    ];
    pollsBefore = poll;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    await vi.waitFor(() => {
      expect(poll).toBeGreaterThan(pollsBefore);
    });
    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(91, 92, 93)");
    });
    expect(getCustomCssStatusText()).toBe("Loaded: fresh.md");
  });

  it("removes and restores CSS when an ancestor folder is renamed, deleted, and recreated via Drive changes", async () => {
    updateSettings({ stylesFolder: "Meta/Styles" });
    await writeCachedSession("owner@example.com");
    await writeCachedRoot(node("root-id", "Notes", "folder"));
    await updateChangesState({ startPageToken: "t1", recent: [] });

    let rootChildren = [node("meta-dir", "Meta", "folder")];
    let queuedChanges: unknown[] = [];
    let poll = 0;

    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
      http.get("/api/folders/root-id/children", () => HttpResponse.json({ nodes: rootChildren })),
      http.get("/api/folders/meta-dir/children", () =>
        HttpResponse.json({ nodes: [node("styles-dir", "Styles", "folder")] }),
      ),
      http.get("/api/folders/styles-dir/children", () =>
        HttpResponse.json({ nodes: [node("look-id", "look.md", "markdown")] }),
      ),
      http.get("/api/folders/meta-2/children", () =>
        HttpResponse.json({ nodes: [node("styles-2", "Styles", "folder")] }),
      ),
      http.get("/api/folders/styles-2/children", () =>
        HttpResponse.json({ nodes: [node("recreated-id", "recreated.md", "markdown")] }),
      ),
      http.get("/api/files/look-id/content", () =>
        markdown("```css\n.anc-v1 { color: rgb(15, 25, 35); }\n```", "e1"),
      ),
      http.get("/api/files/recreated-id/content", () =>
        markdown("```css\n.anc-v2 { color: rgb(45, 55, 65); }\n```", "e2"),
      ),
      http.get("/api/changes", () => {
        const changes = queuedChanges;
        queuedChanges = [];
        poll += 1;
        return HttpResponse.json({ nextPageToken: `t${poll + 1}`, hasMore: false, changes });
      }),
    );

    render(<App />);
    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(15, 25, 35)");
    });
    expect(getCustomCssStatusText()).toBe("Loaded: look.md");
    await vi.waitFor(() => {
      expect(poll).toBeGreaterThanOrEqual(1);
    });

    // Rename ancestor Meta -> Archive on Drive.
    rootChildren = [node("meta-dir", "Archive", "folder", "2026-11-20T13:00:00.000Z")];
    queuedChanges = [
      {
        fileId: "meta-dir",
        removed: false,
        time: "2026-11-20T13:00:00.000Z",
        node: node("meta-dir", "Archive", "folder", "2026-11-20T13:00:00.000Z"),
        parentIds: ["root-id"],
      },
    ];
    let pollsBefore = poll;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await vi.waitFor(() => {
      expect(poll).toBeGreaterThan(pollsBefore);
    });
    await vi.waitFor(() => {
      expect(getCustomCssSheet()!.cssRules.length).toBe(0);
    });
    expect(getCustomCssStatusText()).toBe("Meta/Styles does not exist");

    // Rename Archive back to Meta on Drive -> CSS restored.
    rootChildren = [node("meta-dir", "Meta", "folder", "2026-11-20T13:30:00.000Z")];
    queuedChanges = [
      {
        fileId: "meta-dir",
        removed: false,
        time: "2026-11-20T13:30:00.000Z",
        node: node("meta-dir", "Meta", "folder", "2026-11-20T13:30:00.000Z"),
        parentIds: ["root-id"],
      },
    ];
    pollsBefore = poll;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await vi.waitFor(() => {
      expect(poll).toBeGreaterThan(pollsBefore);
    });
    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(15, 25, 35)");
    });
    expect(getCustomCssStatusText()).toBe("Loaded: look.md");

    // Delete ancestor Meta on Drive -> CSS removed.
    rootChildren = [];
    queuedChanges = [
      {
        fileId: "meta-dir",
        removed: true,
        time: "2026-11-20T14:00:00.000Z",
        parentIds: [],
      },
    ];
    pollsBefore = poll;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await vi.waitFor(() => {
      expect(poll).toBeGreaterThan(pollsBefore);
    });
    await vi.waitFor(() => {
      expect(getCustomCssSheet()!.cssRules.length).toBe(0);
    });
    expect(getCustomCssStatusText()).toBe("Meta/Styles does not exist");

    // Recreate Meta/Styles/recreated.md on Drive -> new CSS applied.
    rootChildren = [node("meta-2", "Meta", "folder", "2026-11-20T15:00:00.000Z")];
    queuedChanges = [
      {
        fileId: "meta-2",
        removed: false,
        time: "2026-11-20T15:00:00.000Z",
        node: node("meta-2", "Meta", "folder", "2026-11-20T15:00:00.000Z"),
        parentIds: ["root-id"],
      },
    ];
    pollsBefore = poll;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await vi.waitFor(() => {
      expect(poll).toBeGreaterThan(pollsBefore);
    });
    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(45, 55, 65)");
    });
    expect(getCustomCssStatusText()).toBe("Loaded: recreated.md");
  });

  it("updates CSS live when renaming an ancestor or Styles folder locally in the FileTree", async () => {
    updateSettings({ stylesFolder: "Meta/Styles" });

    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
      http.get("/api/folders/root-id/children", () =>
        HttpResponse.json({ nodes: [node("meta-dir", "Meta", "folder")] }),
      ),
      http.get("/api/folders/meta-dir/children", () =>
        HttpResponse.json({ nodes: [node("styles-dir", "Styles", "folder")] }),
      ),
      http.get("/api/folders/styles-dir/children", () =>
        HttpResponse.json({ nodes: [node("look-id", "look.md", "markdown")] }),
      ),
      http.get("/api/files/look-id/content", () =>
        markdown("```css\n.local-anc { color: rgb(21, 31, 41); }\n```", "e1"),
      ),
      http.patch("/api/folders/:id", async ({ params, request }) => {
        const body = (await request.json()) as { name: string };
        return HttpResponse.json(node(String(params.id), body.name, "folder"));
      }),
    );

    render(<App />);
    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(21, 31, 41)");
    });

    // Expand Meta so we can rename Styles directly in the tree.
    const metaItem = await screen.findByRole("treeitem", { name: /^Meta$/ });
    fireEvent.click(metaItem);
    await within(metaItem).findByRole("treeitem", { name: /^Styles$/ });

    // Rename Styles -> OldStyles -> CSS clears and status says missing.
    fireEvent.click(screen.getByRole("button", { name: "Actions for Styles" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
    let dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Folder name"), {
      target: { value: "OldStyles" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    await vi.waitFor(() => {
      expect(getCustomCssSheet()!.cssRules.length).toBe(0);
    });
    expect(getCustomCssStatusText()).toBe("Meta/Styles does not exist");

    // Rename OldStyles back to Styles -> CSS restored.
    fireEvent.click(screen.getByRole("button", { name: "Actions for OldStyles" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
    dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Folder name"), {
      target: { value: "Styles" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(21, 31, 41)");
    });
    expect(getCustomCssStatusText()).toBe("Loaded: look.md");
  });

  it("force-fetches a style note when a single Drive poll moves its folder into the configured path and edits the note", async () => {
    updateSettings({ stylesFolder: "Meta/Styles" });
    await writeCachedSession("owner@example.com");
    await writeCachedRoot(node("root-id", "Notes", "folder"));
    await writeCachedFile("look-id", "```css\n.stale-css { color: rgb(1, 2, 3); }\n```", '"r1"');
    await updateChangesState({ startPageToken: "t1", recent: [] });

    let metaChildren: ReturnType<typeof node>[] = [];
    let queuedChanges: unknown[] = [];
    let poll = 0;

    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
      http.get("/api/folders/root-id/children", () =>
        HttpResponse.json({ nodes: [node("meta-dir", "Meta", "folder")] }),
      ),
      http.get("/api/folders/meta-dir/children", () => HttpResponse.json({ nodes: metaChildren })),
      http.get("/api/folders/styles-dir/children", () =>
        HttpResponse.json({
          nodes: [node("look-id", "look.md", "markdown", "2026-11-20T13:00:00.000Z")],
        }),
      ),
      http.get("/api/files/look-id/content", () =>
        markdown("```css\n.moved-fresh { color: rgb(4, 5, 6); }\n```", "r2"),
      ),
      http.get("/api/changes", () => {
        const changes = queuedChanges;
        queuedChanges = [];
        poll += 1;
        return HttpResponse.json({ nextPageToken: `t${poll + 1}`, hasMore: false, changes });
      }),
    );

    render(<App />);
    await vi.waitFor(() => {
      expect(getCustomCssStatusText()).toBe("Meta/Styles does not exist");
    });
    await vi.waitFor(() => {
      expect(poll).toBeGreaterThanOrEqual(1);
    });

    // Single poll moves Styles into Meta AND reports a fresh edit on look.md inside Styles.
    metaChildren = [node("styles-dir", "Styles", "folder", "2026-11-20T13:00:00.000Z")];
    queuedChanges = [
      {
        fileId: "styles-dir",
        removed: false,
        time: "2026-11-20T13:00:00.000Z",
        node: node("styles-dir", "Styles", "folder", "2026-11-20T13:00:00.000Z"),
        parentIds: ["meta-dir"],
      },
      {
        fileId: "look-id",
        removed: false,
        time: "2026-11-20T13:00:00.000Z",
        node: node("look-id", "look.md", "markdown", "2026-11-20T13:00:00.000Z"),
        parentIds: ["styles-dir"],
      },
    ];
    const pollsBefore = poll;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    await vi.waitFor(() => {
      expect(poll).toBeGreaterThan(pollsBefore);
    });
    await vi.waitFor(() => {
      expect(sheetCssText()).toContain("rgb(4, 5, 6)");
    });
    expect(sheetCssText()).not.toContain("rgb(1, 2, 3)");
  });

  it("keeps collapsed watched path listings pinned past gcTime so live Drive edits, renames, and recreations still apply", async () => {
    updateSettings({ stylesFolder: "Meta/Styles" });
    await writeCachedSession("owner@example.com");
    await writeCachedRoot(node("root-id", "Notes", "folder"));
    await updateChangesState({ startPageToken: "t1", recent: [] });

    let metaChildren = [node("styles-dir", "Styles", "folder")];
    let lookCss = "```css\n.gc-v1 { color: rgb(10, 20, 30); }\n```";
    let lookRev = "r1";
    let queuedChanges: unknown[] = [];
    let poll = 0;

    server.use(
      http.get("/api/changes/start-token", () => HttpResponse.json({ startPageToken: "t1" })),
      http.get("/api/folders/root-id/children", () =>
        HttpResponse.json({ nodes: [node("meta-dir", "Meta", "folder")] }),
      ),
      http.get("/api/folders/meta-dir/children", () => HttpResponse.json({ nodes: metaChildren })),
      http.get("/api/folders/styles-dir/children", () =>
        HttpResponse.json({ nodes: [node("look-id", "look.md", "markdown")] }),
      ),
      http.get("/api/folders/styles-2/children", () =>
        HttpResponse.json({ nodes: [node("recreated-id", "recreated.md", "markdown")] }),
      ),
      http.get("/api/files/look-id/content", () => markdown(lookCss, lookRev)),
      http.get("/api/files/recreated-id/content", () =>
        markdown("```css\n.gc-v3 { color: rgb(30, 40, 50); }\n```", "r3"),
      ),
      http.get("/api/changes", () => {
        const changes = queuedChanges;
        queuedChanges = [];
        poll += 1;
        return HttpResponse.json({ nextPageToken: `t${poll + 1}`, hasMore: false, changes });
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 25 } },
    });
    const rootNode = node("root-id", "Notes", "folder");
    queryClient.setQueryData(["root"], rootNode);
    queryClient.setQueryData(childrenKey("root-id"), [node("meta-dir", "Meta", "folder")]);
    // Keep only root and the root listing observed, matching App + FileTree when Meta/Styles is
    // collapsed.
    const rootQueryObserver = new QueryObserver(queryClient, {
      queryKey: ["root"],
      queryFn: async () => rootNode,
    });
    const unsubRootQuery = rootQueryObserver.subscribe(() => {});
    const rootObserver = new QueryObserver(queryClient, {
      queryKey: childrenKey("root-id"),
      queryFn: async () => [node("meta-dir", "Meta", "folder")],
    });
    const unsubRoot = rootObserver.subscribe(() => {});
    const driveChanges = new DriveChanges(queryClient);

    function Harness() {
      useCustomCss({ accountEmail: "owner@example.com", signedOut: false });
      return null;
    }

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <DriveChangesContext.Provider value={driveChanges}>
          <Harness />
        </DriveChangesContext.Provider>
      </QueryClientProvider>,
    );

    try {
      await vi.waitFor(() => {
        expect(sheetCssText()).toContain("rgb(10, 20, 30)");
      });
      await driveChanges.poll();

      // Wait past TanStack Query gcTime so unpinned inactive listings would be collected.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
      });

      // 1. Remote edit to look.md inside collapsed Meta/Styles still updates CSS.
      lookCss = "```css\n.gc-v2 { color: rgb(20, 30, 40); }\n```";
      lookRev = "r2";
      queuedChanges = [
        {
          fileId: "look-id",
          removed: false,
          time: "2026-11-20T13:00:00.000Z",
          node: node("look-id", "look.md", "markdown", "2026-11-20T13:00:00.000Z"),
          parentIds: ["styles-dir"],
        },
      ];
      await driveChanges.poll();
      await vi.waitFor(() => {
        expect(sheetCssText()).toContain("rgb(20, 30, 40)");
      });

      // Wait past gcTime again before renaming Styles under collapsed Meta.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
      });

      // 2. Remote rename Styles -> OldStyles under collapsed Meta clears CSS.
      metaChildren = [node("styles-dir", "OldStyles", "folder", "2026-11-20T14:00:00.000Z")];
      queuedChanges = [
        {
          fileId: "styles-dir",
          removed: false,
          time: "2026-11-20T14:00:00.000Z",
          node: node("styles-dir", "OldStyles", "folder", "2026-11-20T14:00:00.000Z"),
          parentIds: ["meta-dir"],
        },
      ];
      await driveChanges.poll();
      await vi.waitFor(() => {
        expect(getCustomCssSheet()!.cssRules.length).toBe(0);
      });
      expect(getCustomCssStatusText()).toBe("Meta/Styles does not exist");

      // Wait past gcTime again while Styles is missing; ancestor Meta must remain pinned.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
      });

      // 3. Remote creation of Styles under collapsed Meta restores CSS.
      metaChildren = [
        node("styles-dir", "OldStyles", "folder", "2026-11-20T14:00:00.000Z"),
        node("styles-2", "Styles", "folder", "2026-11-20T15:00:00.000Z"),
      ];
      queuedChanges = [
        {
          fileId: "styles-2",
          removed: false,
          time: "2026-11-20T15:00:00.000Z",
          node: node("styles-2", "Styles", "folder", "2026-11-20T15:00:00.000Z"),
          parentIds: ["meta-dir"],
        },
      ];
      await driveChanges.poll();
      await vi.waitFor(() => {
        expect(sheetCssText()).toContain("rgb(30, 40, 50)");
      });
      expect(getCustomCssStatusText()).toBe("Loaded: recreated.md");
    } finally {
      unmount();
      unsubRoot();
      unsubRootQuery();
      driveChanges.dispose();
    }

    // After unmount, pinned observers are released so listings can be garbage-collected.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    expect(queryClient.getQueryData(childrenKey("meta-dir"))).toBeUndefined();
    expect(queryClient.getQueryData(childrenKey("styles-2"))).toBeUndefined();
  });

  it("ignores active invalidate/fetch cache events so expanded folders are not refetched twice", async () => {
    updateSettings({ stylesFolder: "Meta/Styles" });

    let metaFetches = 0;
    let releaseSecondMetaFetch: (() => void) | null = null;

    server.use(
      http.get("/api/folders/meta-dir/children", async () => {
        metaFetches += 1;
        if (metaFetches === 2) {
          await new Promise<void>((resolve) => {
            releaseSecondMetaFetch = resolve;
          });
        }
        return HttpResponse.json({ nodes: [node("styles-dir", "Styles", "folder")] });
      }),
      http.get("/api/folders/styles-dir/children", () =>
        HttpResponse.json({ nodes: [node("look-id", "look.md", "markdown")] }),
      ),
      http.get("/api/files/look-id/content", () =>
        markdown("```css\n.active-obs { color: rgb(7, 8, 9); }\n```", "e1"),
      ),
    );

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(["root"], node("root-id", "Notes", "folder"));
    queryClient.setQueryData(childrenKey("root-id"), [node("meta-dir", "Meta", "folder")]);

    // Simulate FileTree having Meta expanded (an active observer on meta-dir).
    const metaObserver = new QueryObserver(queryClient, {
      queryKey: childrenKey("meta-dir"),
      staleTime: 60_000,
      queryFn: async () => {
        const res = await fetch("/api/folders/meta-dir/children");
        const body = (await res.json()) as { nodes: ReturnType<typeof node>[] };
        return body.nodes;
      },
    });
    const unsubMeta = metaObserver.subscribe(() => {});
    await vi.waitFor(() => {
      expect(metaFetches).toBe(1);
      expect(queryClient.getQueryData(childrenKey("meta-dir"))).toBeDefined();
    });

    function Harness() {
      useCustomCss({ accountEmail: "owner@example.com", signedOut: false });
      return null;
    }

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    );

    try {
      await vi.waitFor(() => {
        expect(sheetCssText()).toContain("rgb(7, 8, 9)");
      });
      expect(metaFetches).toBe(1);

      // Invalidate the actively observed Meta listing. Only the active observer should fetch;
      // useCustomCss must wait for the success event instead of issuing a parallel fetch on
      // invalidate/fetch.
      const invalidatePromise = queryClient.invalidateQueries({
        queryKey: childrenKey("meta-dir"),
        exact: true,
      });
      await vi.waitFor(() => {
        expect(releaseSecondMetaFetch).not.toBeNull();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
      expect(metaFetches).toBe(2);

      releaseSecondMetaFetch!();
      await invalidatePromise;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
      expect(metaFetches).toBe(2);
    } finally {
      unmount();
      unsubMeta();
    }
  });
});

describe("stale vault root listing on a cold start (#92)", () => {
  /** Seeds what `hydrateQueryClient` leaves for a cached vault: root plus a stale root listing. */
  function hydratedClient(): QueryClient {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(["root"], node("root-id", "Notes", "folder"));
    queryClient.setQueryData(childrenKey("root-id"), [node("styles-dir", "_styles", "folder")], {
      updatedAt: CACHE_STALE_TIMESTAMP,
    });
    return queryClient;
  }

  /** Holds every `/api/folders/root-id/children` request until `release()` and counts them. */
  function heldRootListing() {
    const held = { count: 0, release: () => {} };
    let open = false;
    const waiters: (() => void)[] = [];
    held.release = () => {
      open = true;
      for (const resolve of waiters.splice(0)) {
        resolve();
      }
    };
    server.use(
      http.get("/api/folders/root-id/children", async () => {
        held.count += 1;
        if (!open) {
          await new Promise<void>((resolve) => waiters.push(resolve));
        }
        return HttpResponse.json({
          nodes: [node("styles-dir", "_styles", "folder"), node("fresh-dir", "Fresh", "folder")],
        });
      }),
    );
    return held;
  }

  /** Subscribes an observer shaped like FileTree's `useChildren` on the root listing. */
  function subscribeTree(queryClient: QueryClient) {
    const observer = new QueryObserver<DriveNode[]>(queryClient, {
      queryKey: childrenKey("root-id"),
      queryFn: async ({ signal }) => {
        const res = await fetch("/api/folders/root-id/children", { signal });
        return ((await res.json()) as { nodes: DriveNode[] }).nodes;
      },
    });
    return { observer, unsubscribe: observer.subscribe(() => {}) };
  }

  function Harness() {
    useCustomCss({ accountEmail: "owner@example.com", signedOut: false });
    return null;
  }

  function renderHarness(queryClient: QueryClient) {
    return render(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    );
  }

  it("lists the root once when the file tree subscribes while custom CSS is refreshing it", async () => {
    updateSettings({ stylesFolder: "_styles" });
    const held = heldRootListing();
    server.use(
      http.get("/api/folders/styles-dir/children", () =>
        HttpResponse.json({ nodes: [node("look-id", "look.md", "markdown")] }),
      ),
      http.get("/api/files/look-id/content", () =>
        markdown("```css\n.cold-start { color: rgb(9, 2, 1); }\n```", "e1"),
      ),
    );
    const queryClient = hydratedClient();

    // The hydrated listing lands before the tree subscribes, so custom CSS refreshes it itself.
    const { unmount } = renderHarness(queryClient);
    await vi.waitFor(() => {
      expect(held.count).toBe(1);
    });
    // The tree mounts on the stale listing mid-fetch.
    const tree = subscribeTree(queryClient);
    try {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
      held.release();

      await vi.waitFor(() => {
        expect(sheetCssText()).toContain("rgb(9, 2, 1)");
        expect(tree.observer.getCurrentResult().data?.map((child) => child.id)).toEqual([
          "styles-dir",
          "fresh-dir",
        ]);
      });
      expect(held.count).toBe(1);
    } finally {
      unmount();
      tree.unsubscribe();
    }
  });

  it("keeps a shared root listing fetch alive for the tree when custom CSS stops mid-fetch", async () => {
    updateSettings({ stylesFolder: "_styles" });
    const held = heldRootListing();
    const queryClient = hydratedClient();

    const { unmount } = renderHarness(queryClient);
    await vi.waitFor(() => {
      expect(held.count).toBe(1);
    });
    const tree = subscribeTree(queryClient);
    try {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
      // Custom CSS aborts its recompute (e.g. unmount) while the tree waits on the same listing.
      unmount();
      held.release();

      await vi.waitFor(() => {
        expect(tree.observer.getCurrentResult()).toMatchObject({
          status: "success",
          fetchStatus: "idle",
        });
      });
      expect(tree.observer.getCurrentResult().data?.map((child) => child.id)).toEqual([
        "styles-dir",
        "fresh-dir",
      ]);
      expect(held.count).toBe(1);
    } finally {
      tree.unsubscribe();
    }
  });

  it("still recomputes for a manual root listing write made while its own root fetch is in flight", async () => {
    updateSettings({ stylesFolder: "_styles" });
    const held = heldRootListing();
    let contentFetches = 0;
    server.use(
      http.get("/api/folders/styles-dir/children", () =>
        HttpResponse.json({ nodes: [node("look-id", "look.md", "markdown")] }),
      ),
      // A failing read keeps the note uncached, so each recompute reads it again.
      http.get("/api/files/look-id/content", () => {
        contentFetches += 1;
        return new HttpResponse(null, { status: 500 });
      }),
    );
    const queryClient = hydratedClient();

    const { unmount } = renderHarness(queryClient);
    try {
      await vi.waitFor(() => {
        expect(held.count).toBe(1);
      });
      // A local write to the root listing (e.g. an ops-queue overlay) lands mid-fetch.
      queryClient.setQueryData(childrenKey("root-id"), [
        node("styles-dir", "_styles", "folder"),
        node("local-dir", "Local", "folder"),
      ]);
      held.release();

      await vi.waitFor(() => {
        expect(contentFetches).toBe(2);
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
      });
      expect(contentFetches).toBe(2);
      expect(held.count).toBe(1);
    } finally {
      unmount();
    }
  });

  it("aborts its own shared root refresh when signed out with no tree mounted", async () => {
    updateSettings({ stylesFolder: "_styles" });
    let requestSignal: AbortSignal | null = null;
    server.use(
      http.get("/api/folders/root-id/children", async ({ request }) => {
        requestSignal = request.signal;
        await new Promise((resolve) => request.signal.addEventListener("abort", resolve));
        return HttpResponse.json({ nodes: [] });
      }),
    );
    const queryClient = hydratedClient();

    function SessionHarness({ signedOut }: { signedOut: boolean }) {
      useCustomCss({ accountEmail: "owner@example.com", signedOut });
      return null;
    }
    const { rerender, unmount } = render(
      <QueryClientProvider client={queryClient}>
        <SessionHarness signedOut={false} />
      </QueryClientProvider>,
    );
    try {
      await vi.waitFor(() => {
        expect(requestSignal).not.toBeNull();
      });
      rerender(
        <QueryClientProvider client={queryClient}>
          <SessionHarness signedOut />
        </QueryClientProvider>,
      );
      await vi.waitFor(() => {
        expect(requestSignal!.aborted).toBe(true);
      });
    } finally {
      unmount();
    }
  });

  it("refreshes a stale root listing with no tree mounted without recomputing for its own fetch", async () => {
    updateSettings({ stylesFolder: "_styles" });
    const held = heldRootListing();
    held.release();
    let contentFetches = 0;
    server.use(
      http.get("/api/folders/styles-dir/children", () =>
        HttpResponse.json({ nodes: [node("look-id", "look.md", "markdown")] }),
      ),
      // A failing read keeps the note uncached, so any extra recompute would read it again.
      http.get("/api/files/look-id/content", () => {
        contentFetches += 1;
        return new HttpResponse(null, { status: 500 });
      }),
    );
    const queryClient = hydratedClient();

    const { unmount } = renderHarness(queryClient);
    try {
      await vi.waitFor(() => {
        expect(contentFetches).toBe(1);
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
      });
      expect(held.count).toBe(1);
      expect(contentFetches).toBe(1);
      expect(queryClient.getQueryData<DriveNode[]>(childrenKey("root-id"))).toHaveLength(2);
    } finally {
      unmount();
    }
  });
});
