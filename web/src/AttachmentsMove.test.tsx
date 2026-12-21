import { onlineManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { App } from "./App";
import { dismissAttachmentsMoveNotices } from "./components/MoveAttachmentsDialog";
import {
  clearLocalCache,
  enqueueOrCoalesceOp,
  readAllPendingOps,
  writeCachedFolder,
  writeCachedRoot,
  writeCachedSession,
} from "./localCache";
import { getSettings, updateSettings } from "./settings";

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});

afterEach(async () => {
  dismissAttachmentsMoveNotices();
  cleanup();
  server.resetHandlers();
  vi.restoreAllMocks();
  localStorage.clear();
  history.replaceState(null, "", "/");
  setOnline(true);
  await clearLocalCache();
});

afterAll(() => {
  server.close();
});

const MODIFIED = "2026-12-01T12:00:00.000Z";

type Kind = "folder" | "markdown" | "other";

function node(id: string, name: string, kind: Kind) {
  return { id, name, kind, modifiedTime: MODIFIED };
}

function setOnline(value: boolean) {
  Object.defineProperty(navigator, "onLine", { configurable: true, value });
  act(() => {
    onlineManager.setOnline(value);
    window.dispatchEvent(new Event(value ? "online" : "offline"));
  });
}

type Node = ReturnType<typeof node>;

/**
 * An in-memory Drive behind the BFF routes the move uses: listings, folder create, file and folder
 * PATCH (move and/or rename) and folder DELETE. Records every write as `verb:id:detail`.
 * `pathIds` behaves like the S3 backend: a moved or renamed folder gets a new id
 * (`<parentId>/<name>`) and its old id answers 404.
 */
