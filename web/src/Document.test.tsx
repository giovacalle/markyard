import { EditorView } from "@codemirror/view";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { App } from "./App";
import { preloadEditor } from "./components/DocumentView";
import { setNoteLocked } from "./lockedNotes";
import { resetViewPrefs } from "./viewPrefs";

const server = setupServer();

beforeAll(async () => {
  server.listen({ onUnhandledFrame: "error" });
  await preloadEditor();
});

afterEach(() => {
  server.resetHandlers();
  resetViewPrefs();
  history.replaceState(null, "", "/");
});

afterAll(() => {
  server.close();
});

const MODIFIED = "2026-11-01T10:00:00.000Z";

function node(id: string, name: string, kind: "folder" | "markdown" | "other") {
  return { id, name, kind, modifiedTime: MODIFIED };
}

function signedInWithRoot(name = "Notes") {
  server.use(
    http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
    http.get("/api/root", () => HttpResponse.json(node("root-id", name, "folder"))),
  );
}

function contentResponse(body: BodyInit, etag = '"etag-1"') {
  return new HttpResponse(body, {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      ETag: etag,
    },
  });
}

function findView(region: HTMLElement): EditorView | null {
  const textbox = region
    .querySelector('[data-testid="editor-host"]')
    ?.shadowRoot?.querySelector<HTMLElement>('[role="textbox"][aria-label="Note text"]');
  return textbox ? EditorView.findFromDOM(textbox) : null;
}

async function waitForView(region: HTMLElement): Promise<EditorView> {
  return vi.waitFor(() => {
    const view = findView(region);
    if (!view) throw new Error("editor not mounted");
    return view;
  });
}

