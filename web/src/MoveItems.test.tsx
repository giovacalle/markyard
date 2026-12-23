import { EditorView } from "@codemirror/view";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { App } from "./App";
import { preloadEditor } from "./components/DocumentView";
import {
  AttachmentsMoveNotices,
  dismissAttachmentsMoveNotices,
  showMoveQueued,
} from "./components/MoveAttachmentsDialog";
import {
  readCachedVaultIndex,
  writeCachedRemoteFile,
  writeCachedSession,
  writeCachedVaultIndex,
} from "./localCache";
import { useMoveNode } from "./moveItem";
import { isNoteLocked, setNoteLocked } from "./lockedNotes";
import { getOpenFileId, subscribeOpenDocument } from "./openDocument";
import { OpsQueue } from "./opsQueue";
import { updateSettings } from "./settings";
import { SyncQueue, SyncQueueContext } from "./syncQueue";
import { findNoteImage } from "./test-editor";

const server = setupServer();

beforeAll(async () => {
  server.listen({ onUnhandledFrame: "error" });
  await preloadEditor();
});

afterEach(() => {
  dismissAttachmentsMoveNotices();
  vi.restoreAllMocks();
  server.resetHandlers();
  localStorage.clear();
  history.replaceState(null, "", "/");
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
});

afterAll(() => {
  server.close();
});

const MODIFIED = "2026-11-20T12:00:00.000Z";

function node(id: string, name: string, kind: "folder" | "markdown" | "other") {
  return { id, name, kind, modifiedTime: MODIFIED };
}

interface Patch {
  kind: "files" | "folders";
  id: string;
  parentId: string;
}

/** Notes/{Projects/{Sub/, b.md}, Archive/, a.md}; records every move PATCH. */
function vault(respond?: (patch: Patch) => Response | undefined): Patch[] {
  const patches: Patch[] = [];
  const handle =
    (kind: Patch["kind"]) =>
    async ({ params, request }: { params: Record<string, unknown>; request: Request }) => {
      const body = (await request.json()) as { parentId: string };
      const patch = { kind, id: String(params.id), parentId: body.parentId };
      patches.push(patch);
      const custom = respond?.(patch);
      if (custom !== undefined) {
        return custom;
      }
      const names: Record<string, string> = {
        "note-a": "a.md",
        "note-b": "b.md",
        projects: "Projects",
        sub: "Sub",
      };
      return HttpResponse.json(
        node(patch.id, names[patch.id] ?? patch.id, kind === "files" ? "markdown" : "folder"),
        { headers: kind === "files" ? { ETag: '"moved"' } : {} },
      );
    };
  server.use(
    http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
    http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
    http.get("/api/folders/root-id/children", () =>
      HttpResponse.json({
        nodes: [
          node("projects", "Projects", "folder"),
          node("archive", "Archive", "folder"),
          node("note-a", "a.md", "markdown"),
        ],
      }),
    ),
    http.get("/api/folders/projects/children", () =>
      HttpResponse.json({
        nodes: [node("sub", "Sub", "folder"), node("note-b", "b.md", "markdown")],
      }),
    ),
    http.get("/api/folders/sub/children", () => HttpResponse.json({ nodes: [] })),
    http.get("/api/folders/archive/children", () => HttpResponse.json({ nodes: [] })),
    http.get("/api/vault/index", () =>
      HttpResponse.json({ code: "drive_error", message: "Unavailable" }, { status: 502 }),
    ),
    http.get("/api/changes/start-token", () => HttpResponse.json({ startPageToken: "t1" })),
    http.get("/api/changes", () =>
      HttpResponse.json({ nextPageToken: "t1", hasMore: false, changes: [] }),
    ),
    http.get(
      "/api/files/:id/content",
      () => new HttpResponse("# Hi", { headers: { ETag: '"r1"' } }),
    ),
    http.patch("/api/files/:id", handle("files")),
    http.patch("/api/folders/:id", handle("folders")),
  );
  return patches;
}

function row(name: string): HTMLElement {
  const label = screen.getByText(name).closest<HTMLElement>("[draggable]");
  if (label === null) {
    throw new Error(`No draggable row for ${name}`);
  }
  return label;
}

function dataTransfer() {
  return { setData: () => undefined, effectAllowed: "all", dropEffect: "none" };
}

async function openMovePicker(name: string): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole("button", { name: `Actions for ${name}` }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Move to…" }));
  return screen.findByRole("dialog", { name: "Move to…" });
}

function optionPaths(dialog: HTMLElement): string[] {
  return within(dialog)
    .queryAllByRole("option")
    .map((option) => option.textContent ?? "");
}

