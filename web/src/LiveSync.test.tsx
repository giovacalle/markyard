import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { App } from "./App";
import { AUTOSAVE_DELAY_MS, preloadEditor } from "./components/DocumentView";
import {
  readCachedFile,
  readChangesState,
  readPendingWrite,
  updateChangesState,
  upsertPendingWrite,
  writeCachedFile,
  writeCachedSession,
} from "./localCache";
import { getOpenFileId } from "./openDocument";
import { findNoteText } from "./test-editor";
import { VAULT_PIN_STORAGE_KEY } from "./vaultSync";

const server = setupServer();

beforeAll(async () => {
  server.listen({ onUnhandledFrame: "error" });
  await preloadEditor();
});

afterEach(() => {
  server.resetHandlers();
  localStorage.clear();
  history.replaceState(null, "", "/");
  vi.restoreAllMocks();
});

afterAll(() => {
  server.close();
});

const MODIFIED = "2026-11-20T12:00:00.000Z";

function node(id: string, name: string, kind: "folder" | "markdown" | "other") {
  return { id, name, kind, modifiedTime: MODIFIED };
}

function contentResponse(body: string, etag: string) {
  return new HttpResponse(body, {
    status: 200,
    headers: { "Content-Type": "application/octet-stream", ETag: etag },
  });
}

function signedIn(nodes = [node("doc-1", "a.md", "markdown")]) {
  server.use(
    http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
    http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
    http.get("/api/folders/root-id/children", () => HttpResponse.json({ nodes })),
  );
}

/**
 * The changes feed resumes from `t1`. Each call to the returned `report` queues changes for the
 * next poll; every other poll reports nothing new.
 */
async function changesFeed(initial: unknown[] = []): Promise<(changes: unknown[]) => void> {
  await writeCachedSession("owner@example.com");
  await updateChangesState({ startPageToken: "t1" });
  let queued = initial;
  let poll = 0;
  server.use(
    http.get("/api/changes/start-token", () => HttpResponse.json({ startPageToken: "t1" })),
    http.get("/api/changes", () => {
      const changes = queued;
      queued = [];
      poll += 1;
      return HttpResponse.json({ nextPageToken: `t${poll + 1}`, hasMore: false, changes });
    }),
  );
  return (changes) => {
    queued = changes;
  };
}

function externalChange(fileId: string, name: string) {
  return {
    fileId,
    removed: false,
    time: new Date().toISOString(),
    node: node(fileId, name, "markdown"),
    parentIds: ["root-id"],
  };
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

async function enterEditor(): Promise<HTMLElement> {
  return screen.findByRole("region", { name: "Editor" });
}

function pressSave() {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true }),
    );
  });
}

function openInspector(): HTMLElement {
  fireEvent.click(screen.getAllByRole("button", { name: /^Sync status/ })[0]);
  return screen.getByRole("dialog", { name: "Sync & offline" });
}