function drive(
  initial: Record<string, Node[]>,
  options?: {
    failMove?: Set<string>;
    failRename?: Set<string>;
    unavailable?: boolean;
    pathIds?: boolean;
  },
) {
  const children = new Map<string, Node[]>(
    Object.entries(initial).map(([id, nodes]) => [id, [...nodes]]),
  );
  const calls: string[] = [];
  const listed: string[] = [];
  const parentOf = (id: string) =>
    [...children].find(([, nodes]) => nodes.some((n) => n.id === id))?.[0];
  const find = (id: string) =>
    [...children.values()].flat().find((n) => n.id === id) ?? node(id, id, "other");
  let created = 0;

  const patch = (kind: "files" | "folders") =>
    http.patch(`/api/${kind}/:id`, async ({ params, request }) => {
      const id = String(params.id);
      const body = (await request.json()) as { name?: string; parentId?: string };
      if (body.parentId !== undefined && options?.unavailable === true) {
        calls.push(`move-unavailable:${id}`);
        return HttpResponse.json({ code: "drive_error", message: "Unavailable" }, { status: 503 });
      }
      if (body.parentId !== undefined && options?.failMove?.has(id)) {
        calls.push(`move-failed:${id}`);
        return HttpResponse.json(
          { code: "name_exists", message: "An item with this name already exists." },
          { status: 409 },
        );
      }
      const from = parentOf(id);
      if (options?.pathIds === true && from === undefined) {
        calls.push(`not-found:${id}`);
        return HttpResponse.json({ code: "not_found", message: "Not found." }, { status: 404 });
      }
      if (body.parentId === undefined && body.name !== undefined && options?.failRename?.has(id)) {
        calls.push(`rename-failed:${id}`);
        return HttpResponse.json(
          { code: "name_exists", message: "An item with this name already exists." },
          { status: 409 },
        );
      }
      const current = find(id);
      const name = body.name ?? current.name;
      const newId =
        options?.pathIds === true && kind === "folders" ? `${body.parentId ?? from}/${name}` : id;
      const next = { ...current, id: newId, name };
      if (newId !== id) {
        children.set(newId, children.get(id) ?? []);
        children.delete(id);
      }
      if (body.parentId !== undefined) {
        calls.push(`move:${id}:${body.parentId}`);
        if (from !== undefined) {
          children.set(
            from,
            (children.get(from) ?? []).filter((n) => n.id !== id),
          );
        }
        children.set(body.parentId, [...(children.get(body.parentId) ?? []), next]);
      } else if (body.name !== undefined) {
        calls.push(`rename:${id}:${body.name}`);
        if (from !== undefined) {
          children.set(
            from,
            (children.get(from) ?? []).map((n) => (n.id === id ? next : n)),
          );
        }
      }
      return HttpResponse.json(next, { headers: kind === "files" ? { ETag: '"moved"' } : {} });
    });

  server.use(
    http.get("/api/session", () =>
      HttpResponse.json({
        email: "owner@example.com",
        ...(options?.pathIds === true ? { backend: "s3" } : {}),
      }),
    ),
    http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
    http.get("/api/folders/:id/children", ({ params }) => {
      listed.push(String(params.id));
      return HttpResponse.json({ nodes: children.get(String(params.id)) ?? [] });
    }),
    http.get("/api/vault/index", () =>
      HttpResponse.json({ code: "drive_error", message: "Unavailable" }, { status: 502 }),
    ),
    http.get("/api/changes/start-token", () => HttpResponse.json({ startPageToken: "t1" })),
    http.get("/api/changes", () =>
      HttpResponse.json({ nextPageToken: "t1", hasMore: false, changes: [] }),
    ),
    http.post("/api/folders/:id/folders", async ({ params, request }) => {
      const { name } = (await request.json()) as { name: string };
      created += 1;
      const folder = node(`new-folder-${created}`, name, "folder");
      calls.push(`create:${String(params.id)}:${name}`);
      children.set(String(params.id), [...(children.get(String(params.id)) ?? []), folder]);
      children.set(folder.id, []);
      return HttpResponse.json(folder);
    }),
    patch("files"),
    patch("folders"),
    http.delete("/api/folders/:id", ({ params }) => {
      const id = String(params.id);
      calls.push(`trash:${id}`);
      const from = parentOf(id);
      if (from !== undefined) {
        children.set(
          from,
          (children.get(from) ?? []).filter((n) => n.id !== id),
        );
      }
      return new HttpResponse(null, { status: 204 });
    }),
    http.put("/api/files/:id/content", ({ params }) => {
      calls.push(`save:${String(params.id)}`);
      return new HttpResponse(null, { status: 500 });
    }),
  );
  return { calls, children, listed };
}

const IMAGES = [node("img-1", "cat.png", "other"), node("img-2", "dog.jpg", "other")];