describe("open a Markdown file", () => {
  it("opens a note directly in the editor with no Preview region", async () => {
    signedInWithRoot();
    const contentCalls: string[] = [];
    const markdown = "# Heading One\n\n- [x] done task\n";
    server.use(
      http.get("/api/folders/:id/children", () =>
        HttpResponse.json({ nodes: [node("doc-id", "a.md", "markdown")] }),
      ),
      http.get("/api/files/:id/content", ({ params }) => {
        contentCalls.push(String(params.id));
        return contentResponse(markdown);
      }),
    );

    render(<App />);
    fireEvent.click(await screen.findByRole("treeitem", { name: /a\.md/ }));

    const editor = await screen.findByRole("region", { name: "Editor" });
    const view = await waitForView(editor);
    expect(view.state.doc.toString()).toBe(markdown);
    expect(screen.queryByRole("region", { name: "Preview" })).toBeNull();
    expect(document.querySelector('[data-region="preview"]')).toBeNull();
    expect(document.querySelector(".markdown-preview")).toBeNull();
    expect(within(editor).queryByText("Loading preview…")).toBeNull();
    // An opened note does not grab focus (no keyboard pop-up on phones).
    expect(view.hasFocus).toBe(false);
    expect(window.location.search).toBe("?file=doc-id");
    expect(contentCalls).toEqual(["doc-id"]);
  });

  it("keeps YAML frontmatter out of the editor text, even with a leading BOM and Enter activation", async () => {
    signedInWithRoot();
    const markdown = ["\uFEFF---", "title: Secret", "tags: [a, b]", "---", "# Body"].join("\n");
    server.use(
      http.get("/api/folders/:id/children", () =>
        HttpResponse.json({ nodes: [node("doc-id", "a.md", "markdown")] }),
      ),
      http.get("/api/files/:id/content", () => contentResponse(markdown)),
    );

    render(<App />);
    const item = await screen.findByRole("treeitem", { name: /a\.md/ });
    item.focus();
    fireEvent.keyDown(item, { key: "Enter" });

    const editor = await screen.findByRole("region", { name: "Editor" });
    const view = await waitForView(editor);
    // Raw YAML stays out of the note text; its properties show above the body instead.
    expect(view.state.doc.toString()).toBe("# Body");
    expect(view.contentDOM).not.toHaveTextContent("Secret");
    const properties = within(editor).getByRole("group", { name: "Properties" });
    expect(within(properties).getByText("#a")).toBeInTheDocument();
    expect(within(properties).getByText("#b")).toBeInTheDocument();
    expect(properties).toHaveTextContent("Secret");
    expect(window.location.search).toBe("?file=doc-id");
  });

  it("shows raw HTML as source text and never executes scripts or event handlers", async () => {
    signedInWithRoot();
    const markdown = [
      "# Safe",
      "",
      "<script>window.__pwned=1</script>",
      '<img src="x" onerror="window.__pwned=1">',
      '<div onclick="window.__pwned=1">x</div>',
    ].join("\n");
    server.use(
      http.get("/api/folders/:id/children", () =>
        HttpResponse.json({ nodes: [node("doc-id", "a.md", "markdown")] }),
      ),
      http.get("/api/files/:id/content", () => contentResponse(markdown)),
    );

    render(<App />);
    fireEvent.click(await screen.findByRole("treeitem", { name: /a\.md/ }));

    const editor = await screen.findByRole("region", { name: "Editor" });
    const view = await waitForView(editor);
    expect(view.state.doc.toString()).toBe(markdown);
    for (const root of [editor, view.contentDOM]) {
      expect(root.querySelector("script")).toBeNull();
      expect(root.querySelector("img")).toBeNull();
      expect(root.querySelector("[onclick]")).toBeNull();
    }
    expect(view.contentDOM).toHaveTextContent("<script>window.__pwned=1</script>");
    expect((window as unknown as { __pwned?: unknown }).__pwned).toBeUndefined();
  });

  it("opens the document on direct load of ?file=<id> without expanding the tree", async () => {
    history.replaceState(null, "", "/?file=doc-id");
    signedInWithRoot();
    const requestedFolders: string[] = [];
    server.use(
      http.get("/api/folders/:id/children", ({ params }) => {
        requestedFolders.push(String(params.id));
        return HttpResponse.json({
          nodes: [node("sub-id", "Subfolder", "folder")],
        });
      }),
      http.get("/api/files/:id/content", ({ params }) => {
        expect(params.id).toBe("doc-id");
        return contentResponse("# Direct Note");
      }),
    );

    render(<App />);

    const editor = await screen.findByRole("region", { name: "Editor" });
    expect((await waitForView(editor)).state.doc.toString()).toBe("# Direct Note");

    const folder = await screen.findByRole("treeitem", { name: /Subfolder/ });
    expect(folder).toHaveAttribute("aria-expanded", "false");
    expect(requestedFolders).toEqual(["root-id"]);
  });

  it("shows a loading status while file content loads", async () => {
    history.replaceState(null, "", "/?file=doc-id");
    signedInWithRoot();
    server.use(
      http.get("/api/folders/:id/children", () => HttpResponse.json({ nodes: [] })),
      http.get("/api/files/:id/content", () => new Promise<never>(() => {})),
    );

    render(<App />);

    const editor = await screen.findByRole("region", { name: "Editor" });
    expect(await within(editor).findByRole("status")).toHaveTextContent("Loading note…");
  });

  it("shows distinct messages for not found, too large, and invalid UTF-8", async () => {
    signedInWithRoot();
    server.use(
      http.get("/api/folders/:id/children", () =>
        HttpResponse.json({
          nodes: [
            node("missing-id", "missing.md", "markdown"),
            node("big-id", "big.md", "markdown"),
            node("bad-utf8-id", "bad.md", "markdown"),
          ],
        }),
      ),
      http.get("/api/files/:id/content", ({ params }) => {
        if (params.id === "missing-id") {
          return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
        }
        if (params.id === "big-id") {
          return HttpResponse.json({ code: "too_large", message: "Too large" }, { status: 413 });
        }
        return contentResponse(new Uint8Array([0x41, 0xc3, 0x28]));
      }),
    );

    render(<App />);

    fireEvent.click(await screen.findByRole("treeitem", { name: /missing\.md/ }));
    const docRegion = await screen.findByRole("region", { name: "Editor" });
    expect(await within(docRegion).findByRole("alert")).toHaveTextContent(
      "This note could not be found. It may have been deleted.",
    );

    fireEvent.click(screen.getByRole("treeitem", { name: /big\.md/ }));
    expect(await within(docRegion).findByRole("alert")).toHaveTextContent(
      "This file is larger than 10 MB and cannot be opened.",
    );

    fireEvent.click(screen.getByRole("treeitem", { name: /bad\.md/ }));
    expect(await within(docRegion).findByRole("alert")).toHaveTextContent(
      "This file is not valid UTF-8 text and cannot be opened.",
    );
  });

  it("shows a retryable error on 502 and recovers when retried", async () => {
    history.replaceState(null, "", "/?file=doc-id");
    signedInWithRoot();
    let calls = 0;
    server.use(
      http.get("/api/folders/:id/children", () => HttpResponse.json({ nodes: [] })),
      http.get("/api/files/:id/content", () => {
        calls += 1;
        return calls === 1
          ? HttpResponse.json({ code: "upstream_error", message: "Down." }, { status: 502 })
          : contentResponse("# Recovered");
      }),
    );

    render(<App />);

    const docRegion = await screen.findByRole("region", { name: "Editor" });
    expect(await within(docRegion).findByRole("alert")).toHaveTextContent(
      "Unable to load this note.",
    );
    const retry = within(docRegion).getByRole("button", { name: "Retry" });
    retry.focus();
    fireEvent.click(retry);

    const editor = await screen.findByRole("region", { name: "Editor" });
    expect((await waitForView(editor)).state.doc.toString()).toBe("# Recovered");
    expect(within(editor).queryByRole("alert")).not.toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
  });

  it("returns to sign-in when loading file content gets 401 session_ended", async () => {
    history.replaceState(null, "", "/?file=doc-id");
    let signedIn = true;
    server.use(
      http.get("/api/session", () =>
        signedIn
          ? HttpResponse.json({ email: "owner@example.com" })
          : HttpResponse.json(
              {
                code: "unauthenticated",
                message: "Your session has ended. Sign in again.",
                reason: "session_ended",
              },
              { status: 401 },
            ),
      ),
      http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
      http.get("/api/folders/:id/children", () => HttpResponse.json({ nodes: [] })),
      http.get("/api/files/:id/content", () => {
        signedIn = false;
        return HttpResponse.json(
          {
            code: "unauthenticated",
            message: "Your session has ended. Sign in again.",
            reason: "session_ended",
          },
          { status: 401 },
        );
      }),
    );

    render(<App />);

    expect(await screen.findByRole("region", { name: "Sign in" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Your session has ended. Sign in again.");
  });

  it("does not request content or change URL when activating a folder and hides other nodes", async () => {
    signedInWithRoot();
    const contentCalls: string[] = [];
    server.use(
      http.get("/api/folders/:id/children", ({ params }) => {
        if (params.id === "root-id") {
          return HttpResponse.json({
            nodes: [node("folder-id", "Docs", "folder"), node("pdf-id", "z.pdf", "other")],
          });
        }
        return HttpResponse.json({ nodes: [] });
      }),
      http.get("/api/files/:id/content", ({ params }) => {
        contentCalls.push(String(params.id));
        return contentResponse("nope");
      }),
    );

    render(<App />);

    const folder = await screen.findByRole("treeitem", { name: /Docs/ });
    expect(screen.queryByRole("treeitem", { name: /z\.pdf/ })).not.toBeInTheDocument();

    fireEvent.click(folder);
    fireEvent.keyDown(folder, { key: "Enter" });

    expect(contentCalls).toEqual([]);
    expect(window.location.search).toBe("");
    expect(screen.queryByRole("region", { name: "Editor" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Preview" })).not.toBeInTheDocument();
  });

  it("opens a note over 64 KB with tables, math and footnotes in the editor, with no plain-text fallback", async () => {
    history.replaceState(null, "", "/?file=big-id");
    signedInWithRoot();
    const block = [
      "# Section",
      "",
      "| A | B |",
      "| - | - |",
      "| 1 | 2 |",
      "",
      "Euler $e^{i\\pi} + 1 = 0$ and a note[^1].",
      "",
      "$$",
      "x^2",
      "$$",
      "",
      "- [ ] task é",
      "",
      "[^1]: The footnote.",
      "",
      "",
    ].join("\n");
    const body = block.repeat(Math.ceil(70_000 / block.length));
    expect(new TextEncoder().encode(body).byteLength).toBeGreaterThan(70_000);

    server.use(
      http.get("/api/folders/:id/children", () => HttpResponse.json({ nodes: [] })),
      http.get("/api/files/:id/content", () => contentResponse(body)),
    );

    render(<App />);

    const editor = await screen.findByRole("region", { name: "Editor" });
    const view = await waitForView(editor);
    expect(view.state.doc.toString()).toBe(body);
    expect(within(editor).queryByText(/larger than 64 KB/i)).toBeNull();
    expect(editor.querySelector("pre")).toBeNull();
  });

  it("scrolls the document region into view only on narrow viewports without stealing focus from the file tree", async () => {
    signedInWithRoot();
    server.use(
      http.get("/api/folders/:id/children", () =>
        HttpResponse.json({
          nodes: [node("doc-1", "one.md", "markdown"), node("doc-2", "two.md", "markdown")],
        }),
      ),
      http.get("/api/files/:id/content", ({ params }) =>
        contentResponse(`# Note ${String(params.id)}`),
      ),
    );

    const originalScrollDescriptor = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "scrollIntoView",
    );
    const originalMatchMediaDescriptor = Object.getOwnPropertyDescriptor(window, "matchMedia");
    const scrolledTargets: Element[] = [];
    const scrollIntoView = vi.fn(function (this: Element) {
      scrolledTargets.push(this);
    });
    let narrowViewport = false;
    const matchMedia = vi.fn((query: string) => ({
      matches: narrowViewport && query === "(max-width: 47.99rem)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: scrollIntoView,
    });
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: matchMedia,
    });

    try {
      render(<App />);

      const firstItem = await screen.findByRole("treeitem", { name: /one\.md/ });
      firstItem.focus();
      fireEvent.keyDown(firstItem, { key: "Enter" });

      const docRegion = await screen.findByRole("region", { name: "Editor" });
      await within(docRegion).findByRole("heading", { level: 2, name: "one.md" });
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(firstItem);

      narrowViewport = true;
      const secondItem = screen.getByRole("treeitem", { name: /two\.md/ });
      secondItem.focus();
      fireEvent.keyDown(secondItem, { key: "Enter" });

      await within(docRegion).findByRole("heading", { level: 2, name: "two.md" });
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" });
      expect(scrolledTargets).toContain(docRegion);
      expect(document.activeElement).toBe(secondItem);
    } finally {
      if (originalScrollDescriptor) {
        Object.defineProperty(Element.prototype, "scrollIntoView", originalScrollDescriptor);
      } else {
        delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      }
      if (originalMatchMediaDescriptor) {
        Object.defineProperty(window, "matchMedia", originalMatchMediaDescriptor);
      } else {
        delete (window as { matchMedia?: unknown }).matchMedia;
      }
    }
  });

  it("shows an alert inside the note without blanking the app if the Editor chunk fails to load", async () => {
    history.replaceState(null, "", "/?file=doc-id");
    signedInWithRoot();
    server.use(
      http.get("/api/folders/:id/children", () =>
        HttpResponse.json({ nodes: [node("doc-id", "a.md", "markdown")] }),
      ),
      http.get("/api/files/:id/content", () => contentResponse("# Hello")),
    );

    vi.resetModules();
    vi.doMock("./components/Editor", () => {
      throw new TypeError("Failed to fetch dynamically imported module");
    });

    try {
      const { App: FreshApp } = await import("./App");
      render(<FreshApp />);

      const editor = await screen.findByRole("region", { name: "Editor" });
      expect(await within(editor).findByRole("alert")).toHaveTextContent(
        "Unable to load the editor. Reload the page and try again.",
      );
      expect(screen.getByRole("region", { name: "Account" })).toBeInTheDocument();
      expect(await screen.findByRole("tree", { name: "Notes" })).toBeInTheDocument();
    } finally {
      vi.doUnmock("./components/Editor");
      vi.resetModules();
    }
  });

  it("shows a small folder path below the title for nested notes and omits it at the root", async () => {
    signedInWithRoot();
    server.use(
      http.get("/api/folders/root-id/children", () =>
        HttpResponse.json({
          nodes: [node("proj-id", "Projects", "folder"), node("root-note", "top.md", "markdown")],
        }),
      ),
      http.get("/api/folders/proj-id/children", () =>
        HttpResponse.json({ nodes: [node("sub-id", "2026", "folder")] }),
      ),
      http.get("/api/folders/sub-id/children", () =>
        HttpResponse.json({ nodes: [node("nested-note", "plan.md", "markdown")] }),
      ),
      http.get("/api/files/:id/content", () => contentResponse("# Hello")),
    );

    render(<App />);

    // Root-level note: heading name stays exact, no folder path line.
    fireEvent.click(await screen.findByRole("treeitem", { name: /top\.md/ }));
    const docRegion = await screen.findByRole("region", { name: "Editor" });
    // The loading header also shows the name; wait for the mounted session before querying it.
    await waitForView(docRegion);
    expect(
      await within(docRegion).findByRole("heading", { level: 2, name: "top.md" }),
    ).toBeInTheDocument();
    expect(within(docRegion).queryByTestId("document-path")).not.toBeInTheDocument();

    // Nested note: heading name stays exact (`plan.md`), folder path sits outside <h2>.
    fireEvent.click(screen.getByRole("treeitem", { name: /Projects/ }));
    const sub = await screen.findByRole("treeitem", { name: /2026/ });
    fireEvent.click(sub);
    fireEvent.click(await screen.findByRole("treeitem", { name: /plan\.md/ }));

    const heading = await within(docRegion).findByRole("heading", { level: 2, name: "plan.md" });
    const pathEl = await within(docRegion).findByTestId("document-path");
    expect(pathEl).toHaveTextContent("Projects / 2026");
    expect(heading).not.toContainElement(pathEl);
  });

  it("renders `#`-prefixed block tags cleanly in written order in the read-only properties, and opens tag search on click", async () => {
    setNoteLocked("doc-id", true);
    signedInWithRoot();
    const markdown = [
      "---",
      "title: Launch",
      "tags:",
      "  - #work",
      "  - #ops",
      "status: ready",
      "---",
      "# Plan",
    ].join("\n");
    server.use(
      http.get("/api/folders/:id/children", () =>
        HttpResponse.json({ nodes: [node("doc-id", "launch.md", "markdown")] }),
      ),
      http.get("/api/files/:id/content", () => contentResponse(markdown)),
      http.get("/api/search", () => HttpResponse.json({ results: [] })),
    );

    render(<App />);
    fireEvent.click(await screen.findByRole("treeitem", { name: /launch\.md/ }));

    const editor = await screen.findByRole("region", { name: "Editor" });
    const properties = await within(editor).findByRole("group", { name: "Properties" });
    const trigger = within(properties).getByRole("button", { name: "Properties" });
    expect(properties).toHaveAttribute("data-open");
    // Tags are rendered in their own row in written order, not hoisted into the trigger.
    expect(within(trigger).queryByRole("button", { name: "#work" })).toBeNull();
    const termLabels = Array.from(properties.querySelectorAll("dt")).map((dt) => dt.textContent);
    expect(termLabels).toEqual(["title", "tags", "status"]);

    const workPill = within(properties).getByRole("button", { name: "#work" });
    expect(within(properties).queryByText("##work")).not.toBeInTheDocument();

    // Clicking the tag pill does not toggle the panel, and opens Cmd+K pre-filled with `tag:work`.
    fireEvent.click(workPill);
    expect(properties).toHaveAttribute("data-open");
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    const palette = await screen.findByRole("dialog", { name: "Command palette" });
    expect(within(palette).getByRole("combobox")).toHaveValue("tag:work");
    expect(await within(palette).findByRole("option", { name: /launch\.md/ })).toBeInTheDocument();
  });
});
