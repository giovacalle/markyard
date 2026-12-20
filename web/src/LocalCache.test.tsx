import { EditorView } from "@codemirror/view";
import { onlineManager } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { App } from "./App";
import {
  readAllCachedFolders,
  readCachedAccount,
  readCachedFile,
  readCachedVaultIndex,
  removeCachedVaultIndexImage,
  upsertCachedVaultIndexImage,
  writeCachedFile,
  writeCachedFolder,
  writeCachedRoot,
  writeCachedSession,
} from "./localCache";
import { CLOUD_STATE_STAMP_KEY } from "./cloudStateStamp";

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  server.resetHandlers();
  history.replaceState(null, "", "/");
});

afterAll(() => {
  server.close();
});

const MODIFIED = "2026-11-20T12:00:00.000Z";

function node(id: string, name: string, kind: "folder" | "markdown" | "other") {
  return { id, name, kind, modifiedTime: MODIFIED };
}

/**
 * Holds a handler's answer until the test releases it. Every held request gets its own `Response`
 * from `respond`: the app may send the same request more than once, and MSW cannot serve one
 * `Response` body twice.
 */
function gate() {
  let release!: (respond: () => Response) => void;
  const released = new Promise<() => Response>((resolve) => {
    release = resolve;
  });
  return { handler: async () => (await released)(), release };
}

function getEditorTextbox(region: HTMLElement): HTMLElement {
  const host = region.querySelector('[data-testid="editor-host"]');
  const shadow = host?.shadowRoot;
  const textbox = shadow?.querySelector<HTMLElement>('[role="textbox"][aria-label="Note text"]');
  if (!textbox) {
    throw new Error("CodeMirror textbox not found inside shadow root");
  }
  return textbox;
}

async function getEditorView(region: HTMLElement): Promise<EditorView> {
  await vi.waitFor(() => getEditorTextbox(region));
  const view = EditorView.findFromDOM(getEditorTextbox(region));
  if (!view) {
    throw new Error("CodeMirror EditorView not found on textbox");
  }
  return view;
}

async function enterEditor(): Promise<HTMLElement> {
  const preview = await screen.findByRole("region", { name: "Preview" });
  const canvas = await within(preview).findByTestId("editor-canvas");
  fireEvent.click(canvas);
  return screen.findByRole("region", { name: "Editor" });
}

