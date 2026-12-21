// UI copy follows the vault backend (#163): Drive deployments keep naming Google Drive, an S3
// deployment says "storage", and the sign-in screen (shown before the backend is known) names none.

import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { App } from "./App";
import { preloadEditor, preloadPreview } from "./components/DocumentView";
import { dismissAttachmentsMoveNotices } from "./components/MoveAttachmentsDialog";
import { updateChangesState, writeCachedSession } from "./localCache";

const server = setupServer();

beforeAll(async () => {
  server.listen({ onUnhandledFrame: "error" });
  await Promise.all([preloadPreview(), preloadEditor()]);
});

afterEach(() => {
  dismissAttachmentsMoveNotices();
  server.resetHandlers();
  localStorage.clear();
  history.replaceState(null, "", "/");
  vi.restoreAllMocks();
});

afterAll(() => {
  server.close();
});

const MODIFIED = "2026-11-20T12:00:00.000Z";
const LATER = "2026-11-20T12:05:00.000Z";

type Backend = "drive" | "s3";

function node(id: string, name: string, kind: "folder" | "markdown", modifiedTime = MODIFIED) {
  return { id, name, kind, modifiedTime };
}

function contentResponse(body: string, etag: string) {
  return new HttpResponse(body, {
    status: 200,
    headers: { "Content-Type": "application/octet-stream", ETag: etag },
  });
}

const S3_CAPABILITIES = {
  revisions: false,
  thumbnails: false,
  fullTextSearch: false,
  tags: false,
  trash: false,
  changes: "snapshot",
};

interface Vault {
  /** Makes the next change poll report `fileId` as edited elsewhere. */
  touch: (fileId: string) => void;
  /** Change polls answered so far (changes feed on Drive, index snapshots on S3). */
  polls: () => number;
}

/**
 * Signs in to a vault with `a.md` and `b.md` on `backend`. Drive reports edits made elsewhere
 * through its changes feed; S3 through a newer `modifiedTime` in the vault index snapshot.
 */
async function signedIn(backend: Backend): Promise<Vault> {
  const files = new Map([
    ["doc-1", node("doc-1", "a.md", "markdown")],
    ["doc-2", node("doc-2", "b.md", "markdown")],
  ]);
  let queued: unknown[] = [];
  let poll = 0;
  let snapshots = 0;
  await writeCachedSession("owner@example.com");
  await updateChangesState({ startPageToken: "t1" });
  server.use(
    http.get("/api/session", () =>
      HttpResponse.json(
        backend === "s3"
          ? { email: "owner@example.com", backend, capabilities: S3_CAPABILITIES }
          : { email: "owner@example.com", backend },
      ),
    ),
    http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
    http.get("/api/folders/root-id/children", () =>
      HttpResponse.json({ nodes: [...files.values()] }),
    ),
    http.get("/api/vault/index", () => {
      snapshots += 1;
      return HttpResponse.json({
        rootId: "root-id",
        folders: [],
        files: [...files.values()].map((file) => ({ ...file, parentId: "root-id" })),
        images: [],
        truncated: false,
      });
    }),
    http.get("/api/changes/start-token", () => HttpResponse.json({ startPageToken: "t1" })),
    http.get("/api/changes", () => {
      const changes = queued;
      queued = [];
      poll += 1;
      return HttpResponse.json({ nextPageToken: `t${poll + 1}`, hasMore: false, changes });
    }),
  );
  const touch = (fileId: string) => {
    const changed = { ...files.get(fileId)!, modifiedTime: LATER };
    files.set(fileId, changed);
    queued = [
      {
        fileId,
        removed: false,
        time: new Date().toISOString(),
        node: changed,
        parentIds: ["root-id"],
      },
    ];
  };
  return { touch, polls: () => (backend === "s3" ? snapshots : poll) };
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

async function editNote(text: string): Promise<HTMLElement> {
  const preview = await screen.findByRole("region", { name: "Preview" });
  fireEvent.click(await within(preview).findByTestId("editor-canvas"));
  const editor = await screen.findByRole("region", { name: "Editor" });
  const view = await getEditorView(editor);
  await vi.waitFor(() => expect(view.state.doc.toString()).toBe("start"));
  act(() => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  });
  return editor;
}

function pressSave() {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true }),
    );
  });
}

function focusWindow() {
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
}