describe("moving notes and folders", () => {
  it("moves a note from its popover, leaving only valid destinations to pick", async () => {
    const patches = vault();
    render(<App />);
    // Archive's (empty) listing is loaded: the move must show up in it without a refetch.
    fireEvent.click(await screen.findByText("Archive"));
    await screen.findByText("This folder is empty.");

    const dialog = await openMovePicker("a.md");
    // Its current folder (the root) is not offered.
    expect(optionPaths(dialog)).toEqual(["Notes / Archive", "Notes / Projects"]);

    fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "arch" } });
    expect(optionPaths(dialog)).toEqual(["Notes / Archive"]);
    fireEvent.keyDown(within(dialog).getByRole("combobox"), { key: "Enter" });

    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(patches).toEqual([{ kind: "files", id: "note-a", parentId: "archive" }]);
    expect(screen.queryByText("This folder is empty.")).not.toBeInTheDocument();
    const archiveGroup = row("Archive").closest<HTMLElement>('[role="treeitem"]');
    expect(within(archiveGroup!).getByText("a.md")).toBeInTheDocument();
    expect(screen.getAllByText("a.md")).toHaveLength(1);
  });

  it("picks a destination with ui-sdk Command keys, clamped, and closes on one Escape", async () => {
    const patches = vault();
    render(<App />);
    await screen.findByText("a.md");

    let dialog = await openMovePicker("a.md");
    const input = within(dialog).getByRole("combobox");
    expect(input).toHaveAttribute("data-slot", "command-input");
    expect(input).toHaveAccessibleName("Search folders");
    const list = within(dialog).getByRole("listbox", { name: "Destination folders" });
    const options = within(list).getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "Notes / Archive",
      "Notes / Projects",
    ]);
    expect(options[0]).toHaveAttribute("aria-selected", "true");

    // ArrowUp on the first option stays there; ArrowDown past the last one too.
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(options[1]).toHaveAttribute("aria-selected", "true");
    expect(options[0]).not.toHaveAttribute("aria-selected", "true");

    // Nothing matches: the message sits outside the list.
    fireEvent.change(input, { target: { value: "zzqq" } });
    const empty = within(dialog).getByText("No matching folder.");
    expect(list).not.toContainElement(empty);

    // A typed filter still closes the dialog in one Escape, without moving anything.
    fireEvent.keyDown(input, { key: "Escape" });
    await vi.waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move to…" })).not.toBeInTheDocument(),
    );

    // Enter runs the highlighted destination.
    dialog = await openMovePicker("a.md");
    const again = within(dialog).getByRole("combobox");
    fireEvent.keyDown(again, { key: "ArrowDown" });
    fireEvent.keyDown(again, { key: "Enter" });
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(patches).toEqual([{ kind: "files", id: "note-a", parentId: "projects" }]);
  });

  it("never offers a folder itself, its subfolders, or its current parent", async () => {
    vault();
    render(<App />);
    fireEvent.click(await screen.findByText("Projects"));
    await screen.findByText("Sub");

    const dialog = await openMovePicker("Projects");
    expect(optionPaths(dialog)).toEqual(["Notes / Archive"]);

    fireEvent.click(within(dialog).getByRole("option", { name: "Notes / Archive" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("explains a name clash (409) and a refused move (400) inside the picker", async () => {
    let attempt = 0;
    vault(() => {
      attempt += 1;
      return attempt === 1
        ? HttpResponse.json(
            { code: "name_exists", message: "An item with this name already exists." },
            { status: 409 },
          )
        : HttpResponse.json(
            { code: "invalid_move", message: "A folder cannot move into itself." },
            { status: 400 },
          );
    });
    render(<App />);
    await screen.findByText("a.md");

    const dialog = await openMovePicker("a.md");
    fireEvent.click(within(dialog).getByRole("option", { name: "Notes / Archive" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "An item with this name already exists in that folder.",
    );

    fireEvent.click(within(dialog).getByRole("option", { name: "Notes / Projects" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "cannot be moved into itself or one of its subfolders",
    );
    // Nothing moved locally.
    expect(within(screen.getByRole("tree")).getByText("a.md")).toBeInTheDocument();
  });

  it("moves a note by dragging it onto a folder row", async () => {
    const patches = vault();
    render(<App />);
    await screen.findByText("a.md");

    const transfer = dataTransfer();
    fireEvent.dragStart(row("a.md"), { dataTransfer: transfer });
    const target = row("Archive");
    // dragOver is accepted (default prevented) only for a valid target.
    expect(fireEvent.dragOver(target, { dataTransfer: transfer })).toBe(false);
    expect(target).toHaveAttribute("data-drop-target", "true");
    fireEvent.drop(target, { dataTransfer: transfer });

    await vi.waitFor(() =>
      expect(patches).toEqual([{ kind: "files", id: "note-a", parentId: "archive" }]),
    );
    await vi.waitFor(() => expect(screen.queryByText("a.md")).not.toBeInTheDocument());
  });

  it("refuses drops onto the current folder and onto a folder's own subfolder", async () => {
    const patches = vault();
    render(<App />);
    fireEvent.click(await screen.findByText("Projects"));
    await screen.findByText("Sub");

    // b.md lives in Projects: dropping on Projects or on its sibling b.md row is a no-op.
    const transfer = dataTransfer();
    fireEvent.dragStart(row("b.md"), { dataTransfer: transfer });
    expect(fireEvent.dragOver(row("Projects"), { dataTransfer: transfer })).toBe(true);
    expect(row("Projects")).not.toHaveAttribute("data-drop-target");
    fireEvent.drop(row("Projects"), { dataTransfer: transfer });
    fireEvent.dragEnd(row("b.md"));

    // A folder cannot land inside itself.
    fireEvent.dragStart(row("Projects"), { dataTransfer: transfer });
    expect(fireEvent.dragOver(row("Sub"), { dataTransfer: transfer })).toBe(true);
    fireEvent.drop(row("Sub"), { dataTransfer: transfer });
    fireEvent.dragEnd(row("Projects"));

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(patches).toEqual([]);
  });

  it("moves the open note from Cmd+K", async () => {
    const patches = vault();
    history.replaceState(null, "", "/?file=note-a");
    render(<App />);
    await screen.findByRole("region", { name: "Editor" });
    await screen.findAllByText("a.md");

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    const palette = await screen.findByRole("dialog");
    fireEvent.change(within(palette).getByRole("combobox"), { target: { value: "move current" } });
    fireEvent.click(await within(palette).findByRole("option", { name: /Move current note to/ }));

    const dialog = await screen.findByRole("dialog", { name: "Move to…" });
    fireEvent.click(within(dialog).getByRole("option", { name: "Notes / Projects" }));
    await vi.waitFor(() =>
      expect(patches).toEqual([{ kind: "files", id: "note-a", parentId: "projects" }]),
    );
  });

  it("includes the root attachments folder by default and excludes it when hidden in Settings", async () => {
    vault();
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root-id",
          folders: [
            { id: "projects", name: "Projects", parentId: "root-id", modifiedTime: MODIFIED },
            { id: "archive", name: "Archive", parentId: "root-id", modifiedTime: MODIFIED },
            { id: "att-root", name: "_attachments", parentId: "root-id", modifiedTime: MODIFIED },
            { id: "att-sub", name: "2026", parentId: "att-root", modifiedTime: MODIFIED },
            {
              id: "nested-att",
              name: "_attachments",
              parentId: "projects",
              modifiedTime: MODIFIED,
            },
          ],
          files: [{ id: "note-a", name: "a.md", parentId: "root-id", modifiedTime: MODIFIED }],
          truncated: false,
        }),
      ),
    );
    render(<App />);
    await screen.findByText("a.md");

    const dialog = await openMovePicker("a.md");
    await vi.waitFor(() =>
      expect(optionPaths(dialog)).toEqual([
        "Notes / _attachments",
        "Notes / _attachments / 2026",
        "Notes / Archive",
        "Notes / Projects",
        "Notes / Projects / _attachments",
      ]),
    );

    act(() => updateSettings({ showAttachmentsFolder: false }));
    await vi.waitFor(() =>
      expect(optionPaths(dialog)).toEqual([
        "Notes / Archive",
        "Notes / Projects",
        "Notes / Projects / _attachments",
      ]),
    );
  });

  it("hides a nested attachments folder and its descendants by resolved id while keeping its parent visible", async () => {
    updateSettings({ attachmentsFolder: "assets/images", showAttachmentsFolder: false });
    vault();
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root-id",
          folders: [
            { id: "assets", name: "Assets", parentId: "root-id", modifiedTime: MODIFIED },
            { id: "images", name: "Images", parentId: "assets", modifiedTime: MODIFIED },
            { id: "images-2026", name: "2026", parentId: "images", modifiedTime: MODIFIED },
            { id: "icons", name: "Icons", parentId: "assets", modifiedTime: MODIFIED },
            { id: "root-images", name: "Images", parentId: "root-id", modifiedTime: MODIFIED },
          ],
          files: [{ id: "note-a", name: "a.md", parentId: "root-id", modifiedTime: MODIFIED }],
          truncated: false,
        }),
      ),
    );
    render(<App />);
    await screen.findByText("a.md");

    const dialog = await openMovePicker("a.md");
    await vi.waitFor(() =>
      expect(optionPaths(dialog)).toEqual([
        "Notes / Archive",
        "Notes / Assets",
        "Notes / Assets / Icons",
        "Notes / Images",
        "Notes / Projects",
      ]),
    );

    act(() => updateSettings({ showAttachmentsFolder: true }));
    await vi.waitFor(() =>
      expect(optionPaths(dialog)).toEqual([
        "Notes / Archive",
        "Notes / Assets",
        "Notes / Assets / Icons",
        "Notes / Assets / Images",
        "Notes / Assets / Images / 2026",
        "Notes / Images",
        "Notes / Projects",
      ]),
    );
  });

  it("rewrites relative image refs on a clean open note move", async () => {
    const patches = vault();
    const puts: Array<{ id: string; ifMatch: string | null; text: string }> = [];
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root-id",
          folders: [
            { id: "projects", name: "Projects", parentId: "root-id", modifiedTime: MODIFIED },
            { id: "archive", name: "Archive", parentId: "root-id", modifiedTime: MODIFIED },
            { id: "att", name: "_attachments", parentId: "root-id", modifiedTime: MODIFIED },
          ],
          files: [{ id: "note-a", name: "a.md", parentId: "root-id", modifiedTime: MODIFIED }],
          images: [{ id: "img-1", name: "shot.png", parentId: "att", modifiedTime: MODIFIED }],
          truncated: false,
        }),
      ),
      http.get(
        "/api/files/note-a/content",
        () =>
          new HttpResponse("![shot](_attachments/shot.png)\n", {
            headers: { ETag: patches.length > 0 ? '"moved"' : '"r1"' },
          }),
      ),
      http.put("/api/files/:id/content", async ({ params, request }) => {
        const text = await request.text();
        const ifMatch = request.headers.get("If-Match");
        if (ifMatch !== '"moved"') {
          return HttpResponse.json({ code: "conflict", message: "Stale ETag" }, { status: 412 });
        }
        puts.push({ id: String(params.id), ifMatch, text });
        return new HttpResponse(null, { status: 204, headers: { ETag: '"r2"' } });
      }),
    );

    history.replaceState(null, "", "/?file=note-a");
    render(<App />);
    const preview = await screen.findByRole("region", { name: "Editor" });
    expect((await findNoteImage(preview, "shot")).getAttribute("src")).toMatch(
      /^\/api\/files\/img-1\//,
    );

    const dialog = await openMovePicker("a.md");
    fireEvent.click(within(dialog).getByRole("option", { name: "Notes / Projects" }));

    await vi.waitFor(() =>
      expect(puts).toEqual([
        { id: "note-a", ifMatch: '"moved"', text: "![shot](../_attachments/shot.png)\n" },
      ]),
    );
    expect((await findNoteImage(preview, "shot")).getAttribute("src")).toMatch(
      /^\/api\/files\/img-1\//,
    );
  });

  it("preserves unsaved edits and updates the open editor when moving a dirty note", async () => {
    const patches = vault();
    const puts: Array<{ ifMatch: string | null; text: string }> = [];
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root-id",
          folders: [
            { id: "projects", name: "Projects", parentId: "root-id", modifiedTime: MODIFIED },
            { id: "att", name: "_attachments", parentId: "root-id", modifiedTime: MODIFIED },
          ],
          files: [{ id: "note-a", name: "a.md", parentId: "root-id", modifiedTime: MODIFIED }],
          images: [{ id: "img-1", name: "shot.png", parentId: "att", modifiedTime: MODIFIED }],
          truncated: false,
        }),
      ),
      http.get(
        "/api/files/note-a/content",
        () =>
          new HttpResponse("![shot](_attachments/shot.png)", {
            headers: { ETag: patches.length > 0 ? '"moved"' : '"r1"' },
          }),
      ),
      http.put("/api/files/note-a/content", async ({ request }) => {
        const text = await request.text();
        const ifMatch = request.headers.get("If-Match");
        if (ifMatch !== '"moved"') {
          return HttpResponse.json({ code: "conflict", message: "Stale ETag" }, { status: 412 });
        }
        puts.push({ ifMatch, text });
        return new HttpResponse(null, { status: 204, headers: { ETag: '"r2"' } });
      }),
    );

    history.replaceState(null, "", "/?file=note-a");
    render(<App />);
    await screen.findByRole("region", { name: "Editor" });
    const editorHost = await screen.findByTestId("editor-host");
    let view: EditorView | null = null;
    await vi.waitFor(() => {
      const textbox = editorHost.shadowRoot?.querySelector<HTMLElement>('[role="textbox"]');
      view = textbox ? EditorView.findFromDOM(textbox) : null;
      expect(view).not.toBeNull();
    });
    act(() => {
      view!.dispatch({
        changes: { from: view!.state.doc.length, insert: "\nUnsaved draft line" },
      });
    });

    // Move immediately before autosave fires.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    const palette = await screen.findByRole("dialog");
    fireEvent.change(within(palette).getByRole("combobox"), { target: { value: "move current" } });
    fireEvent.click(await within(palette).findByRole("option", { name: /Move current note to/ }));

    const dialog = await screen.findByRole("dialog", { name: "Move to…" });
    fireEvent.click(within(dialog).getByRole("option", { name: "Notes / Projects" }));

    const expected = "![shot](../_attachments/shot.png)\nUnsaved draft line";
    await vi.waitFor(() => expect(view!.state.doc.toString()).toBe(expected));
    await vi.waitFor(() => expect(puts).toEqual([{ ifMatch: '"moved"', text: expected }]));
  });

  it("replays a queued offline move and rewrite without a false 412 conflict", async () => {
    let remoteText = "![shot](_attachments/shot.png)";
    let remoteEtag = '"r1"';
    let putSuccesses = 0;

    vault(() => {
      remoteEtag = '"r2"';
      return HttpResponse.json(node("note-a", "a.md", "markdown"), {
        headers: { ETag: remoteEtag },
      });
    });
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root-id",
          folders: [
            { id: "projects", name: "Projects", parentId: "root-id", modifiedTime: MODIFIED },
            { id: "att", name: "_attachments", parentId: "root-id", modifiedTime: MODIFIED },
          ],
          files: [{ id: "note-a", name: "a.md", parentId: "root-id", modifiedTime: MODIFIED }],
          images: [{ id: "img-1", name: "shot.png", parentId: "att", modifiedTime: MODIFIED }],
          truncated: false,
        }),
      ),
      http.get(
        "/api/files/note-a/content",
        () => new HttpResponse(remoteText, { headers: { ETag: remoteEtag } }),
      ),
      http.put("/api/files/note-a/content", async ({ request }) => {
        const ifMatch = request.headers.get("If-Match");
        if (ifMatch !== remoteEtag) {
          return HttpResponse.json({ code: "conflict", message: "Stale ETag" }, { status: 412 });
        }
        remoteText = await request.text();
        remoteEtag = '"r3"';
        putSuccesses += 1;
        return new HttpResponse(null, { status: 204, headers: { ETag: remoteEtag } });
      }),
    );

    history.replaceState(null, "", "/?file=note-a");
    render(<App />);
    const preview = await screen.findByRole("region", { name: "Editor" });
    expect((await findNoteImage(preview, "shot")).getAttribute("src")).toMatch(
      /^\/api\/files\/img-1\//,
    );

    // Go offline, then move a.md into Projects.
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    act(() => {
      window.dispatchEvent(new Event("offline"));
    });

    const dialog = await openMovePicker("a.md");
    fireEvent.click(within(dialog).getByRole("option", { name: "Notes / Projects" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    // Reconnect and let opsQueue + syncQueue replay.
    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
    act(() => {
      window.dispatchEvent(new Event("online"));
    });

    await vi.waitFor(() => expect(putSuccesses).toBe(1));
    expect(remoteText).toBe("![shot](../_attachments/shot.png)");
    expect(screen.queryByText(/conflict/i)).not.toBeInTheDocument();
  });

  it("rewrites an uncached note on move by fetching its content first", async () => {
    vault();
    const puts: Array<{ id: string; ifMatch: string | null; text: string }> = [];
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root-id",
          folders: [
            { id: "projects", name: "Projects", parentId: "root-id", modifiedTime: MODIFIED },
            { id: "att", name: "_attachments", parentId: "root-id", modifiedTime: MODIFIED },
          ],
          files: [{ id: "note-b", name: "b.md", parentId: "projects", modifiedTime: MODIFIED }],
          images: [{ id: "img-1", name: "shot.png", parentId: "att", modifiedTime: MODIFIED }],
          truncated: false,
        }),
      ),
      http.get(
        "/api/files/note-b/content",
        () =>
          new HttpResponse("![shot](../_attachments/shot.png)", {
            headers: { ETag: '"moved"' },
          }),
      ),
      http.put("/api/files/note-b/content", async ({ request }) => {
        puts.push({
          id: "note-b",
          ifMatch: request.headers.get("If-Match"),
          text: await request.text(),
        });
        return new HttpResponse(null, { status: 204, headers: { ETag: '"r2"' } });
      }),
    );

    render(<App />);
    fireEvent.click(await screen.findByText("Projects"));
    await screen.findByText("b.md");

    const dialog = await openMovePicker("b.md");
    fireEvent.click(within(dialog).getByRole("option", { name: "Notes" }));

    await vi.waitFor(() =>
      expect(puts).toEqual([
        { id: "note-b", ifMatch: '"moved"', text: "![shot](_attachments/shot.png)" },
      ]),
    );
  });

  it("keeps the move successful and surfaces a notice if rewriting image refs fails", async () => {
    const patches = vault();
    server.use(
      http.get(
        "/api/files/note-a/content",
        () => new HttpResponse("![shot](_attachments/shot.png)", { headers: { ETag: '"r1"' } }),
      ),
    );
    history.replaceState(null, "", "/?file=note-a");
    render(<App />);
    await screen.findByRole("region", { name: "Editor" });

    const dialog = await openMovePicker("a.md");
    fireEvent.click(within(dialog).getByRole("option", { name: "Notes / Projects" }));

    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(patches).toEqual([{ kind: "files", id: "note-a", parentId: "projects" }]);
    expect(await screen.findByRole("alert")).toHaveTextContent(/image links/i);
  });

  it("does not rewrite or save a note when renamed in place", async () => {
    vault();
    const puts: string[] = [];
    server.use(
      http.patch("/api/files/note-a", async ({ request }) => {
        const body = (await request.json()) as { name?: string };
        return HttpResponse.json(node("note-a", body.name ?? "a.md", "markdown"), {
          headers: { ETag: '"renamed"' },
        });
      }),
      http.get(
        "/api/files/note-a/content",
        () => new HttpResponse("![shot](_attachments/shot.png)", { headers: { ETag: '"r1"' } }),
      ),
      http.put("/api/files/note-a/content", async ({ request }) => {
        puts.push(await request.text());
        return new HttpResponse(null, { status: 204, headers: { ETag: '"r2"' } });
      }),
    );

    history.replaceState(null, "", "/?file=note-a");
    render(<App />);
    await screen.findByRole("region", { name: "Editor" });

    fireEvent.click(await screen.findByTitle("Click to rename"));
    const renameInput = await screen.findByRole("textbox", { name: "File name" });
    fireEvent.change(renameInput, { target: { value: "renamed" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });

    await screen.findAllByText("renamed.md");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(puts).toEqual([]);
  });

  it("useMoveNode fallback without OpsQueueContext persists folder and file moves in the cached vault index", async () => {
    vault();
    await writeCachedSession("owner@example.com");
    await writeCachedVaultIndex({
      rootId: "root-id",
      folders: [
        { id: "projects", name: "Projects", parentId: "root-id", modifiedTime: MODIFIED },
        { id: "sub", name: "Sub", parentId: "projects", modifiedTime: MODIFIED },
        { id: "archive", name: "Archive", parentId: "root-id", modifiedTime: MODIFIED },
      ],
      files: [{ id: "note-a", name: "a.md", parentId: "root-id", modifiedTime: MODIFIED }],
      images: [],
      truncated: false,
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const syncQueue = new SyncQueue(queryClient);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <SyncQueueContext value={syncQueue}>{children}</SyncQueueContext>
      </QueryClientProvider>
    );

    const { result } = renderHook(() => useMoveNode(), { wrapper });

    await act(async () => {
      await result.current(node("sub", "Sub", "folder"), "archive");
      await result.current(node("note-a", "a.md", "markdown"), "projects");
    });

    await vi.waitFor(async () => {
      const persisted = await readCachedVaultIndex();
      expect(persisted?.folders.find((folder) => folder.id === "sub")?.parentId).toBe("archive");
      expect(persisted?.files.find((file) => file.id === "note-a")?.parentId).toBe("projects");
    });

    // When a move returns a new id (S3 path ids), the direct move path carries the lock over
    // before notifying open-document subscribers.
    server.use(
      http.patch("/api/files/:id", () =>
        HttpResponse.json(node("s3:Projects/a.md", "a.md", "markdown"), {
          headers: { ETag: '"moved-s3"' },
        }),
      ),
    );
    history.replaceState(null, "", "/?file=s3%3Aa.md");
    setNoteLocked("s3:a.md", true);
    const lockDuringOpenEvent: Array<{ id: string | null; locked: boolean }> = [];
    const unsubOpen = subscribeOpenDocument(() => {
      const id = getOpenFileId();
      lockDuringOpenEvent.push({ id, locked: id !== null && isNoteLocked(id) });
    });

    await act(async () => {
      await result.current(node("s3:a.md", "a.md", "markdown"), "projects");
    });

    expect(lockDuringOpenEvent).toEqual([{ id: "s3:Projects/a.md", locked: true }]);
    expect(isNoteLocked("s3:a.md")).toBe(false);
    expect(isNoteLocked("s3:Projects/a.md")).toBe(true);

    unsubOpen();
    queryClient.clear();
  });

  it("rewrites outgoing relative note links on move even when the note has no image refs", async () => {
    const patches = vault();
    const puts: Array<{ id: string; ifMatch: string | null; text: string }> = [];
    server.use(
      http.get(
        "/api/files/note-a/content",
        () =>
          new HttpResponse("See [b](Projects/b.md#Goals).\n", {
            headers: { ETag: patches.length > 0 ? '"moved"' : '"r1"' },
          }),
      ),
      http.put("/api/files/:id/content", async ({ params, request }) => {
        if (request.headers.get("If-Match") !== '"moved"') {
          return HttpResponse.json({ code: "conflict", message: "Stale ETag" }, { status: 412 });
        }
        puts.push({
          id: String(params.id),
          ifMatch: request.headers.get("If-Match"),
          text: await request.text(),
        });
        return new HttpResponse(null, { status: 204, headers: { ETag: '"r2"' } });
      }),
    );

    history.replaceState(null, "", "/?file=note-a");
    render(<App />);
    await screen.findByRole("region", { name: "Editor" });
    // Expand Projects so b.md is known in the tree cache.
    fireEvent.click(await screen.findByText("Projects"));
    await screen.findByText("b.md");

    const dialog = await openMovePicker("a.md");
    fireEvent.click(within(dialog).getByRole("option", { name: "Notes / Archive" }));

    await vi.waitFor(() =>
      expect(puts).toEqual([
        { id: "note-a", ifMatch: '"moved"', text: "See [b](../Projects/b.md#Goals).\n" },
      ]),
    );
  });

  it("rewrites incoming relative note links in cached notes when the linked note moves", async () => {
    vault();
    await writeCachedSession("owner@example.com");
    await writeCachedRemoteFile("note-b", "Back to [a](../a.md#Top).\n", '"rb1"');

    const puts: Array<{ id: string; ifMatch: string | null; text: string }> = [];
    server.use(
      http.put("/api/files/:id/content", async ({ params, request }) => {
        puts.push({
          id: String(params.id),
          ifMatch: request.headers.get("If-Match"),
          text: await request.text(),
        });
        return new HttpResponse(null, { status: 204, headers: { ETag: '"rb2"' } });
      }),
    );

    render(<App />);
    fireEvent.click(await screen.findByText("Projects"));
    await screen.findByText("b.md");

    // Move a.md into Archive (Archive is not expanded yet).
    const dialog = await openMovePicker("a.md");
    fireEvent.click(within(dialog).getByRole("option", { name: "Notes / Archive" }));

    await vi.waitFor(() =>
      expect(puts).toEqual([
        { id: "note-b", ifMatch: '"rb1"', text: "Back to [a](../Archive/a.md#Top).\n" },
      ]),
    );
  });

  it("does not save a moved note over an edit made elsewhere that it has not read", async () => {
    let remote = "See [b](Projects/b.md).\n";
    let etag = '"r1"';
    const patches = vault(() => {
      etag = '"moved"';
      return undefined;
    });
    const refused: string[] = [];
    server.use(
      http.get(
        "/api/files/note-a/content",
        () => new HttpResponse(remote, { headers: { ETag: etag } }),
      ),
      http.put("/api/files/note-a/content", async ({ request }) => {
        const text = await request.text();
        if (request.headers.get("If-Match") !== etag) {
          refused.push(text);
          return HttpResponse.json({ code: "conflict", message: "Stale ETag" }, { status: 412 });
        }
        remote = text;
        return new HttpResponse(null, { status: 204, headers: { ETag: '"r3"' } });
      }),
    );

    history.replaceState(null, "", "/?file=note-a");
    render(<App />);
    await screen.findByRole("region", { name: "Editor" });
    fireEvent.click(await screen.findByText("Projects"));
    await screen.findByText("b.md");

    remote = "Edited on another device.\n";
    etag = '"r2"';
    const dialog = await openMovePicker("a.md");
    fireEvent.click(within(dialog).getByRole("option", { name: "Notes / Archive" }));

    await vi.waitFor(() => expect(refused).toEqual(["See [b](../Projects/b.md).\n"]));
    expect(patches).toHaveLength(1);
    expect(await screen.findByText(/changed on Drive|conflict/i)).toBeInTheDocument();
    expect(remote).toBe("Edited on another device.\n");
  });

  it("saves a moved note once when it holds both image refs and relative note links", async () => {
    const patches = vault();
    const puts: Array<{ id: string; ifMatch: string | null; text: string }> = [];
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root-id",
          folders: [
            { id: "projects", name: "Projects", parentId: "root-id", modifiedTime: MODIFIED },
            { id: "archive", name: "Archive", parentId: "root-id", modifiedTime: MODIFIED },
            { id: "att", name: "_attachments", parentId: "root-id", modifiedTime: MODIFIED },
          ],
          files: [
            { id: "note-a", name: "a.md", parentId: "root-id", modifiedTime: MODIFIED },
            { id: "note-b", name: "b.md", parentId: "projects", modifiedTime: MODIFIED },
          ],
          images: [{ id: "img-1", name: "shot.png", parentId: "att", modifiedTime: MODIFIED }],
          truncated: false,
        }),
      ),
      http.get(
        "/api/files/note-a/content",
        () =>
          new HttpResponse("![shot](_attachments/shot.png)\n\nSee [b](Projects/b.md).\n", {
            headers: { ETag: patches.length > 0 ? '"moved"' : '"r1"' },
          }),
      ),
      http.put("/api/files/:id/content", async ({ params, request }) => {
        if (request.headers.get("If-Match") !== '"moved"') {
          return HttpResponse.json({ code: "conflict", message: "Stale ETag" }, { status: 412 });
        }
        puts.push({
          id: String(params.id),
          ifMatch: request.headers.get("If-Match"),
          text: await request.text(),
        });
        return new HttpResponse(null, { status: 204, headers: { ETag: '"r2"' } });
      }),
    );

    history.replaceState(null, "", "/?file=note-a");
    render(<App />);
    const preview = await screen.findByRole("region", { name: "Editor" });
    expect((await findNoteImage(preview, "shot")).getAttribute("src")).toMatch(
      /^\/api\/files\/img-1\//,
    );

    const dialog = await openMovePicker("a.md");
    fireEvent.click(within(dialog).getByRole("option", { name: "Notes / Archive" }));

    await vi.waitFor(() =>
      expect(puts).toEqual([
        {
          id: "note-a",
          ifMatch: '"moved"',
          text: "![shot](../_attachments/shot.png)\n\nSee [b](../Projects/b.md).\n",
        },
      ]),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(puts).toHaveLength(1);
  });

  it("shows a queued notice after a 503 move and clears it once the op syncs", async () => {
    let failMove = true;
    const patches = vault((patch) =>
      failMove && patch.kind === "files" && patch.id === "note-a"
        ? HttpResponse.json(
            { code: "s3_unreachable", message: "Service unavailable" },
            { status: 503 },
          )
        : undefined,
    );

    render(<App />);
    await screen.findByText("a.md");
    const dialog = await openMovePicker("a.md");
    fireEvent.click(within(dialog).getByRole("option", { name: "Notes / Projects" }));

    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(
      await screen.findByText("“a.md” will move once the server responds"),
    ).toBeInTheDocument();
    expect(patches).toHaveLength(1);

    failMove = false;
    act(() => {
      window.dispatchEvent(new Event("online"));
    });

    await vi.waitFor(() => expect(patches).toHaveLength(2));
    await vi.waitFor(() =>
      expect(
        screen.queryByText("“a.md” will move once the server responds"),
      ).not.toBeInTheDocument(),
    );
  });

  it("shows a queued notice after a 503 S3 folder move and clears it once the op syncs", async () => {
    let failMove = true;
    vault();
    server.use(
      http.get("/api/session", () =>
        HttpResponse.json({ email: "owner@example.com", backend: "s3" }),
      ),
    );
    const folderPatches: { id: string; idempotencyKey: string | null }[] = [];
    server.use(
      http.patch("/api/folders/:id", ({ params, request }) => {
        const id = String(params.id);
        folderPatches.push({ id, idempotencyKey: request.headers.get("Idempotency-Key") });
        if (failMove && id === "projects") {
          // Retry-After: 0 keeps the client's in-request S3 plan retries instant.
          return HttpResponse.json(
            { code: "s3_unreachable", message: "Service unavailable" },
            { status: 503, headers: { "Retry-After": "0" } },
          );
        }
        return HttpResponse.json(node(id, id === "projects" ? "Projects" : id, "folder"));
      }),
    );

    render(<App />);
    await screen.findByText("Projects");
    const dialog = await openMovePicker("Projects");
    fireEvent.click(within(dialog).getByRole("option", { name: "Notes / Archive" }));

    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(
      await screen.findByText("“Projects” will move once the server responds"),
    ).toBeInTheDocument();
    const failed = folderPatches.length;
    expect(failed).toBeGreaterThan(0);
    const planKey = folderPatches[0]!.idempotencyKey;
    expect(planKey).toEqual(expect.any(String));

    failMove = false;
    act(() => {
      window.dispatchEvent(new Event("online"));
    });

    // The drained op replays the same S3 plan under the same Idempotency-Key.
    await vi.waitFor(() => expect(folderPatches).toHaveLength(failed + 1));
    expect(folderPatches[failed]).toEqual({ id: "projects", idempotencyKey: planKey });
    await vi.waitFor(() =>
      expect(
        screen.queryByText("“Projects” will move once the server responds"),
      ).not.toBeInTheDocument(),
    );
  });

  it("clears the queued move notice when the queued op is discarded", async () => {
    vault((patch) =>
      patch.kind === "files" && patch.id === "note-a"
        ? HttpResponse.json(
            { code: "s3_unreachable", message: "Service unavailable" },
            { status: 503 },
          )
        : undefined,
    );

    render(<App />);
    await screen.findByText("a.md");
    const dialog = await openMovePicker("a.md");
    fireEvent.click(within(dialog).getByRole("option", { name: "Notes / Projects" }));

    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(
      await screen.findByText("“a.md” will move once the server responds"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole("button", { name: /^Sync status:/ })[0]);
    const inspector = await screen.findByRole("dialog", { name: "Sync & offline" });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(within(inspector).getByRole("button", { name: "Discard Move a.md" }));

    await vi.waitFor(() =>
      expect(
        screen.queryByText("“a.md” will move once the server responds"),
      ).not.toBeInTheDocument(),
    );
  });

  it("shows no queued notice when the move cancelled out (no op id)", async () => {
    const client = new QueryClient();
    const syncQueue = new SyncQueue(client);
    const opsQueue = new OpsQueue(client, syncQueue);
    try {
      render(<AttachmentsMoveNotices />);
      act(() => {
        showMoveQueued(opsQueue, undefined, "a.md", "Notes");
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(screen.queryByText(/will move/)).not.toBeInTheDocument();
    } finally {
      opsQueue.dispose();
      syncQueue.dispose();
    }
  });

  it("clears the queued move notice if a retried move hits a terminal error", async () => {
    let attempt = 0;
    vault((patch) => {
      if (patch.kind !== "files" || patch.id !== "note-a") {
        return undefined;
      }
      attempt += 1;
      if (attempt === 1) {
        return HttpResponse.json(
          { code: "s3_unreachable", message: "Service unavailable" },
          { status: 503 },
        );
      }
      return HttpResponse.json({ code: "name_exists", message: "Already exists" }, { status: 409 });
    });

    render(<App />);
    await screen.findByText("a.md");
    const dialog = await openMovePicker("a.md");
    fireEvent.click(within(dialog).getByRole("option", { name: "Notes / Projects" }));

    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(
      await screen.findByText("“a.md” will move once the server responds"),
    ).toBeInTheDocument();

    act(() => {
      window.dispatchEvent(new Event("online"));
    });

    await vi.waitFor(() => expect(attempt).toBe(2));
    await vi.waitFor(() =>
      expect(
        screen.queryByText("“a.md” will move once the server responds"),
      ).not.toBeInTheDocument(),
    );
  });
});