describe("local IndexedDB read cache (Dexie)", () => {
  it("opens cached dashboard, tree, and notes immediately when offline", async () => {
    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
      http.get("/api/folders/root-id/children", () =>
        HttpResponse.json({
          nodes: [node("a-id", "alpha.md", "markdown"), node("b-id", "beta.md", "markdown")],
        }),
      ),
      http.get(
        "/api/files/a-id/content",
        () => new HttpResponse("# Alpha cached", { status: 200, headers: { ETag: '"e-a"' } }),
      ),
      http.get(
        "/api/files/b-id/content",
        () => new HttpResponse("# Beta cached", { status: 200, headers: { ETag: '"e-b"' } }),
      ),
    );

    const first = render(<App />);
    const alphaItem = await screen.findByRole("treeitem", { name: /alpha\.md/ });
    fireEvent.click(alphaItem);
    const preview = await screen.findByRole("region", { name: "Preview" });
    expect(
      await within(preview).findByRole("heading", { level: 3, name: "Alpha cached" }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("treeitem", { name: /beta\.md/ }));
    expect(
      await within(preview).findByRole("heading", { level: 3, name: "Beta cached" }),
    ).toBeInTheDocument();

    // Wait for Dexie background writes to settle before simulating a cold offline reopen.
    await vi.waitFor(async () => {
      expect(await readCachedFile("b-id")).toEqual({ text: "# Beta cached", revision: '"e-b"' });
    });
    first.unmount();

    // Now simulate completely offline reopen at /?file=b-id.
    server.use(
      http.get("/api/session", () => HttpResponse.error()),
      http.get("/api/root", () => HttpResponse.error()),
      http.get("/api/folders/:id/children", () => HttpResponse.error()),
      http.get("/api/files/:id/content", () => HttpResponse.error()),
    );

    render(<App />);
    expect(await screen.findByRole("treeitem", { name: /alpha\.md/ })).toBeInTheDocument();
    const offlinePreview = await screen.findByRole("region", { name: "Preview" });
    expect(
      await within(offlinePreview).findByRole("heading", { level: 3, name: "Beta cached" }),
    ).toBeInTheDocument();
    expect(await screen.findByText("Offline — showing cached notes")).toBeInTheDocument();
    expect(within(offlinePreview).getByRole("banner")).toHaveAttribute("data-offline", "true");

    // Switching to another previously viewed note also works offline from IndexedDB.
    fireEvent.click(screen.getByRole("treeitem", { name: /alpha\.md/ }));
    expect(
      await within(offlinePreview).findByRole("heading", { level: 3, name: "Alpha cached" }),
    ).toBeInTheDocument();
  });

  it("renders cached data immediately while Drive revalidates in the background", async () => {
    await writeCachedSession("owner@example.com");
    await writeCachedRoot(node("root-id", "Notes", "folder"));
    await writeCachedFolder("root-id", [node("a-id", "old.md", "markdown")]);
    await writeCachedFile("a-id", "# Old cached version", '"e-1"');
    history.replaceState(null, "", "/?file=a-id");

    const childrenGate = gate();
    const contentGate = gate();

    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
      http.get("/api/folders/root-id/children", childrenGate.handler),
      http.get("/api/files/a-id/content", contentGate.handler),
    );

    render(<App />);

    // Both cached tree and cached note content appear before Drive responds.
    expect(await screen.findByRole("treeitem", { name: /old\.md/ })).toBeInTheDocument();
    const preview = await screen.findByRole("region", { name: "Preview" });
    expect(
      await within(preview).findByRole("heading", { level: 3, name: "Old cached version" }),
    ).toBeInTheDocument();

    // Background Drive responses arrive with fresher tree and note content.
    childrenGate.release(() =>
      HttpResponse.json({
        nodes: [node("a-id", "old.md", "markdown"), node("new-id", "fresh.md", "markdown")],
      }),
    );
    contentGate.release(
      () => new HttpResponse("# Fresh from Drive", { status: 200, headers: { ETag: '"e-2"' } }),
    );

    expect(await screen.findByRole("treeitem", { name: /fresh\.md/ })).toBeInTheDocument();
    expect(
      await within(preview).findByRole("heading", { level: 3, name: "Fresh from Drive" }),
    ).toBeInTheDocument();
  });

  it("never overwrites unsaved local edits when background Drive revalidation finishes", async () => {
    await writeCachedSession("owner@example.com");
    await writeCachedRoot(node("root-id", "Notes", "folder"));
    await writeCachedFolder("root-id", [node("a-id", "alpha.md", "markdown")]);
    await writeCachedFile("a-id", "# Cached", '"e-1"');
    history.replaceState(null, "", "/?file=a-id");

    const contentGate = gate();
    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
      http.get("/api/folders/root-id/children", () =>
        HttpResponse.json({ nodes: [node("a-id", "alpha.md", "markdown")] }),
      ),
      http.get("/api/files/a-id/content", contentGate.handler),
    );

    render(<App />);
    const editor = await enterEditor();
    const view = await getEditorView(editor);
    act(() => {
      view.dispatch({ changes: { from: 0, to: "# Cached".length, insert: "# My unsaved edit" } });
    });

    // Background revalidation returns newer content on Drive.
    contentGate.release(
      () => new HttpResponse("# Changed remotely", { status: 200, headers: { ETag: '"e-2"' } }),
    );

    // Give React/Query a tick to process the response.
    await vi.waitFor(async () => {
      expect(await readCachedFile("a-id")).toEqual({
        text: "# Changed remotely",
        revision: '"e-2"',
      });
    });

    // The active editor keeps the user's unsaved text untouched.
    expect(view.state.doc.toString()).toBe("# My unsaved edit");
    expect(within(editor).getByRole("status")).toHaveTextContent("Unsaved changes");
  });

  it("updates IndexedDB after saving and creating a note", async () => {
    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
      http.get("/api/folders/root-id/children", () => HttpResponse.json({ nodes: [] })),
      http.post("/api/folders/root-id/files", async ({ request }) => {
        const body = (await request.json()) as { name: string };
        return HttpResponse.json(node("created-1", body.name, "markdown"), {
          status: 201,
          headers: { ETag: '"e-created"' },
        });
      }),
      http.put(
        "/api/files/created-1/content",
        () => new HttpResponse(null, { status: 204, headers: { ETag: '"e-saved"' } }),
      ),
    );

    const first = render(<App />);
    await screen.findByText("This folder is empty.");

    fireEvent.click(screen.getByRole("button", { name: "Create a note" }));

    const editor = await screen.findByRole("region", { name: "Editor" });
    const view = await getEditorView(editor);
    act(() => {
      view.dispatch({ changes: { from: 0, to: 0, insert: "# Saved locally too" } });
    });
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    await vi.waitFor(() => {
      expect(within(editor).getByRole("status")).toHaveTextContent("Saved");
    });

    await vi.waitFor(async () => {
      expect(await readCachedFile("created-1")).toEqual({
        text: "# Saved locally too",
        revision: '"e-saved"',
      });
    });
    first.unmount();

    // Reopen offline: the newly created & saved note is available in the tree and preview.
    server.use(
      http.get("/api/session", () => HttpResponse.error()),
      http.get("/api/root", () => HttpResponse.error()),
      http.get("/api/folders/:id/children", () => HttpResponse.error()),
      http.get("/api/files/:id/content", () => HttpResponse.error()),
    );

    render(<App />);
    expect(await screen.findByRole("treeitem", { name: /Untitled\.md/ })).toBeInTheDocument();
    const offlinePreview = await screen.findByRole("region", { name: "Preview" });
    expect(
      await within(offlinePreview).findByRole("heading", { level: 3, name: "Saved locally too" }),
    ).toBeInTheDocument();
  });

  it("clears IndexedDB on sign out and when the session ends (401)", async () => {
    await writeCachedSession("owner@example.com");
    await writeCachedRoot(node("root-id", "Notes", "folder"));
    await writeCachedFolder("root-id", [node("a-id", "secret.md", "markdown")]);
    await writeCachedFile("a-id", "# Secret", '"e-1"');

    server.use(
      http.get("/api/session", () =>
        HttpResponse.json({ code: "session_ended", message: "Ended" }, { status: 401 }),
      ),
    );

    const first = render(<App />);
    expect(await screen.findByRole("region", { name: "Sign in" })).toBeInTheDocument();
    await vi.waitFor(async () => {
      expect(await readCachedAccount()).toBeUndefined();
      expect(await readCachedFile("a-id")).toBeUndefined();
    });
    first.unmount();

    // Subsequent offline boot must not show the previous user's cached notes.
    server.use(http.get("/api/session", () => HttpResponse.error()));
    render(<App />);
    expect(await screen.findByText("Unable to reach the server.")).toBeInTheDocument();
    expect(screen.queryByText("secret.md")).not.toBeInTheDocument();
  });

  it("does not cache a vault listing still in flight at sign out", async () => {
    await writeCachedSession("owner@example.com");
    await writeCachedRoot(node("root-id", "Notes", "folder"));
    await writeCachedFolder("root-id", [node("a-id", "old.md", "markdown")]);

    let active = true;
    const listingSignals: AbortSignal[] = [];
    const childrenGate = gate();
    server.use(
      http.get("/api/session", () =>
        active
          ? HttpResponse.json({ email: "owner@example.com" })
          : HttpResponse.json({ code: "signed_out", message: "Signed out" }, { status: 401 }),
      ),
      http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
      http.get("/api/folders/root-id/children", ({ request }) => {
        listingSignals.push(request.signal);
        return childrenGate.handler();
      }),
      http.post("/api/auth/logout", () => {
        active = false;
        return new HttpResponse(null, { status: 204 });
      }),
    );

    render(<App />);
    expect(await screen.findByRole("treeitem", { name: /old\.md/ })).toBeInTheDocument();
    await vi.waitFor(() => {
      expect(listingSignals.length).toBeGreaterThan(0);
    });

    fireEvent.click(await screen.findByRole("button", { name: /Account: owner@example\.com/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("link", { name: "Sign in with Google" })).toBeInTheDocument();
    await vi.waitFor(() => {
      expect(listingSignals.every((signal) => signal.aborted)).toBe(true);
    });

    // Drive answers the listing requested before sign out.
    childrenGate.release(() =>
      HttpResponse.json({ nodes: [node("secret-id", "secret.md", "markdown")] }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    expect(await readAllCachedFolders()).toEqual([]);
  });

  it("clears cached notes when a different account signs in and requests persistent storage", async () => {
    await writeCachedSession("old@example.com");
    await writeCachedRoot(node("old-root", "Old", "folder"));
    await writeCachedFile("old-file", "# Old user", '"e-old"');

    const persistMock = vi.fn().mockResolvedValue(true);
    const originalStorage = navigator.storage;
    Object.defineProperty(navigator, "storage", {
      configurable: true,
      value: { persist: persistMock },
    });

    try {
      server.use(
        http.get("/api/session", () => HttpResponse.json({ email: "new@example.com" })),
        http.get("/api/root", () => HttpResponse.json(node("new-root", "New Notes", "folder"))),
        http.get("/api/folders/new-root/children", () => HttpResponse.json({ nodes: [] })),
      );

      render(<App />);
      expect(await screen.findByText("new@example.com")).toBeInTheDocument();

      await vi.waitFor(async () => {
        expect(await readCachedFile("old-file")).toBeUndefined();
        expect((await readCachedAccount())?.email).toBe("new@example.com");
      });
      expect(persistMock).toHaveBeenCalled();
    } finally {
      Object.defineProperty(navigator, "storage", {
        configurable: true,
        value: originalStorage,
      });
    }
  });

  it("caches the display name and opens offline with it; an account switch drops the sync stamp", async () => {
    await writeCachedSession("owner@example.com", "Alex Rivera");
    await writeCachedRoot(node("root-id", "Notes", "folder"));
    expect(await readCachedAccount()).toMatchObject({
      email: "owner@example.com",
      name: "Alex Rivera",
    });

    server.use(
      http.get("/api/session", () => HttpResponse.error()),
      http.get("/api/root", () => HttpResponse.error()),
      http.get("/api/folders/:id/children", () => HttpResponse.error()),
    );
    render(<App />);
    expect(
      await screen.findByRole("button", { name: "Account: Alex Rivera (owner@example.com)" }),
    ).toBeInTheDocument();

    localStorage.setItem(CLOUD_STATE_STAMP_KEY, "9000");
    await writeCachedSession("other@example.com");
    expect(localStorage.getItem(CLOUD_STATE_STAMP_KEY)).toBeNull();
    expect((await readCachedAccount())?.name).toBeUndefined();
  });

  it("renders relative attachment images and broken-ref reasons offline after a reload", async () => {
    const noteText = [
      "![Relative Pixel](../_attachments/pixel.png)",
      "![Root Pixel](/_attachments/pixel.png)",
      "![Spaced Image](<../_attachments/my shot.png>)",
      "![Legacy Pixel](/api/files/img-pixel/blob)",
      "![Missing Image](../_attachments/missing.png)",
    ].join("\n\n");

    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/changes/start-token", () => HttpResponse.json({ startPageToken: "t-1" })),
      http.get("/api/root", () => HttpResponse.json(node("root-id", "Vault", "folder"))),
      http.get("/api/folders/root-id/children", () =>
        HttpResponse.json({
          nodes: [node("notes-id", "Notes", "folder"), node("att-id", "_attachments", "folder")],
        }),
      ),
      http.get("/api/folders/notes-id/children", () =>
        HttpResponse.json({
          nodes: [node("img-note", "Images.md", "markdown")],
        }),
      ),
      http.get(
        "/api/files/img-note/content",
        () => new HttpResponse(noteText, { status: 200, headers: { ETag: '"e-img"' } }),
      ),
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root-id",
          folders: [
            { id: "notes-id", name: "Notes", parentId: "root-id", modifiedTime: MODIFIED },
            { id: "att-id", name: "_attachments", parentId: "root-id", modifiedTime: MODIFIED },
          ],
          files: [
            { id: "img-note", name: "Images.md", parentId: "notes-id", modifiedTime: MODIFIED },
          ],
          images: [
            {
              id: "img-pixel",
              name: "pixel.png",
              parentId: "att-id",
              modifiedTime: MODIFIED,
              createdTime: MODIFIED,
            },
            {
              id: "img-spaced",
              name: "my shot.png",
              parentId: "att-id",
              modifiedTime: MODIFIED,
              createdTime: MODIFIED,
            },
          ],
          truncated: false,
        }),
      ),
    );

    history.replaceState(null, "", "/?file=img-note");
    const first = render(<App />);
    const onlinePreview = await screen.findByRole("region", { name: "Preview" });
    await vi.waitFor(() => {
      const rel = within(onlinePreview).getByRole("img", { name: "Relative Pixel" });
      expect(rel.tagName).toBe("IMG");
      expect(rel).toHaveAttribute("src", "/api/files/img-pixel/blob");
    });
    expect(within(onlinePreview).getByRole("img", { name: "Missing Image" })).toHaveTextContent(
      "Image not found: Missing Image",
    );

    // Let background IndexedDB writes settle before simulating an offline reload.
    await vi.waitFor(async () => {
      expect(await readCachedFile("img-note")).toEqual({ text: noteText, revision: '"e-img"' });
      expect((await readCachedVaultIndex())?.images).toHaveLength(2);
    });
    first.unmount();

    // Cold reload while completely offline.
    server.use(
      http.get("/api/session", () => HttpResponse.error()),
      http.get("/api/changes/start-token", () => HttpResponse.error()),
      http.get("/api/root", () => HttpResponse.error()),
      http.get("/api/folders/:id/children", () => HttpResponse.error()),
      http.get("/api/files/:id/content", () => HttpResponse.error()),
      http.get("/api/vault/index", () => HttpResponse.error()),
    );

    history.replaceState(null, "", "/?file=img-note");
    render(<App />);
    const offlinePreview = await screen.findByRole("region", { name: "Preview" });

    await vi.waitFor(() => {
      const rel = within(offlinePreview).getByRole("img", { name: "Relative Pixel" });
      expect(rel.tagName).toBe("IMG");
      expect(rel).toHaveAttribute("src", "/api/files/img-pixel/blob");
    });
    expect(within(offlinePreview).getByRole("img", { name: "Root Pixel" })).toHaveAttribute(
      "src",
      "/api/files/img-pixel/blob",
    );
    expect(within(offlinePreview).getByRole("img", { name: "Spaced Image" })).toHaveAttribute(
      "src",
      "/api/files/img-spaced/blob",
    );
    expect(within(offlinePreview).getByRole("img", { name: "Legacy Pixel" })).toHaveAttribute(
      "src",
      "/api/files/img-pixel/blob",
    );
    expect(within(offlinePreview).getByRole("img", { name: "Missing Image" })).toHaveTextContent(
      "Image not found: Missing Image",
    );

    // Incremental image upsert/remove and account switch keep the persisted vault index accurate.
    await upsertCachedVaultIndexImage({
      id: "img-new",
      name: "added.png",
      parentId: "att-id",
      modifiedTime: MODIFIED,
      createdTime: MODIFIED,
    });
    expect((await readCachedVaultIndex())?.images?.map((img) => img.id)).toContain("img-new");
    await removeCachedVaultIndexImage("img-new");
    expect((await readCachedVaultIndex())?.images?.map((img) => img.id)).not.toContain("img-new");
    await writeCachedSession("other@example.com");
    expect(await readCachedVaultIndex()).toBeUndefined();
  });

  it("shows an unavailable reason instead of staying pending when the vault index fails and nothing is cached", async () => {
    await writeCachedSession("owner@example.com");
    await writeCachedRoot(node("root-id", "Vault", "folder"));
    await writeCachedFolder("root-id", [node("notes-id", "Notes", "folder")]);
    await writeCachedFolder("notes-id", [node("img-note", "Images.md", "markdown")]);
    await writeCachedFile(
      "img-note",
      [
        "![Relative Pixel](../_attachments/pixel.png)",
        "![Legacy Pixel](/api/files/img-pixel/blob)",
      ].join("\n\n"),
      '"e-img"',
    );

    server.use(
      http.get("/api/session", () => HttpResponse.error()),
      http.get("/api/changes/start-token", () => HttpResponse.error()),
      http.get("/api/root", () => HttpResponse.error()),
      http.get("/api/folders/:id/children", () => HttpResponse.error()),
      http.get("/api/files/:id/content", () => HttpResponse.error()),
      http.get("/api/vault/index", () => HttpResponse.error()),
    );

    history.replaceState(null, "", "/?file=img-note");
    const rendered = render(<App />);
    const preview = await screen.findByRole("region", { name: "Preview" });

    await vi.waitFor(() => {
      expect(within(preview).getByRole("img", { name: "Relative Pixel" })).toHaveTextContent(
        "Image index unavailable: Relative Pixel",
      );
    });
    const legacy = within(preview).getByRole("img", { name: "Legacy Pixel" });
    expect(legacy.tagName).toBe("IMG");
    expect(legacy).toHaveAttribute("src", "/api/files/img-pixel/blob");
    rendered.unmount();

    // Also verify when React Query pauses the query offline (`navigator.onLine === false`).
    onlineManager.setOnline(false);
    try {
      render(<App />);
      const pausedPreview = await screen.findByRole("region", { name: "Preview" });
      await vi.waitFor(() => {
        expect(
          within(pausedPreview).getByRole("img", { name: "Relative Pixel" }),
        ).toHaveTextContent("Image index unavailable: Relative Pixel");
      });
    } finally {
      onlineManager.setOnline(true);
    }
  });
});