const WORDING = {
  drive: {
    conflict: "This note changed on Drive since you opened it. Your changes are not saved.",
    reloadConfirm: "Discard your changes and load the version on Drive?",
    compareFailed: "Unable to load the Drive version to compare. Reload it, or keep editing.",
    mergeLegend: "Removed lines are the Drive version, added lines are yours.",
    inspectorConflict: "Changed on Drive — open the note to resolve",
    discardConfirm: "Discard the local changes to a.md? Drive's version stays.",
    busy: "Google Drive is busy. Your changes are saved locally and will sync when retried.",
    syncFailed: "Unable to sync to Drive. Your changes are saved locally.",
    bannerTitle: "This note was updated on Drive",
    bannerBody: "Your unsaved changes are kept. Reload Drive's version, or compare and merge.",
    recent: "Recently updated on Drive",
    rootFallback: "Drive",
    queuedAttachmentsMove: "1 attachment will move to Media once Drive responds",
  },
  s3: {
    conflict: "This note changed in storage since you opened it. Your changes are not saved.",
    reloadConfirm: "Discard your changes and load the stored version?",
    compareFailed: "Unable to load the stored version to compare. Reload it, or keep editing.",
    mergeLegend: "Removed lines are the stored version, added lines are yours.",
    inspectorConflict: "Changed in storage — open the note to resolve",
    discardConfirm: "Discard the local changes to a.md? The stored version stays.",
    busy: "Storage is busy. Your changes are saved locally and will sync when retried.",
    syncFailed: "Unable to sync to storage. Your changes are saved locally.",
    bannerTitle: "This note was updated in storage",
    bannerBody: "Your unsaved changes are kept. Reload the stored version, or compare and merge.",
    recent: "Recently updated",
    rootFallback: "Vault",
    queuedAttachmentsMove: "1 attachment will move to Media once storage responds",
  },
} as const;