async function openVaultSettings(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole("button", { name: /owner@example\.com/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
  const settings = await screen.findByRole("dialog", { name: "Settings" });
  fireEvent.click(within(settings).getByRole("tab", { name: "Vault" }));
  return settings;
}

async function changeAttachmentsPath(settings: HTMLElement, next: string) {
  const input = within(settings).getByLabelText("Attachments folder");
  fireEvent.change(input, { target: { value: next } });
  fireEvent.keyDown(input, { key: "Enter" });
}

function moveDialog(): Promise<HTMLElement> {
  return screen.findByRole("alertdialog", { name: "Move attachments?" });
}

/**
 * Seeds what "queues the move offline" leaves behind once Move is pressed offline with the path
 * changed from _attachments to Media: the three queued ops, the optimistic listings (both images
 * in Media, _attachments gone), the new setting and the expanded folders.
 */
async function seedQueuedAttachmentsMove() {
  const now = Date.now();
  const att = node("att", "_attachments", "folder");
  await writeCachedSession("owner@example.com");
  await writeCachedRoot(node("root-id", "Notes", "folder"));
  await writeCachedFolder("root-id", [node("media", "Media", "folder")]);
  await writeCachedFolder("media", IMAGES);
  for (const [index, image] of IMAGES.entries()) {
    await enqueueOrCoalesceOp({
      opId: `op-move-${image.id}`,
      kind: "move_file",
      targetId: image.id,
      targetName: image.name,
      parentId: "media",
      previousParentId: "att",
      createdAt: now + index,
      updatedAt: now + index,
    });
  }
  await enqueueOrCoalesceOp({
    opId: "op-trash-att",
    kind: "delete_folder",
    targetId: "att",
    targetName: "_attachments",
    previousParentId: "root-id",
    previousNode: att,
    onlyIfEmpty: true,
    previousSubtree: { folders: [{ folderId: "att", nodes: [] }], files: [] },
    createdAt: now + 2,
    updatedAt: now + 2,
  });
  updateSettings({ attachmentsFolder: "Media" });
  localStorage.setItem("markyard:tree-expanded:root-id", JSON.stringify(["att", "media"]));
}

describe("moving attachments when the Attachments path changes", () => {
  it("saves without asking when the old folder is empty", async () => {
    drive({
      "root-id": [node("att", "_attachments", "folder")],
      att: [],
    });
    render(<App />);
    await screen.findByText("_attachments");

    const settings = await openVaultSettings();
    await changeAttachmentsPath(settings, "Assets/Images");

    await vi.waitFor(() => expect(getSettings().attachmentsFolder).toBe("Assets/Images"));
    expect(
      screen.queryByRole("alertdialog", { name: "Move attachments?" }),
    ).not.toBeInTheDocument();
  });

  it("saves without asking when the old folder does not exist", async () => {
    drive({ "root-id": [node("note", "a.md", "markdown")] });
    render(<App />);
    await screen.findByText("a.md");

    const settings = await openVaultSettings();
    await changeAttachmentsPath(settings, "Media");

    await vi.waitFor(() => expect(getSettings().attachmentsFolder).toBe("Media"));
    expect(
      screen.queryByRole("alertdialog", { name: "Move attachments?" }),
    ).not.toBeInTheDocument();
  });

  it("shows the count and both paths; Cancel keeps the old setting", async () => {
    const { calls } = drive({
      "root-id": [node("att", "_attachments", "folder")],
      att: IMAGES,
    });
    render(<App />);
    await screen.findByText("_attachments");

    const settings = await openVaultSettings();
    await changeAttachmentsPath(settings, "Assets/Images");

    const dialog = await moveDialog();
    expect(dialog).toHaveTextContent("2 items");
    expect(dialog).toHaveTextContent("_attachments");
    expect(dialog).toHaveTextContent("Assets/Images");

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() =>
      expect(
        screen.queryByRole("alertdialog", { name: "Move attachments?" }),
      ).not.toBeInTheDocument(),
    );
    expect(getSettings().attachmentsFolder).toBe("_attachments");
    await vi.waitFor(() =>
      expect(within(settings).getByLabelText("Attachments folder")).toHaveValue("_attachments"),
    );
    expect(calls).toEqual([]);
  });

  it("Leave saves the new path and moves nothing", async () => {
    const { calls } = drive({
      "root-id": [node("att", "_attachments", "folder")],
      att: IMAGES,
    });
    render(<App />);
    await screen.findByText("_attachments");

    const settings = await openVaultSettings();
    await changeAttachmentsPath(settings, "Media");
    fireEvent.click(
      within(await moveDialog()).getByRole("button", { name: "Leave them where they are" }),
    );

    await vi.waitFor(() => expect(getSettings().attachmentsFolder).toBe("Media"));
    expect(
      screen.queryByRole("alertdialog", { name: "Move attachments?" }),
    ).not.toBeInTheDocument();
    expect(calls).toEqual([]);
  });

  it("moves and renames the old folder into a missing path, creating its parents", async () => {
    const { calls } = drive({
      "root-id": [node("att", "_attachments", "folder"), node("note", "a.md", "markdown")],
      att: IMAGES,
    });
    render(<App />);
    await screen.findByText("_attachments");

    const settings = await openVaultSettings();
    await changeAttachmentsPath(settings, "Assets/Images");
    fireEvent.click(within(await moveDialog()).getByRole("button", { name: "Move" }));

    await vi.waitFor(() =>
      expect(calls).toEqual([
        "create:root-id:Assets",
        "move:att:new-folder-1",
        "rename:att:Images",
      ]),
    );
    expect(getSettings().attachmentsFolder).toBe("Assets/Images");
    expect(await screen.findByText("Moved 2 attachments to Assets/Images")).toBeInTheDocument();
  });

  it("renames the moved folder by its new id when a move changes it (S3)", async () => {
    const { calls, children } = drive(
      {
        "root-id": [node("att", "_attachments", "folder"), node("note", "a.md", "markdown")],
        att: IMAGES,
      },
      { pathIds: true },
    );
    render(<App />);
    await screen.findByText("_attachments");

    const settings = await openVaultSettings();
    await changeAttachmentsPath(settings, "Assets/Images");
    fireEvent.click(within(await moveDialog()).getByRole("button", { name: "Move" }));

    await vi.waitFor(() =>
      expect(calls).toEqual([
        "create:root-id:Assets",
        "move:att:new-folder-1",
        "rename:new-folder-1/_attachments:Images",
      ]),
    );
    expect(await screen.findByText("Moved 2 attachments to Assets/Images")).toBeInTheDocument();
    expect(children.get("new-folder-1")?.map((n) => n.name)).toEqual(["Images"]);
    expect(children.get("new-folder-1/Images")).toEqual(IMAGES);
  });

  it.each([
    { backend: "Drive", pathIds: false, movedId: "att" },
    { backend: "S3", pathIds: true, movedId: "new-folder-1/_attachments" },
  ])(
    "says where the folder is when its rename fails after the move, and Retry only renames ($backend)",
    async ({ pathIds, movedId }) => {
      const failRename = new Set([movedId]);
      const { calls, children } = drive(
        {
          "root-id": [node("att", "_attachments", "folder"), node("note", "a.md", "markdown")],
          att: IMAGES,
        },
        { pathIds, failRename },
      );
      render(<App />);
      await screen.findByText("_attachments");

      const settings = await openVaultSettings();
      await changeAttachmentsPath(settings, "Assets/Images");
      fireEvent.click(within(await moveDialog()).getByRole("button", { name: "Move" }));

      expect(
        await screen.findByText(
          "The attachments are in Assets/_attachments: renaming the folder to Images failed.",
        ),
      ).toBeInTheDocument();
      expect(calls).toEqual([
        "create:root-id:Assets",
        "move:att:new-folder-1",
        `rename-failed:${movedId}`,
      ]);

      failRename.clear();
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));

      expect(await screen.findByText("Moved 2 attachments to Assets/Images")).toBeInTheDocument();
      expect(calls.slice(3)).toEqual([`rename:${movedId}:Images`]);
      expect(children.get("new-folder-1")?.map((n) => n.name)).toEqual(["Images"]);
    },
  );

  it("only renames when the new path is a sibling of the old folder", async () => {
    const { calls } = drive({
      "root-id": [node("att", "_attachments", "folder")],
      att: IMAGES,
    });
    render(<App />);
    await screen.findByText("_attachments");

    const settings = await openVaultSettings();
    await changeAttachmentsPath(settings, "Media");
    fireEvent.click(within(await moveDialog()).getByRole("button", { name: "Move" }));

    await vi.waitFor(() => expect(calls).toEqual(["rename:att:Media"]));
  });

  it("moves each child into an existing folder, then trashes the empty old folder", async () => {
    const { calls } = drive({
      "root-id": [node("att", "_attachments", "folder"), node("media", "Media", "folder")],
      att: IMAGES,
      media: [node("img-0", "old.png", "other")],
    });
    render(<App />);
    await screen.findByText("_attachments");

    const settings = await openVaultSettings();
    await changeAttachmentsPath(settings, "media");
    fireEvent.click(within(await moveDialog()).getByRole("button", { name: "Move" }));

    await vi.waitFor(() =>
      expect(calls).toEqual(["move:img-1:media", "move:img-2:media", "trash:att"]),
    );
    expect(await screen.findByText("Moved 2 attachments to media")).toBeInTheDocument();
    // Notes embed attachments by Drive file id: nothing rewrites a note.
    expect(calls.some((c) => c.startsWith("save:"))).toBe(false);
  });

  it("reports a failed move with counts, keeps the old folder, and retries the failures", async () => {
    const failMove = new Set(["img-2"]);
    const { calls } = drive(
      {
        "root-id": [node("att", "_attachments", "folder"), node("media", "Media", "folder")],
        att: IMAGES,
        media: [],
      },
      { failMove },
    );
    render(<App />);
    await screen.findByText("_attachments");

    const settings = await openVaultSettings();
    await changeAttachmentsPath(settings, "Media");
    fireEvent.click(within(await moveDialog()).getByRole("button", { name: "Move" }));

    expect(
      await screen.findByText("Moved 1 attachment; 1 failed. The old folder was kept."),
    ).toBeInTheDocument();
    expect(calls).toEqual(["move:img-1:media", "move-failed:img-2"]);

    failMove.clear();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await vi.waitFor(() =>
      expect(calls).toEqual([
        "move:img-1:media",
        "move-failed:img-2",
        "move:img-2:media",
        "trash:att",
      ]),
    );
    expect(await screen.findByText("Moved 1 attachment to Media")).toBeInTheDocument();
  });

  it("says the move keeps retrying, not 'back online', when Drive is unavailable while online", async () => {
    const { calls } = drive(
      {
        "root-id": [node("att", "_attachments", "folder"), node("media", "Media", "folder")],
        att: IMAGES,
        media: [],
      },
      { unavailable: true },
    );
    render(<App />);
    await screen.findByText("_attachments");

    const settings = await openVaultSettings();
    await changeAttachmentsPath(settings, "Media");
    fireEvent.click(within(await moveDialog()).getByRole("button", { name: "Move" }));

    expect(
      await screen.findByText("2 attachments will move to Media once Drive responds"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/when you are back online/)).toBeNull();
    expect(screen.queryByText(/will move once the server responds/)).toBeNull();
    expect(calls).not.toContain("trash:att");
  });

  it("never trashes the old folder when something is still in it", async () => {
    const { calls, children } = drive({
      "root-id": [node("att", "_attachments", "folder"), node("media", "Media", "folder")],
      att: IMAGES,
      media: [],
    });
    // Drive gains a file in the old folder after the listing the dialog counted.
    server.use(
      http.patch("/api/files/img-2", () => {
        calls.push("move:img-2:media");
        children.set("att", [node("img-late", "late.png", "other")]);
        return HttpResponse.json(node("img-2", "dog.jpg", "other"), {
          headers: { ETag: '"moved"' },
        });
      }),
    );
    render(<App />);
    await screen.findByText("_attachments");

    const settings = await openVaultSettings();
    await changeAttachmentsPath(settings, "Media");
    fireEvent.click(within(await moveDialog()).getByRole("button", { name: "Move" }));

    expect(
      await screen.findByText(
        "Moved 2 attachments to Media. The old folder was kept: it is not empty.",
      ),
    ).toBeInTheDocument();
    expect(calls).toEqual(["move:img-1:media", "move:img-2:media"]);
  });

  // test-timeout-allowed: remounts App to simulate a reload; the persisted state is what it tests.
  it("queues the move offline, survives a reload and replays it on reconnect", async () => {
    const { calls, listed } = drive({
      "root-id": [node("att", "_attachments", "folder"), node("media", "Media", "folder")],
      att: IMAGES,
      media: [],
    });
    const first = render(<App />);
    await screen.findByText("_attachments");
    // Load both listings so the dialog can count and resolve offline.
    fireEvent.click(screen.getByText("_attachments"));
    fireEvent.click(screen.getByText("Media"));
    await vi.waitFor(() => expect(listed).toEqual(expect.arrayContaining(["att", "media"])));

    setOnline(false);
    const settings = await openVaultSettings();
    await changeAttachmentsPath(settings, "Media");
    fireEvent.click(within(await moveDialog()).getByRole("button", { name: "Move" }));

    expect(
      await screen.findByText("2 attachments will move to Media when you are back online"),
    ).toBeInTheDocument();
    // Pins the ops seedQueuedAttachmentsMove() writes: without onlyIfEmpty a failed replay would
    // trash _attachments with images still inside.
    expect(await readAllPendingOps()).toEqual([
      expect.objectContaining({
        kind: "move_file",
        targetId: "img-1",
        targetName: "cat.png",
        parentId: "media",
        previousParentId: "att",
      }),
      expect.objectContaining({
        kind: "move_file",
        targetId: "img-2",
        targetName: "dog.jpg",
        parentId: "media",
        previousParentId: "att",
      }),
      expect.objectContaining({
        kind: "delete_folder",
        targetId: "att",
        targetName: "_attachments",
        previousParentId: "root-id",
        previousNode: expect.objectContaining({ id: "att", name: "_attachments" }),
        onlyIfEmpty: true,
        previousSubtree: { folders: [{ folderId: "att", nodes: [] }], files: [] },
      }),
    ]);

    first.unmount();
    server.use(
      http.get("/api/session", () => HttpResponse.error()),
      http.get("/api/root", () => HttpResponse.error()),
      http.get("/api/folders/:id/children", () => HttpResponse.error()),
    );
    render(<App />);
    await screen.findByText("Media");
    expect(await readAllPendingOps()).toHaveLength(3);
    expect(calls).toEqual([]);

    server.resetHandlers();
    const { calls: replay } = drive({
      "root-id": [node("att", "_attachments", "folder"), node("media", "Media", "folder")],
      att: IMAGES,
      media: [],
    });
    setOnline(true);
    await vi.waitFor(() =>
      expect(replay).toEqual(["move:img-1:media", "move:img-2:media", "trash:att"]),
    );
    await vi.waitFor(async () => expect(await readAllPendingOps()).toHaveLength(0));
  });
  it("keeps the old folder when a queued move fails on replay", async () => {
    // Queueing through the UI is covered by "queues the move offline"; start from its result
    // after a reload, offline.
    await seedQueuedAttachmentsMove();
    setOnline(false);
    server.use(
      http.get("/api/session", () => HttpResponse.error()),
      http.get("/api/root", () => HttpResponse.error()),
      http.get("/api/folders/:id/children", () => HttpResponse.error()),
    );
    render(<App />);
    await screen.findByText("Media");
    expect(screen.queryByText("_attachments")).not.toBeInTheDocument();
    expect(getSettings().attachmentsFolder).toBe("Media");
    expect(await readAllPendingOps()).toHaveLength(3);

    server.resetHandlers();
    const { calls } = drive(
      {
        "root-id": [node("att", "_attachments", "folder"), node("media", "Media", "folder")],
        att: IMAGES,
        media: [],
      },
      { failMove: new Set(["img-2"]) },
    );
    setOnline(true);
    // The trash step checks Drive at replay time, finds dog.jpg still there and stands down:
    // the folder comes back in the tree and a notice says why it was kept.
    expect(
      await screen.findByText("Kept _attachments: it still had items in it"),
    ).toBeInTheDocument();
    await vi.waitFor(async () => {
      const ops = await readAllPendingOps();
      expect(ops.map((op) => op.kind)).toEqual(["move_file"]);
    });
    expect(screen.getByRole("treeitem", { name: /_attachments/ })).toBeInTheDocument();
    expect(calls).toEqual(["move:img-1:media", "move-failed:img-2"]);
  });

  it("asks Drive again when the cached empty listing of the old folder is stale", async () => {
    const { children, listed } = drive({
      "root-id": [node("att", "_attachments", "folder")],
      att: [],
    });
    render(<App />);
    await screen.findByText("_attachments");
    fireEvent.click(screen.getByText("_attachments"));
    await vi.waitFor(() => expect(listed).toContain("att"));

    // Another device adds attachments; the empty listing here is now minutes old.
    children.set("att", IMAGES);
    const later = Date.now() + 5 * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(later);

    const settings = await openVaultSettings();
    await changeAttachmentsPath(settings, "Media");
    expect(await moveDialog()).toHaveTextContent("has 2 items");
    expect(getSettings().attachmentsFolder).toBe("_attachments");
  });

  it("holds the field read-only while Drive is checked, and settles a closed Settings as Cancel", async () => {
    drive({
      "root-id": [node("att", "_attachments", "folder")],
      att: IMAGES,
    });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get("/api/folders/att/children", async () => {
        await gate;
        return HttpResponse.json({ nodes: IMAGES });
      }),
    );
    render(<App />);
    await screen.findByText("_attachments");

    const settings = await openVaultSettings();
    await changeAttachmentsPath(settings, "Media");
    const input = within(settings).getByLabelText("Attachments folder");
    await vi.waitFor(() => expect(input).toHaveAttribute("readonly"));
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input).toHaveValue("Media");

    // The Escape above already closed Settings, with the move still being checked.
    release();
    await vi.waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByRole("alertdialog", { name: "Move attachments?" })).toBeNull();
    expect(getSettings().attachmentsFolder).toBe("_attachments");
  });

  it("offers nothing when another folder setting names the old folder itself", async () => {
    localStorage.setItem("markyard:settings", JSON.stringify({ templatesFolder: "_ATTACHMENTS" }));
    const { calls } = drive({
      "root-id": [node("att", "_attachments", "folder")],
      att: IMAGES,
    });
    render(<App />);
    await screen.findByText("_attachments");

    const settings = await openVaultSettings();
    await changeAttachmentsPath(settings, "Media");
    await vi.waitFor(() => expect(getSettings().attachmentsFolder).toBe("Media"));
    expect(screen.queryByRole("alertdialog", { name: "Move attachments?" })).toBeNull();
    expect(calls).toEqual([]);
  });

  it("leaves other configured folders inside the old folder where they are", async () => {
    localStorage.setItem(
      "markyard:settings",
      JSON.stringify({ stylesFolder: "_attachments/Styles" }),
    );
    const { calls } = drive({
      "root-id": [node("att", "_attachments", "folder"), node("media", "Media", "folder")],
      att: [...IMAGES, node("styles", "styles", "folder")],
      media: [],
    });
    render(<App />);
    await screen.findByText("_attachments");

    const settings = await openVaultSettings();
    await changeAttachmentsPath(settings, "Assets");
    const dialog = await moveDialog();
    expect(dialog).toHaveTextContent("has 2 items");
    expect(dialog).toHaveTextContent("styles stays: it holds your Styles folder.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Move" }));

    expect(
      await screen.findByText(
        "Moved 2 attachments to Assets. The old folder was kept: it is not empty.",
      ),
    ).toBeInTheDocument();
    expect(calls).toEqual([
      "create:root-id:Assets",
      "move:img-1:new-folder-1",
      "move:img-2:new-folder-1",
    ]);
  });

  it("does not offer Move when the new path is inside the old folder", async () => {
    const { calls } = drive({
      "root-id": [node("att", "_attachments", "folder")],
      att: IMAGES,
    });
    render(<App />);
    await screen.findByText("_attachments");

    const settings = await openVaultSettings();
    await changeAttachmentsPath(settings, "_attachments/Images");
    const dialog = await moveDialog();
    expect(dialog).toHaveTextContent("The new folder is inside the old one");
    const move = within(dialog).getByRole("button", { name: "Move" });
    expect(move).toBeDisabled();
    expect(move).toHaveAccessibleDescription(/inside the old one/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Leave them where they are" }));
    await vi.waitFor(() => expect(getSettings().attachmentsFolder).toBe("_attachments/Images"));
    expect(calls).toEqual([]);
  });
});