describe("live Drive sync", () => {
  it("refreshes the open note quietly when Drive changed it and nothing is unsaved", async () => {
    history.replaceState(null, "", "/?file=doc-1");
    signedIn();
    const report = await changesFeed();
    let reads = 0;
    server.use(
      http.get("/api/files/doc-1/content", () => {
        reads += 1;
        return reads === 1 ? contentResponse("mine", '"r1"') : contentResponse("theirs", '"r2"');
      }),
    );

    render(<App />);
    const preview = await screen.findByRole("region", { name: "Editor" });
    await findNoteText(preview, "mine");

    report([externalChange("doc-1", "a.md")]);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(await screen.findByText("Updated from Drive")).toBeInTheDocument();
    await findNoteText(preview, "theirs");
    expect(screen.queryByText("This note was updated on Drive")).not.toBeInTheDocument();
  });

  describe("downloading a note's text only when it changed", () => {
    /** Serves doc-1 the way the BFF does, listing every text it sends. */
    function serveNote(note: { text: string; etag: string }) {
      const sent: string[] = [];
      let reads = 0;
      server.use(
        http.get("/api/files/doc-1/content", ({ request }) => {
          reads += 1;
          if (request.headers.get("If-None-Match") === note.etag) {
            return new HttpResponse(null, { status: 304, headers: { ETag: note.etag } });
          }
          sent.push(note.text);
          return contentResponse(note.text, note.etag);
        }),
      );
      return { sent, reads: () => reads };
    }

    it("downloads an external edit of the open note once", async () => {
      history.replaceState(null, "", "/?file=doc-1");
      signedIn();
      const report = await changesFeed();
      const note = { text: "mine", etag: '"r1"' };
      const { sent } = serveNote(note);

      render(<App />);
      const preview = await screen.findByRole("region", { name: "Editor" });
      await findNoteText(preview, "mine");

      Object.assign(note, { text: "theirs", etag: '"r2"' });
      report([externalChange("doc-1", "a.md")]);
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });

      await findNoteText(preview, "theirs");
      expect(sent).toEqual(["mine", "theirs"]);
      expect(await readCachedFile("doc-1")).toEqual({ text: "theirs", revision: '"r2"' });
    });

    it("does not save over an external edit when typing starts before the note was compared", async () => {
      history.replaceState(null, "", "/?file=doc-1");
      signedIn();
      await changesFeed();
      // As the database upgrade leaves it: a text without a revision.
      await writeCachedFile("doc-1", "old", "");
      const note = { text: "theirs", etag: '"r2"' };
      let answer!: () => void;
      const answered = new Promise<void>((resolve) => {
        answer = resolve;
      });
      const saves: (string | null)[] = [];
      server.use(
        http.get("/api/files/doc-1/content", async () => {
          await answered;
          return contentResponse(note.text, note.etag);
        }),
        http.put("/api/files/doc-1/content", async ({ request }) => {
          saves.push(request.headers.get("If-Match"));
          note.text = await request.text();
          return new HttpResponse(null, { status: 204, headers: { ETag: '"r3"' } });
        }),
      );

      render(<App />);
      const view = await findNoteText(await screen.findByRole("region", { name: "Editor" }), "old");
      act(() => view.dispatch({ changes: { from: 3, insert: " and mine" } }));
      answer();
      await vi.waitFor(async () => expect((await readCachedFile("doc-1"))?.revision).toBe('"r2"'));
      pressSave();

      expect(await screen.findByText(/This note changed on Drive/)).toBeInTheDocument();
      expect(saves).toEqual([]);
      expect(note.text).toBe("theirs");
      expect(await readPendingWrite("doc-1")).toMatchObject({ text: "old and mine" });
    });

    it("opens a stored note without downloading it again when it did not change", async () => {
      history.replaceState(null, "", "/?file=doc-1");
      signedIn();
      await changesFeed();
      await writeCachedFile("doc-1", "stored", '"r1"');
      const { sent, reads } = serveNote({ text: "stored", etag: '"r1"' });

      render(<App />);
      await findNoteText(await screen.findByRole("region", { name: "Editor" }), "stored");
      await vi.waitFor(() => expect(reads()).toBeGreaterThan(0));
      expect(sent).toEqual([]);
    });

    it("asks for the whole note while a local edit of it waits for upload", async () => {
      history.replaceState(null, "", "/?file=doc-1");
      signedIn();
      await changesFeed();
      await upsertPendingWrite("doc-1", "my edit", '"r1"', "stored");
      const { sent } = serveNote({ text: "stored", etag: '"r1"' });
      server.use(
        http.put("/api/files/doc-1/content", () =>
          HttpResponse.json({ code: "drive_unreachable", message: "Down" }, { status: 502 }),
        ),
      );

      render(<App />);
      await findNoteText(await screen.findByRole("region", { name: "Editor" }), "my edit");
      await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0));
    });
  });

  it("shows 'Updated from Drive' as a ui-sdk toast and dismisses it when another note opens", async () => {
    history.replaceState(null, "", "/?file=doc-1");
    signedIn([node("doc-1", "a.md", "markdown"), node("doc-2", "b.md", "markdown")]);
    const report = await changesFeed();
    let reads = 0;
    server.use(
      http.get("/api/files/doc-1/content", () => {
        reads += 1;
        return reads === 1 ? contentResponse("mine", '"r1"') : contentResponse("theirs", '"r2"');
      }),
      http.get("/api/files/doc-2/content", () => contentResponse("other", '"r1"')),
    );

    render(<App />);
    const preview = await screen.findByRole("region", { name: "Editor" });
    await findNoteText(preview, "mine");

    report([externalChange("doc-1", "a.md")]);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    const message = await screen.findByText("Updated from Drive");
    const region = screen.getByRole("region", { name: "Notifications" });
    expect(region).toContainElement(message);
    expect(message.closest('[data-slot="toast"]')).not.toBeNull();

    fireEvent.click(await screen.findByRole("treeitem", { name: /b\.md/ }));
    await findNoteText(document.body, "other");
    await vi.waitFor(() => expect(screen.queryByText("Updated from Drive")).toBeNull());
  });

  it("centers the toast region on the note column, not on the window", async () => {
    history.replaceState(null, "", "/?file=doc-1");
    signedIn([node("doc-1", "a.md", "markdown")]);
    const report = await changesFeed();
    let reads = 0;
    server.use(
      http.get("/api/files/doc-1/content", () => {
        reads += 1;
        return reads === 1 ? contentResponse("mine", '"r1"') : contentResponse("theirs", '"r2"');
      }),
    );
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        const column = this.dataset.slot === "document-column";
        return DOMRect.fromRect(column ? { x: 288, y: 56, width: 992, height: 744 } : {});
      });

    render(<App />);
    const preview = await screen.findByRole("region", { name: "Editor" });
    await findNoteText(preview, "mine");

    report([externalChange("doc-1", "a.md")]);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    await screen.findByText("Updated from Drive");
    const region = screen.getByRole("region", { name: "Notifications" });
    expect(region.style.getPropertyValue("left")).toBe("784px");
    rect.mockRestore();
  });

  it("warns with Reload and Compare & Merge when Drive changed a note with unsaved edits", async () => {
    history.replaceState(null, "", "/?file=doc-1");
    signedIn();
    const report = await changesFeed();
    let reads = 0;
    server.use(
      http.get("/api/files/doc-1/content", () => {
        reads += 1;
        return reads === 1 ? contentResponse("start", '"r1"') : contentResponse("theirs", '"r2"');
      }),
    );

    render(<App />);
    const editor = await enterEditor();
    const view = await getEditorView(editor);
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe("start"));
    act(() => {
      view.dispatch({ changes: { from: 0, to: 5, insert: "my draft" } });
    });
    // The focus poll reports the change while the draft is still unsaved.
    report([externalChange("doc-1", "a.md")]);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    const banner = await screen.findByText("This note was updated on Drive");
    const alert = banner.closest<HTMLElement>('[role="alert"]')!;
    expect(within(alert).getByRole("button", { name: "Reload" })).toBeInTheDocument();
    expect(view.state.doc.toString()).toBe("my draft");

    fireEvent.click(within(alert).getByRole("button", { name: "Compare & Merge" }));
    expect(await screen.findByRole("region", { name: /merge/i })).toBeInTheDocument();
  });

  describe("with the vault kept offline", () => {
    /** The open note, with vault sync pulling a newer version of it when `pull` is called. */
    async function openPinnedNote() {
      history.replaceState(null, "", "/?file=doc-1");
      localStorage.setItem(VAULT_PIN_STORAGE_KEY, "1");
      signedIn();
      await changesFeed();
      const drive = { text: "start", revision: 1, modifiedTime: MODIFIED };
      const etag = () => `"r${drive.revision}"`;
      server.use(
        http.get("/api/files/doc-1/content", () => contentResponse(drive.text, etag())),
        http.put("/api/files/doc-1/content", async ({ request }) => {
          if (request.headers.get("If-Match") !== etag()) {
            return HttpResponse.json({ code: "conflict", message: "Changed" }, { status: 412 });
          }
          drive.text = await request.text();
          drive.revision += 1;
          return new HttpResponse(null, { status: 204, headers: { ETag: etag() } });
        }),
        http.get("/api/vault/index", () =>
          HttpResponse.json({
            rootId: "root-id",
            folders: [],
            files: [
              { id: "doc-1", name: "a.md", parentId: "root-id", modifiedTime: drive.modifiedTime },
            ],
            images: [],
            truncated: false,
          }),
        ),
      );
      render(<App />);
      const view = await getEditorView(await enterEditor());
      await vi.waitFor(() => expect(view.state.doc.toString()).toBe("start"));
      const text = async () => (await getEditorView(await enterEditor())).state.doc.toString();
      const type = async (next: string) => {
        const current = await getEditorView(await enterEditor());
        act(() => {
          current.dispatch({ changes: { from: 0, to: current.state.doc.length, insert: next } });
        });
      };
      const pull = async (next: string) => {
        drive.text = next;
        drive.revision += 1;
        drive.modifiedTime = "2099-01-01T00:00:00.000Z";
        const inspector = openInspector();
        fireEvent.click(await within(inspector).findByRole("button", { name: "Sync vault now" }));
        await vi.waitFor(async () => expect((await readCachedFile("doc-1"))?.text).toBe(next));
      };
      return { drive, text, type, pull };
    }

    it("shows a pulled version of a note edited here, says so, and saves on top of it", async () => {
      const { drive, text, type, pull } = await openPinnedNote();
      await type("mine");
      pressSave();
      await vi.waitFor(() => expect(drive.text).toBe("mine"));
      // Vault sync skips the note until the answer to this save is stored.
      await vi.waitFor(async () => expect(await readPendingWrite("doc-1")).toBeUndefined());

      await pull("mine + theirs");
      expect(await screen.findByText("Updated from Drive")).toBeInTheDocument();
      await vi.waitFor(async () => expect(await text()).toBe("mine + theirs"));

      await type("mine + theirs + more");
      pressSave();
      await vi.waitFor(() => expect(drive.text).toBe("mine + theirs + more"));
    });

    it("warns about a version pulled under a draft, and shows it once the draft is undone", async () => {
      const { text, type, pull } = await openPinnedNote();
      // The text must stay an unsaved draft however long the pull takes.
      const setTimer = window.setTimeout;
      vi.spyOn(window, "setTimeout").mockImplementation(((
        run: TimerHandler,
        ms?: number,
        ...args: unknown[]
      ) => (ms === AUTOSAVE_DELAY_MS ? 0 : setTimer(run, ms, ...args))) as typeof setTimeout);
      await type("start!");
      await pull("theirs");
      expect(await screen.findByText("This note was updated on Drive")).toBeInTheDocument();
      expect(await text()).toBe("start!");

      await type("start");
      await vi.waitFor(async () => expect(await text()).toBe("theirs"));
    });
  });

  it("lists notes recently updated on Drive in the empty workspace and opens them", async () => {
    signedIn([node("doc-1", "a.md", "markdown"), node("doc-2", "Shared plan.md", "markdown")]);
    await changesFeed([externalChange("doc-2", "Shared plan.md")]);
    server.use(http.get("/api/files/doc-2/content", () => contentResponse("plan", '"r1"')));

    render(<App />);
    const section = await screen.findByRole("region", { name: "Recently updated on Drive" });
    fireEvent.click(within(section).getByRole("button", { name: /Shared plan\.md/ }));
    const view = await findNoteText(await screen.findByRole("region", { name: "Editor" }), "plan");
    expect(view.state.doc.toString()).toBe("plan");
  });

  describe("keeps a recently updated note's entry pointing at it", () => {
    const SHARED_TIME = "2026-11-20T12:30:00.000Z";

    function s3Vault() {
      const files = [
        { id: "doc-1", name: "a.md", parentId: "root-id", modifiedTime: MODIFIED },
        { id: "doc-2", name: "Shared plan.md", parentId: "root-id", modifiedTime: MODIFIED },
      ];
      server.use(
        http.get("/api/session", () =>
          HttpResponse.json({
            email: "owner@example.com",
            backend: "s3",
            capabilities: {
              revisions: false,
              thumbnails: false,
              fullTextSearch: false,
              tags: false,
              trash: false,
              changes: "snapshot",
            },
          }),
        ),
        http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
        http.get("/api/folders/root-id/children", () =>
          HttpResponse.json({
            nodes: [
              node("archive", "Archive", "folder"),
              node("doc-1", "a.md", "markdown"),
              node("doc-2", "Shared plan.md", "markdown"),
            ],
          }),
        ),
        http.get("/api/folders/archive/children", () => HttpResponse.json({ nodes: [] })),
        http.get("/api/vault/index", () =>
          HttpResponse.json({
            rootId: "root-id",
            folders: [
              { id: "archive", name: "Archive", parentId: "root-id", modifiedTime: MODIFIED },
            ],
            files,
            images: [],
            truncated: false,
          }),
        ),
        http.get("/api/files/:id/content", () => contentResponse("plan", '"r1"')),
      );
    }

    async function seedRecent(): Promise<void> {
      await writeCachedSession("owner@example.com");
      await updateChangesState({
        recent: [{ id: "doc-2", name: "Shared plan.md", parentId: "root-id", time: SHARED_TIME }],
      });
    }

    function closeNote() {
      act(() => {
        history.pushState(null, "", "/");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
    }

    async function recentButtons(): Promise<string[]> {
      const section = await screen.findByRole("region", { name: /^Recently updated/ });
      return within(section)
        .getAllByRole("button")
        .map((button) => button.querySelector("span")?.textContent ?? "");
    }

    it("follows an S3 rename, which gives the note a new id", async () => {
      s3Vault();
      await seedRecent();
      server.use(
        http.patch("/api/files/doc-2", async ({ request }) => {
          const body = (await request.json()) as { name: string };
          return HttpResponse.json(node("doc-2-renamed", body.name, "markdown"), {
            headers: { ETag: '"r2"' },
          });
        }),
      );
      history.replaceState(null, "", "/?file=doc-2");

      render(<App />);
      await screen.findByRole("region", { name: "Editor" });
      fireEvent.click(await screen.findByTitle("Click to rename"));
      const renameInput = await screen.findByRole("textbox", { name: "File name" });
      fireEvent.change(renameInput, { target: { value: "Renamed plan" } });
      fireEvent.keyDown(renameInput, { key: "Enter" });
      await vi.waitFor(() => expect(getOpenFileId()).toBe("doc-2-renamed"));

      closeNote();
      expect(await recentButtons()).toEqual(["Renamed plan.md"]);
      const section = screen.getByRole("region", { name: /^Recently updated/ });
      fireEvent.click(within(section).getByRole("button", { name: /Renamed plan\.md/ }));
      await vi.waitFor(() => expect(getOpenFileId()).toBe("doc-2-renamed"));
      await vi.waitFor(async () =>
        expect((await readChangesState())?.recent).toEqual([
          {
            id: "doc-2-renamed",
            name: "Renamed plan.md",
            parentId: "root-id",
            time: SHARED_TIME,
          },
        ]),
      );
    });

    it("follows an S3 move, which gives the note a new id", async () => {
      s3Vault();
      await seedRecent();
      server.use(
        http.patch("/api/files/doc-2", () =>
          HttpResponse.json(node("archive/doc-2", "Shared plan.md", "markdown"), {
            headers: { ETag: '"r2"' },
          }),
        ),
      );

      render(<App />);
      expect(await recentButtons()).toEqual(["Shared plan.md"]);
      fireEvent.click(await screen.findByRole("button", { name: "Actions for Shared plan.md" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Move to…" }));
      const dialog = await screen.findByRole("dialog", { name: "Move to…" });
      fireEvent.click(await within(dialog).findByRole("option", { name: "Notes / Archive" }));
      await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

      await vi.waitFor(async () =>
        expect((await readChangesState())?.recent).toEqual([
          expect.objectContaining({
            id: "archive/doc-2",
            name: "Shared plan.md",
            time: SHARED_TIME,
          }),
        ]),
      );
      const section = screen.getByRole("region", { name: /^Recently updated/ });
      fireEvent.click(within(section).getByRole("button", { name: /Shared plan\.md/ }));
      await vi.waitFor(() => expect(getOpenFileId()).toBe("archive/doc-2"));
    });

    it("follows a Drive rename, which keeps the id", async () => {
      history.replaceState(null, "", "/?file=doc-2");
      signedIn([node("doc-1", "a.md", "markdown"), node("doc-2", "Shared plan.md", "markdown")]);
      await changesFeed();
      await seedRecent();
      server.use(
        http.get("/api/files/doc-2/content", () => contentResponse("plan", '"r1"')),
        http.patch("/api/files/doc-2", async ({ request }) => {
          const body = (await request.json()) as { name: string };
          return HttpResponse.json(node("doc-2", body.name, "markdown"), {
            headers: { ETag: '"r2"' },
          });
        }),
      );

      render(<App />);
      await screen.findByRole("region", { name: "Editor" });
      fireEvent.click(await screen.findByTitle("Click to rename"));
      const renameInput = await screen.findByRole("textbox", { name: "File name" });
      fireEvent.change(renameInput, { target: { value: "Renamed plan" } });
      fireEvent.keyDown(renameInput, { key: "Enter" });
      await screen.findAllByText("Renamed plan.md");

      closeNote();
      await vi.waitFor(async () => expect(await recentButtons()).toEqual(["Renamed plan.md"]));
    });
  });

  it("follows an S3 vault by snapshot polling without calling the changes feed", async () => {
    history.replaceState(null, "", "/?file=doc-1");
    let modifiedTime = MODIFIED;
    let indexCalls = 0;
    let changesCalls = 0;
    let reads = 0;
    server.use(
      http.get("/api/session", () =>
        HttpResponse.json({
          email: "owner@example.com",
          backend: "s3",
          capabilities: {
            revisions: false,
            thumbnails: false,
            fullTextSearch: false,
            tags: false,
            trash: false,
            changes: "snapshot",
          },
        }),
      ),
      http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
      http.get("/api/folders/root-id/children", () =>
        HttpResponse.json({ nodes: [node("doc-1", "a.md", "markdown")] }),
      ),
      http.get("/api/vault/index", () => {
        indexCalls += 1;
        return HttpResponse.json({
          rootId: "root-id",
          folders: [],
          files: [{ id: "doc-1", name: "a.md", parentId: "root-id", modifiedTime }],
          images: [],
          truncated: false,
        });
      }),
      http.get("/api/changes/start-token", () => {
        changesCalls += 1;
        return HttpResponse.json(
          { code: "unsupported", message: "No delta feed" },
          { status: 501 },
        );
      }),
      http.get("/api/changes", () => {
        changesCalls += 1;
        return HttpResponse.json(
          { code: "unsupported", message: "No delta feed" },
          { status: 501 },
        );
      }),
      http.get("/api/files/doc-1/content", () => {
        reads += 1;
        return reads === 1 ? contentResponse("mine", '"r1"') : contentResponse("theirs", '"r2"');
      }),
    );

    render(<App />);
    const preview = await screen.findByRole("region", { name: "Editor" });
    await findNoteText(preview, "mine");
    await vi.waitFor(() => expect(indexCalls).toBeGreaterThanOrEqual(1));

    modifiedTime = "2026-11-20T12:05:00.000Z";
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(await screen.findByText("Updated from storage")).toBeInTheDocument();
    expect(screen.queryByText("Updated from Drive")).not.toBeInTheDocument();
    await findNoteText(preview, "theirs");
    expect(changesCalls).toBe(0);
  });
});

describe("Sync & offline inspector", () => {
  it("shows a failed upload with its exact error, and retries or discards it", async () => {
    history.replaceState(null, "", "/?file=doc-1");
    signedIn();
    await changesFeed();
    let puts = 0;
    server.use(
      http.get("/api/files/doc-1/content", () => contentResponse("start", '"r1"')),
      http.put("/api/files/doc-1/content", () => {
        puts += 1;
        return HttpResponse.json({ code: "too_large", message: "Too big" }, { status: 413 });
      }),
    );

    render(<App />);
    const editor = await enterEditor();
    const view = await getEditorView(editor);
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe("start"));
    act(() => {
      view.dispatch({ changes: { from: 0, to: 5, insert: "edited" } });
    });
    pressSave();
    await vi.waitFor(() => expect(puts).toBe(1));

    const inspector = await vi.waitFor(() => {
      const dialog = openInspector();
      expect(within(dialog).getByRole("listitem", { name: "a.md" })).toBeInTheDocument();
      return dialog;
    });
    const item = within(inspector).getByRole("listitem", { name: "a.md" });
    expect(item).toHaveTextContent("Failed");
    expect(item).toHaveTextContent("HTTP 413 too_large — Too big");

    fireEvent.click(within(item).getByRole("button", { name: "Retry a.md" }));
    await vi.waitFor(() => expect(puts).toBe(2));

    vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(
      within(within(inspector).getByRole("listitem", { name: "a.md" })).getByRole("button", {
        name: "Discard a.md",
      }),
    );
    await vi.waitFor(() =>
      expect(within(inspector).queryByRole("listitem", { name: "a.md" })).not.toBeInTheDocument(),
    );
    expect(within(inspector).getByRole("status")).toHaveTextContent("All changes synced");

    // Discarding reverts db.outbox, db.files, and the open editor back to the base text.
    await vi.waitFor(async () => {
      expect(await readPendingWrite("doc-1")).toBeUndefined();
      expect(await readCachedFile("doc-1")).toEqual({ text: "start", revision: '"r1"' });
      expect((await getEditorView(editor)).state.doc.toString()).toBe("start");
    });
    expect(within(editor).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("pins the vault offline and reports its coverage", async () => {
    signedIn([node("doc-1", "a.md", "markdown")]);
    await changesFeed();
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root-id",
          folders: [],
          files: [{ id: "doc-1", name: "a.md", parentId: "root-id", modifiedTime: MODIFIED }],
          truncated: false,
        }),
      ),
      http.get("/api/files/doc-1/content", () => contentResponse("text", '"r1"')),
    );

    render(<App />);
    await screen.findByText("a.md");
    const inspector = openInspector();
    expect(inspector).toHaveTextContent("Vault not synced for offline use yet");

    const pin = within(inspector).getByRole("switch", { name: "Pin vault offline" });
    expect(pin).toHaveAttribute("data-slot", "switch");
    fireEvent.click(pin);
    expect(localStorage.getItem(VAULT_PIN_STORAGE_KEY)).toBe("1");
    expect(await within(inspector).findByText("1 / 1 notes cached offline")).toBeInTheDocument();
    expect(within(inspector).getByText(/Last synced just now/)).toBeInTheDocument();
  });
});