describe("backend wording", () => {
  it("the sign-in screen names no storage backend", async () => {
    server.use(
      http.get("/api/session", () =>
        HttpResponse.json({ code: "unauthenticated", message: "Not signed in" }, { status: 401 }),
      ),
    );
    render(<App />);

    const signIn = await screen.findByRole("region", { name: "Sign in" });
    expect(signIn).toHaveTextContent("Self-hosted Markdown notes");
    expect(signIn).not.toHaveTextContent(/Drive/);
  });

  describe.each(["drive", "s3"] as const)("on %s", (backend) => {
    const words = WORDING[backend];

    it("a refused save names the backend in the alert, prompts, merge legend and inspector", async () => {
      history.replaceState(null, "", "/?file=doc-1");
      await signedIn(backend);
      let reads = 0;
      server.use(
        http.get("/api/files/doc-1/content", () => {
          reads += 1;
          // 1: open; 2: the queue's post-412 check; 3: a Compare that fails; 4: a Compare that works.
          if (reads === 1) return contentResponse("start", '"r1"');
          if (reads === 3) {
            return HttpResponse.json({ code: "not_found", message: "Gone" }, { status: 404 });
          }
          return contentResponse("theirs", '"r2"');
        }),
        http.put("/api/files/doc-1/content", () =>
          HttpResponse.json({ code: "conflict", message: "Conflict" }, { status: 412 }),
        ),
      );
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);

      render(<App />);
      const editor = await editNote("mine");
      pressSave();
      expect(await within(editor).findByRole("alert")).toHaveTextContent(words.conflict);

      fireEvent.click(within(editor).getByRole("button", { name: "Reload the remote version" }));
      expect(confirm).toHaveBeenLastCalledWith(words.reloadConfirm);

      fireEvent.click(within(editor).getByRole("button", { name: "Compare & merge" }));
      expect(await within(editor).findByText(words.compareFailed)).toBeInTheDocument();
      fireEvent.click(within(editor).getByRole("button", { name: "Compare & merge" }));
      expect(
        await within(editor).findByRole("region", { name: "Compare and merge" }),
      ).toHaveTextContent(words.mergeLegend);

      fireEvent.click(screen.getAllByRole("button", { name: /^Sync status/ })[0]);
      const inspector = screen.getByRole("dialog", { name: "Sync & offline" });
      const item = await within(inspector).findByRole("listitem", { name: "a.md" });
      expect(item).toHaveTextContent(words.inspectorConflict);
      fireEvent.click(within(item).getByRole("button", { name: "Discard a.md" }));
      expect(confirm).toHaveBeenLastCalledWith(words.discardConfirm);
    });

    it.each([
      {
        label: "rate limit",
        failure: () =>
          HttpResponse.json(
            { code: "rate_limited", message: "Busy" },
            { status: 429, headers: { "Retry-After": "600" } },
          ),
        message: words.busy,
      },
      {
        label: "upstream error",
        failure: () =>
          HttpResponse.json({ code: "upstream_error", message: "Down" }, { status: 502 }),
        message: words.syncFailed,
      },
    ])("a failed save ($label) names the backend", async ({ failure, message }) => {
      history.replaceState(null, "", "/?file=doc-1");
      await signedIn(backend);
      server.use(
        http.get("/api/files/doc-1/content", () => contentResponse("start", '"r1"')),
        http.put("/api/files/doc-1/content", failure),
      );

      render(<App />);
      const editor = await editNote("mine");
      pressSave();
      expect(await within(editor).findByRole("alert")).toHaveTextContent(message);
    });

    it("a note changed elsewhere while edited names the backend in its banner", async () => {
      history.replaceState(null, "", "/?file=doc-1");
      const vault = await signedIn(backend);
      let reads = 0;
      server.use(
        http.get("/api/files/doc-1/content", () => {
          reads += 1;
          return reads === 1 ? contentResponse("start", '"r1"') : contentResponse("theirs", '"r2"');
        }),
      );

      render(<App />);
      await editNote("my draft");
      // Let the first poll take its baseline before the note changes elsewhere.
      await vi.waitFor(() => expect(vault.polls()).toBeGreaterThanOrEqual(1));
      vault.touch("doc-1");
      focusWindow();

      const title = await screen.findByText(words.bannerTitle);
      expect(title.closest('[role="alert"]')).toHaveTextContent(words.bannerBody);
    });

    it("the empty workspace lists notes changed elsewhere under a backend-matching heading", async () => {
      const vault = await signedIn(backend);
      render(<App />);
      await screen.findByRole("button", { name: "Create a note" });
      await vi.waitFor(() => expect(vault.polls()).toBeGreaterThanOrEqual(1));

      vault.touch("doc-2");
      focusWindow();

      const section = await screen.findByRole("region", { name: words.recent });
      expect(section).toHaveTextContent(words.recent);
      expect(within(section).getByRole("button", { name: /b\.md/ })).toBeInTheDocument();
    });

    it("the sidebar title fallback while root is unavailable matches the backend", async () => {
      await signedIn(backend);
      server.use(
        http.get("/api/root", () =>
          HttpResponse.json({ code: "upstream_error", message: "Down" }, { status: 502 }),
        ),
      );

      render(<App />);
      const heading = await screen.findByRole("heading", { level: 1, name: words.rootFallback });
      expect(heading).toHaveTextContent(words.rootFallback);
      if (backend === "s3") {
        expect(heading).not.toHaveTextContent(/Drive/i);
      }
    });

    it("a queued attachments folder move notice names the backend when storage is unavailable", async () => {
      await signedIn(backend);
      const attachmentsFolder = node("att-id", "_attachments", "folder");
      const mediaFolder = node("media-id", "Media", "folder");
      const imageNode = {
        id: "img-1",
        name: "cat.png",
        kind: "other" as const,
        modifiedTime: MODIFIED,
      };
      server.use(
        http.get("/api/folders/root-id/children", () =>
          HttpResponse.json({ nodes: [attachmentsFolder, mediaFolder] }),
        ),
        http.get("/api/folders/att-id/children", () => HttpResponse.json({ nodes: [imageNode] })),
        http.get("/api/folders/media-id/children", () => HttpResponse.json({ nodes: [] })),
        http.get("/api/vault/index", () =>
          HttpResponse.json({
            rootId: "root-id",
            folders: [
              { ...attachmentsFolder, parentId: "root-id" },
              { ...mediaFolder, parentId: "root-id" },
            ],
            files: [],
            images: [],
            truncated: false,
          }),
        ),
        http.patch("/api/files/img-1", () =>
          HttpResponse.json({ code: "upstream_error", message: "Down" }, { status: 503 }),
        ),
      );

      render(<App />);
      await screen.findByText("_attachments");

      fireEvent.click(screen.getByRole("button", { name: /owner@example\.com/ }));
      fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
      const settings = await screen.findByRole("dialog", { name: "Settings" });
      fireEvent.click(within(settings).getByRole("tab", { name: "Vault" }));

      const input = within(settings).getByRole("combobox", { name: "Attachments folder" });
      fireEvent.change(input, { target: { value: "Media" } });
      fireEvent.keyDown(input, { key: "Enter" });

      const moveDialog = await screen.findByRole("alertdialog", { name: "Move attachments?" });
      fireEvent.click(within(moveDialog).getByRole("button", { name: "Move" }));

      const notice = await screen.findByText(words.queuedAttachmentsMove);
      expect(notice).toBeInTheDocument();
      if (backend === "s3") {
        expect(notice).not.toHaveTextContent(/Drive/i);
      }
    });
  });
});
