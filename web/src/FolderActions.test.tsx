import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { App } from "./App";
import type { DriveNode } from "./api";
import { BackendContext } from "./capabilities";
import { FolderNameDialog } from "./components/FolderDialogs";
import { MoveDialog } from "./components/MoveDialog";
import { useMoveNode } from "./moveItem";
import { getOpenFileId } from "./openDocument";
import { SyncQueue, SyncQueueContext } from "./syncQueue";
import { childrenKey, VAULT_INDEX_KEY } from "./treeCache";
import { readExpandedFolders, writeExpandedFolders } from "./treeExpanded";
import { findNoteHeading } from "./test-editor";

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  server.resetHandlers();
  localStorage.clear();
  history.replaceState(null, "", "/");
});

afterAll(() => {
  server.close();
});

const MODIFIED = "2026-11-20T12:00:00.000Z";

function node(id: string, name: string, kind: "folder" | "markdown" | "other") {
  return { id, name, kind, modifiedTime: MODIFIED };
}

function signedInWithRoot(
  nodes = [node("dir-1", "Projects", "folder")],
  sessionOverride: Record<string, unknown> = {},
) {
  server.use(
    http.get("/api/session", () =>
      HttpResponse.json({ email: "owner@example.com", ...sessionOverride }),
    ),
    http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
    http.get("/api/folders/root-id/children", () => HttpResponse.json({ nodes })),
  );
}

describe("folder actions popover and dialogs", () => {
  it("creates a top-level folder from the sidebar header with inline validation and 409 handling", async () => {
    signedInWithRoot([node("dir-1", "Projects", "folder")]);
    const created: { parentId: string; name: string }[] = [];

    server.use(
      http.post("/api/folders/:parentId/folders", async ({ params, request }) => {
        const body = (await request.json()) as { name: string };
        if (body.name === "Projects") {
          return HttpResponse.json(
            {
              code: "name_exists",
              message: "An item with this name already exists in this folder.",
            },
            { status: 409 },
          );
        }
        created.push({ parentId: String(params.parentId), name: body.name });
        return HttpResponse.json(node("dir-new", body.name, "folder"), { status: 201 });
      }),
    );

    render(<App />);
    await screen.findByText("Projects");

    fireEvent.click(screen.getByRole("button", { name: "New folder" }));
    const dialog = await screen.findByRole("dialog");
    const input = within(dialog).getByLabelText("Folder name");

    // Rejects invalid `/` locally without calling API.
    fireEvent.change(input, { target: { value: "bad/name" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent('cannot contain "/"');
    expect(created).toHaveLength(0);

    // Surfaces 409 duplicate error from BFF.
    fireEvent.change(input, { target: { value: "Projects" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("already exists");

    // Creates new folder cleanly.
    fireEvent.change(input, { target: { value: "Journal" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));

    expect(await screen.findByText("Journal")).toBeInTheDocument();
    expect(created).toEqual([{ parentId: "root-id", name: "Journal" }]);
  });

  it("creates a subfolder from the folder popover and reveals it inside the parent", async () => {
    signedInWithRoot([node("dir-1", "Projects", "folder")]);
    server.use(
      http.get("/api/folders/dir-1/children", () => HttpResponse.json({ nodes: [] })),
      http.post("/api/folders/dir-1/folders", async ({ request }) => {
        const body = (await request.json()) as { name: string };
        return HttpResponse.json(node("sub-1", body.name, "folder"), { status: 201 });
      }),
    );

    render(<App />);
    await screen.findByText("Projects");

    fireEvent.click(screen.getByRole("button", { name: "Actions for Projects" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "New subfolder" }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Projects");
    fireEvent.change(within(dialog).getByLabelText("Folder name"), {
      target: { value: "2026" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));

    expect(await screen.findByText("2026")).toBeInTheDocument();
  });

  it("renames a folder from the folder popover", async () => {
    signedInWithRoot([node("dir-1", "Projects", "folder")]);
    const patches: { id: string; name: string }[] = [];

    server.use(
      http.patch("/api/folders/:id", async ({ params, request }) => {
        const body = (await request.json()) as { name: string };
        patches.push({ id: String(params.id), name: body.name });
        return HttpResponse.json(node(String(params.id), body.name, "folder"));
      }),
    );

    render(<App />);
    await screen.findByText("Projects");

    fireEvent.click(screen.getByRole("button", { name: "Actions for Projects" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));

    const dialog = await screen.findByRole("dialog");
    const input = within(dialog).getByLabelText("Folder name");
    expect(input).toHaveValue("Projects");

    fireEvent.change(input, { target: { value: "Work" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Work")).toBeInTheDocument();
    expect(screen.queryByText("Projects")).not.toBeInTheDocument();
    expect(patches).toEqual([{ id: "dir-1", name: "Work" }]);
  });

  it("requires confirmation before deleting a folder and closes an open note inside it", async () => {
    signedInWithRoot([node("dir-1", "Projects", "folder")]);
    const deletedIds: string[] = [];

    server.use(
      http.get("/api/folders/dir-1/children", () =>
        HttpResponse.json({ nodes: [node("note-1", "spec.md", "markdown")] }),
      ),
      http.get(
        "/api/files/note-1/content",
        () =>
          new HttpResponse("# Spec\n", {
            status: 200,
            headers: { ETag: '"etag-1"', "Content-Type": "application/octet-stream" },
          }),
      ),
      http.delete("/api/folders/:id", ({ params }) => {
        deletedIds.push(String(params.id));
        return new HttpResponse(null, { status: 204 });
      }),
    );

    render(<App />);
    // Expand Projects and open spec.md inside it.
    fireEvent.click(await screen.findByText("Projects"));
    fireEvent.click(await screen.findByText("spec.md"));
    await findNoteHeading(document.body, "Spec");

    // Open folder popover -> Delete -> Cancel keeps everything intact.
    fireEvent.click(screen.getByRole("button", { name: "Actions for Projects" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    let dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("All notes and subfolders inside Projects");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(deletedIds).toHaveLength(0);
    expect(screen.getByRole("treeitem", { name: /Projects/ })).toBeInTheDocument();

    // Open folder popover -> Delete -> Confirm trashes folder & closes active note.
    fireEvent.click(screen.getByRole("button", { name: "Actions for Projects" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete folder" }));

    expect(await screen.findByText("No note selected")).toBeInTheDocument();
    expect(screen.queryByText("Projects")).not.toBeInTheDocument();
    expect(deletedIds).toEqual(["dir-1"]);
  });

  it("opens folder actions as a keyboard-navigable menu", async () => {
    signedInWithRoot([node("dir-1", "Projects", "folder")]);

    render(<App />);
    await screen.findByText("Projects");

    const trigger = screen.getByRole("button", { name: "Actions for Projects" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });

    const menu = await screen.findByRole("menu");
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "New note",
      "New subfolder",
      "Rename",
      "Move to…",
      "Copy path",
      "Delete",
    ]);
    for (const item of items) {
      expect(item).toHaveAttribute("data-slot", "menu-item");
    }
    expect(within(menu).getByRole("separator")).toBeInTheDocument();

    await vi.waitFor(() => expect(items[0]).toHaveAttribute("data-highlighted"));
    fireEvent.keyDown(document.activeElement ?? menu, { key: "ArrowDown" });
    await vi.waitFor(() => expect(items[1]).toHaveAttribute("data-highlighted"));
    expect(items[0]).not.toHaveAttribute("data-highlighted");

    fireEvent.keyDown(document.activeElement ?? menu, { key: "Escape" });
    await vi.waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(document.activeElement).toBe(trigger);
  });

  it("opens the actions popover on right-click for both folders and files", async () => {
    signedInWithRoot([
      node("dir-1", "Projects", "folder"),
      node("file-1", "readme.md", "markdown"),
    ]);

    render(<App />);
    const folderLabel = await screen.findByText("Projects");
    const fileLabel = await screen.findByText("readme.md");

    // Right-click on folder opens the folder actions popover (including New note, New subfolder, Rename, Delete).
    fireEvent.contextMenu(folderLabel);
    expect(await screen.findByRole("menuitem", { name: "New note" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "New subfolder" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Delete" })).toBeInTheDocument();

    // Right-click on file switches the popover to the file actions popover.
    fireEvent.contextMenu(fileLabel);
    expect(await screen.findByRole("menuitem", { name: "Delete" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "New subfolder" })).not.toBeInTheDocument();
    // The closing menu does not take the focus back to its own row.
    const firstItem = screen.getByRole("menuitem", { name: "Move to…" });
    await vi.waitFor(() => expect(document.activeElement).toBe(firstItem));
  });

  it.each([
    { name: "Projects", first: "New note", second: "New subfolder" },
    { name: "readme.md", first: "Move to…", second: "Copy path" },
  ])(
    "moves focus into the $name right-click menu and returns it to the row on Escape",
    async ({ name, first, second }) => {
      signedInWithRoot([
        node("dir-1", "Projects", "folder"),
        node("file-1", "readme.md", "markdown"),
      ]);

      render(<App />);
      const label = await screen.findByText(name);
      const row = screen.getByRole("treeitem", { name: new RegExp(name) });

      fireEvent.contextMenu(label);
      const menu = await screen.findByRole("menu");
      const firstItem = within(menu).getByRole("menuitem", { name: first });
      await vi.waitFor(() => expect(document.activeElement).toBe(firstItem));
      expect(firstItem).toHaveAttribute("data-highlighted");

      fireEvent.keyDown(document.activeElement ?? menu, { key: "ArrowDown" });
      const secondItem = within(menu).getByRole("menuitem", { name: second });
      await vi.waitFor(() => expect(secondItem).toHaveAttribute("data-highlighted"));
      expect(document.activeElement).toBe(secondItem);

      fireEvent.keyDown(document.activeElement ?? menu, { key: "Escape" });
      await vi.waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
      expect(document.activeElement).toBe(row);
    },
  );

  it("opens the row menu from the keyboard (Shift+F10 or the context-menu key)", async () => {
    signedInWithRoot([node("file-1", "readme.md", "markdown")]);

    render(<App />);
    await screen.findByText("readme.md");
    const row = screen.getByRole("treeitem", { name: /readme\.md/ });
    row.focus();

    // Browsers turn Shift+F10 and the context-menu key into a `contextmenu`
    // event on the focused element.
    fireEvent.contextMenu(row);
    const menu = await screen.findByRole("menu");
    const firstItem = within(menu).getByRole("menuitem", { name: "Move to…" });
    await vi.waitFor(() => expect(document.activeElement).toBe(firstItem));

    fireEvent.keyDown(firstItem, { key: "Escape" });
    await vi.waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(document.activeElement).toBe(row);
  });

  it("uses permanent delete wording for notes and folders when trash capability is false", async () => {
    signedInWithRoot(
      [node("dir-1", "Projects", "folder"), node("file-1", "readme.md", "markdown")],
      {
        backend: "drive",
        capabilities: {
          revisions: true,
          thumbnails: true,
          fullTextSearch: true,
          tags: true,
          trash: false,
          changes: "delta",
        },
      },
    );

    render(<App />);
    const fileLabel = await screen.findByText("readme.md");
    fireEvent.contextMenu(fileLabel);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));

    const fileDialog = await screen.findByRole("dialog", { name: "Delete note" });
    expect(fileDialog).toHaveTextContent("Delete readme.md permanently? This can't be undone.");
    expect(fileDialog.textContent?.match(/can't be undone/gi) ?? []).toHaveLength(1);
    expect(fileDialog).not.toHaveTextContent(/Drive Trash/i);
    expect(within(fileDialog).getByRole("button", { name: "Delete" })).toBeInTheDocument();
    fireEvent.click(within(fileDialog).getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const folderLabel = screen.getByText("Projects");
    fireEvent.contextMenu(folderLabel);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));

    const folderDialog = await screen.findByRole("dialog", { name: "Delete folder" });
    expect(folderDialog).toHaveTextContent("Delete Projects permanently? This can't be undone.");
    expect(folderDialog).toHaveTextContent(/permanently deleted/i);
    expect(folderDialog.textContent?.match(/can't be undone/gi) ?? []).toHaveLength(1);
    expect(folderDialog).not.toHaveTextContent(/Drive Trash/i);
  });

  it("keeps Google Drive Trash wording when trash capability is true", async () => {
    signedInWithRoot(
      [node("dir-1", "Projects", "folder"), node("file-1", "readme.md", "markdown")],
      {
        backend: "drive",
        capabilities: {
          revisions: true,
          thumbnails: true,
          fullTextSearch: true,
          tags: true,
          trash: true,
          changes: "delta",
        },
      },
    );

    render(<App />);
    const fileLabel = await screen.findByText("readme.md");
    fireEvent.contextMenu(fileLabel);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));

    const fileDialog = await screen.findByRole("dialog", { name: "Delete note" });
    expect(fileDialog).toHaveTextContent(/Google Drive Trash/i);
    fireEvent.click(within(fileDialog).getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const folderLabel = screen.getByText("Projects");
    fireEvent.contextMenu(folderLabel);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));

    const folderDialog = await screen.findByRole("dialog", { name: "Delete folder" });
    expect(folderDialog).toHaveTextContent(/Google Drive Trash/i);
  });

  it("names .trash instead of Google Drive Trash for note and folder deletes on S3", async () => {
    signedInWithRoot(
      [node("dir-1", "Projects", "folder"), node("file-1", "readme.md", "markdown")],
      {
        backend: "s3",
        capabilities: {
          revisions: false,
          thumbnails: false,
          fullTextSearch: false,
          tags: true,
          trash: true,
          changes: "snapshot",
        },
      },
    );
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root-id",
          folders: [
            { id: "root-id", name: "Notes", parentId: null, modifiedTime: MODIFIED },
            { id: "dir-1", name: "Projects", parentId: "root-id", modifiedTime: MODIFIED },
          ],
          files: [
            {
              id: "file-1",
              name: "readme.md",
              kind: "markdown",
              parentId: "root-id",
              modifiedTime: MODIFIED,
            },
          ],
        }),
      ),
    );

    render(<App />);
    const fileLabel = await screen.findByText("readme.md");
    fireEvent.contextMenu(fileLabel);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));

    const fileDialog = await screen.findByRole("dialog", { name: "Delete note" });
    expect(fileDialog).toHaveTextContent(/Move readme\.md to \.trash\?/i);
    expect(fileDialog).not.toHaveTextContent(/Drive/i);
    fireEvent.click(within(fileDialog).getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const folderLabel = screen.getByText("Projects");
    fireEvent.contextMenu(folderLabel);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));

    const folderDialog = await screen.findByRole("dialog", { name: "Delete folder" });
    expect(folderDialog).toHaveTextContent(/Move Projects to \.trash\?/i);
    expect(folderDialog).toHaveTextContent(/moved to \.trash/i);
    expect(folderDialog).not.toHaveTextContent(/Drive/i);
  });

  it("shows progress and completes a multi-batch S3 folder rename", async () => {
    signedInWithRoot([node("s3-proj", "Projects", "folder")], {
      backend: "s3",
      capabilities: {
        revisions: false,
        thumbnails: false,
        fullTextSearch: false,
        tags: true,
        trash: true,
        changes: "snapshot",
      },
    });

    let releaseSecondBatch!: () => void;
    const secondBatchGate = new Promise<void>((resolve) => {
      releaseSecondBatch = resolve;
    });
    const cursors: Array<string | null> = [];

    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root-id",
          folders: [
            { id: "root-id", name: "Notes", parentId: null, modifiedTime: MODIFIED },
            { id: "s3-proj", name: "Projects", parentId: "root-id", modifiedTime: MODIFIED },
          ],
          files: [],
        }),
      ),
      http.patch("/api/folders/s3-proj", async ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        cursors.push(cursor);
        if (cursor === null) {
          return HttpResponse.json({ cursor: "c1", processed: 0 }, { status: 202 });
        }
        if (cursor === "c1") {
          return HttpResponse.json({ cursor: "c2", processed: 10 }, { status: 202 });
        }
        await secondBatchGate;
        return HttpResponse.json(node("s3-proj", "Archive", "folder"), { status: 200 });
      }),
    );

    render(<App />);
    const folderLabel = await screen.findByText("Projects");
    fireEvent.contextMenu(folderLabel);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));

    const renameDialog = await screen.findByRole("dialog", { name: "Rename folder" });
    const input = within(renameDialog).getByRole("textbox");
    fireEvent.change(input, { target: { value: "Archive" } });
    fireEvent.click(within(renameDialog).getByRole("button", { name: "Save" }));

    const progress = await screen.findByRole("progressbar", {
      name: /Renaming folder… 10 items/i,
    });
    expect(progress).toBeInTheDocument();

    releaseSecondBatch();

    await vi.waitFor(() => {
      expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
      expect(screen.getByText("Archive")).toBeInTheDocument();
    });
    expect(cursors).toEqual([null, "c1", "c2"]);
  });

  it("remaps folder and descendant IDs on direct FolderNameDialog and useMoveNode fallback paths without OpsQueue", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const syncQueue = new SyncQueue(queryClient);

    const proj = node("s3-old", "Projects", "folder");
    const dest = node("s3-dest", "Dest", "folder");
    const note = node("s3-old-note", "note.md", "markdown");
    queryClient.setQueryData(childrenKey("root-id"), [proj, dest]);
    queryClient.setQueryData(childrenKey("s3-old"), [note]);
    queryClient.setQueryData(childrenKey("s3-dest"), []);
    queryClient.setQueryData(VAULT_INDEX_KEY, {
      rootId: "root-id",
      folders: [
        { id: "s3-old", name: "Projects", parentId: "root-id", modifiedTime: MODIFIED },
        { id: "s3-dest", name: "Dest", parentId: "root-id", modifiedTime: MODIFIED },
      ],
      files: [{ id: "s3-old-note", name: "note.md", parentId: "s3-old", modifiedTime: MODIFIED }],
    });
    writeExpandedFolders("root-id", ["s3-old"]);
    history.replaceState(null, "", "/?file=s3-old-note");

    let currentIndex = {
      rootId: "root-id",
      folders: [
        { id: "s3-renamed", name: "Archive", parentId: "root-id", modifiedTime: MODIFIED },
        { id: "s3-dest", name: "Dest", parentId: "root-id", modifiedTime: MODIFIED },
      ],
      files: [
        { id: "s3-renamed-note", name: "note.md", parentId: "s3-renamed", modifiedTime: MODIFIED },
      ],
    };

    server.use(
      http.patch("/api/folders/s3-old", () =>
        HttpResponse.json(node("s3-renamed", "Archive", "folder"), { status: 200 }),
      ),
      http.patch("/api/folders/s3-renamed", () =>
        HttpResponse.json(node("s3-moved", "Archive", "folder"), { status: 200 }),
      ),
      http.get("/api/vault/index", () => HttpResponse.json(currentIndex)),
    );

    const renamedNodes: DriveNode[] = [];
    let moveFn!: (target: DriveNode, destId: string) => Promise<DriveNode>;
    function MoveHarness() {
      moveFn = useMoveNode();
      return null;
    }

    render(
      <QueryClientProvider client={queryClient}>
        <SyncQueueContext value={syncQueue}>
          <MoveHarness />
          <FolderNameDialog
            state={{ mode: "rename", folder: proj }}
            onClose={() => undefined}
            onCreated={() => undefined}
            onRenamed={(updated) => renamedNodes.push(updated)}
          />
        </SyncQueueContext>
      </QueryClientProvider>,
    );

    const dialog = await screen.findByRole("dialog", { name: "Rename folder" });
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "Archive" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    await vi.waitFor(() => expect(renamedNodes).toHaveLength(1));
    expect(renamedNodes[0]?.id).toBe("s3-renamed");
    expect(readExpandedFolders("root-id")).toEqual(["s3-renamed"]);
    expect(getOpenFileId()).toBe("s3-renamed-note");

    currentIndex = {
      rootId: "root-id",
      folders: [
        { id: "s3-dest", name: "Dest", parentId: "root-id", modifiedTime: MODIFIED },
        { id: "s3-moved", name: "Archive", parentId: "s3-dest", modifiedTime: MODIFIED },
      ],
      files: [
        { id: "s3-moved-note", name: "note.md", parentId: "s3-moved", modifiedTime: MODIFIED },
      ],
    };
    const moved = await moveFn(renamedNodes[0]!, "s3-dest");
    expect(moved.id).toBe("s3-moved");
    expect(queryClient.getQueryData<DriveNode[]>(childrenKey("root-id"))?.map((n) => n.id)).toEqual(
      ["s3-dest"],
    );
    expect(queryClient.getQueryData<DriveNode[]>(childrenKey("s3-dest"))?.map((n) => n.id)).toEqual(
      ["s3-moved"],
    );
    expect(readExpandedFolders("root-id")).toEqual(["s3-moved"]);
    expect(getOpenFileId()).toBe("s3-moved-note");

    syncQueue.dispose();
  });

  it("shows neutral storage busy wording in MoveDialog when rate-limited on S3", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const syncQueue = new SyncQueue(queryClient);
    const note = node("s3-note", "Note.md", "markdown");
    const dest = node("s3-dest", "Archive", "folder");
    queryClient.setQueryData(childrenKey("root-id"), [note, dest]);
    queryClient.setQueryData(VAULT_INDEX_KEY, {
      rootId: "root-id",
      folders: [
        { id: "root-id", name: "Notes", parentId: null, modifiedTime: MODIFIED },
        { id: "s3-dest", name: "Archive", parentId: "root-id", modifiedTime: MODIFIED },
      ],
      files: [{ id: "s3-note", name: "Note.md", parentId: "root-id", modifiedTime: MODIFIED }],
    });

    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root-id",
          folders: [
            { id: "root-id", name: "Notes", parentId: null, modifiedTime: MODIFIED },
            { id: "s3-dest", name: "Archive", parentId: "root-id", modifiedTime: MODIFIED },
          ],
          files: [{ id: "s3-note", name: "Note.md", parentId: "root-id", modifiedTime: MODIFIED }],
        }),
      ),
      http.patch("/api/files/s3-note", () =>
        HttpResponse.json({ code: "rate_limited", message: "Slow down" }, { status: 429 }),
      ),
    );

    render(
      <QueryClientProvider client={queryClient}>
        <BackendContext value="s3">
          <SyncQueueContext value={syncQueue}>
            <MoveDialog node={note} rootId="root-id" onClose={() => undefined} />
          </SyncQueueContext>
        </BackendContext>
      </QueryClientProvider>,
    );

    const moveDialog = await screen.findByRole("dialog", { name: "Move to…" });
    const destOption = await within(moveDialog).findByText("Notes / Archive");
    fireEvent.click(destOption);

    const alert = await within(moveDialog).findByRole("alert");
    expect(alert).toHaveTextContent("Storage is busy. Try again shortly.");
    expect(alert).not.toHaveTextContent(/Google Drive/i);

    syncQueue.dispose();
  });
});
