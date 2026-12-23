import { QueryClient } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { createElement } from "react";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { moveFile, renameAttachment, renameFile, type DriveNode, type VaultIndex } from "./api";
import {
  DriveChanges,
  MAX_SNAPSHOT_INTERVAL_MS,
  useDriveChangesPolling,
  type ChangesMode,
} from "./driveChanges";
import {
  readCachedVaultIndex,
  readPendingWrite,
  upsertPendingWrite,
  writeCachedSession,
  writeCachedVaultIndex,
} from "./localCache";
import { clearSelfWrites, isSelfChange, markSelfWrite } from "./selfWrites";
import { childrenKey, VAULT_INDEX_KEY } from "./treeCache";

const server = setupServer();

beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  server.resetHandlers();
  clearSelfWrites();
});
afterAll(() => server.close());
// Changes state and vault index cache are scoped to the signed-in account.
beforeEach(() => writeCachedSession("owner@example.com"));

const T0 = "2026-11-20T12:00:00.000Z";
const T1 = "2026-11-20T12:05:00.000Z";
const T2 = "2026-11-20T12:10:00.000Z";

function node(id: string, name: string, kind: DriveNode["kind"] = "markdown"): DriveNode {
  return { id, name, kind, modifiedTime: T0 };
}

function seededClient(): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["root"], node("root", "Notes", "folder"));
  client.setQueryData(childrenKey("root"), [node("a", "a.md"), node("sub", "Sub", "folder")]);
  client.setQueryData(childrenKey("sub"), [node("b", "b.md")]);
  client.setQueryData(childrenKey("other"), [node("c", "c.md")]);
  client.setQueryData(VAULT_INDEX_KEY, baseIndex());
  return client;
}

function baseIndex(): VaultIndex {
  return {
    rootId: "root",
    folders: [
      { id: "sub", name: "Sub", parentId: "root", modifiedTime: T0 },
      { id: "other", name: "Other", parentId: "root", modifiedTime: T0 },
    ],
    files: [
      { id: "a", name: "a.md", parentId: "root", modifiedTime: T0 },
      { id: "b", name: "b.md", parentId: "sub", modifiedTime: T0 },
      { id: "c", name: "c.md", parentId: "other", modifiedTime: T0 },
    ],
    images: [],
    truncated: false,
  };
}

function isInvalidated(client: QueryClient, folderId: string): boolean {
  return client.getQueryState(childrenKey(folderId))?.isInvalidated ?? false;
}

function isIndexInvalidated(client: QueryClient): boolean {
  return client.getQueryState(VAULT_INDEX_KEY)?.isInvalidated ?? false;
}

function mockSnapshotServer(indexes: VaultIndex[]) {
  let indexCalls = 0;
  let changesCalls = 0;
  server.use(
    http.get("/api/vault/index", () => {
      const next = indexes[Math.min(indexCalls, indexes.length - 1)];
      indexCalls += 1;
      return HttpResponse.json(next);
    }),
    http.get("/api/changes/start-token", () => {
      changesCalls += 1;
      return HttpResponse.json({ code: "unsupported", message: "No delta feed" }, { status: 501 });
    }),
    http.get("/api/changes", () => {
      changesCalls += 1;
      return HttpResponse.json({ code: "unsupported", message: "No delta feed" }, { status: 501 });
    }),
  );
  return {
    get indexCalls() {
      return indexCalls;
    },
    get changesCalls() {
      return changesCalls;
    },
  };
}

describe("DriveChanges snapshot mode", () => {
  it("records a baseline on the first snapshot poll without reporting changes", async () => {
    const first = baseIndex();
    const calls = mockSnapshotServer([first]);
    const client = seededClient();
    const changes = new DriveChanges(client);
    changes.setMode("snapshot");

    await changes.poll();

    expect(calls.indexCalls).toBe(1);
    expect(calls.changesCalls).toBe(0);
    expect(changes.getSnapshot().recent).toEqual([]);
    expect(changes.getSnapshot().external).toBeNull();
    expect(isInvalidated(client, "root")).toBe(false);
    expect(isInvalidated(client, "sub")).toBe(false);
    expect(isInvalidated(client, "other")).toBe(false);
    expect(isIndexInvalidated(client)).toBe(false);
    expect(await readCachedVaultIndex()).toEqual(first);
  });

  it("treats a new id as a create", async () => {
    const first = baseIndex();
    const second: VaultIndex = {
      ...first,
      files: [
        ...first.files,
        { id: "new-note", name: "new.md", parentId: "sub", modifiedTime: T1 },
      ],
      images: [{ id: "img-1", name: "photo.png", parentId: "other", modifiedTime: T1 }],
    };
    const calls = mockSnapshotServer([first, second]);
    const client = seededClient();
    const changes = new DriveChanges(client);
    changes.setMode("snapshot");

    await changes.poll();
    await changes.poll();

    expect(calls.changesCalls).toBe(0);
    expect(isInvalidated(client, "sub")).toBe(true);
    expect(isInvalidated(client, "other")).toBe(true);
    expect(isInvalidated(client, "root")).toBe(false);
    // The index query takes the index just read: nothing needs to download it again (#228).
    expect(isIndexInvalidated(client)).toBe(false);
    expect(client.getQueryData(VAULT_INDEX_KEY)).toEqual(second);
    expect(changes.getSnapshot().recent).toEqual([
      { id: "new-note", name: "new.md", parentId: "sub", time: T1 },
    ]);
  });

  it("treats a changed modifiedTime as an update and checks the open note", async () => {
    const first = baseIndex();
    const second: VaultIndex = {
      ...first,
      files: first.files.map((file) => (file.id === "a" ? { ...file, modifiedTime: T1 } : file)),
    };
    const calls = mockSnapshotServer([first, second]);
    server.use(
      http.get(
        "/api/files/a/content",
        () => new HttpResponse("theirs", { headers: { ETag: '"r2"' } }),
      ),
    );
    const client = seededClient();
    client.setQueryData(["files", "a", "content"], { text: "mine", revision: '"r1"' });
    const changes = new DriveChanges(client);
    changes.setMode("snapshot");
    changes.setOpenFileId("a");

    await changes.poll();
    await changes.poll();

    expect(calls.changesCalls).toBe(0);
    expect(isInvalidated(client, "root")).toBe(true);
    expect(isInvalidated(client, "sub")).toBe(false);
    expect(client.getQueryData(VAULT_INDEX_KEY)).toEqual(second);
    expect(changes.getSnapshot().recent).toEqual([
      { id: "a", name: "a.md", parentId: "root", time: T1 },
    ]);
    expect(changes.getSnapshot().external?.fileId).toBe("a");
  });

  it("treats a missing id as a delete", async () => {
    const first = baseIndex();
    const second: VaultIndex = {
      ...first,
      files: first.files.map((file) => (file.id === "b" ? { ...file, modifiedTime: T1 } : file)),
    };
    const third: VaultIndex = {
      ...second,
      files: second.files.filter((file) => file.id !== "b"),
    };
    const calls = mockSnapshotServer([first, second, third]);
    const client = seededClient();
    const changes = new DriveChanges(client);
    changes.setMode("snapshot");

    await changes.poll();
    await changes.poll();
    expect(changes.getSnapshot().recent.map((entry) => entry.id)).toEqual(["b"]);

    // Reset invalidation flags before the delete poll.
    client.setQueryData(childrenKey("sub"), [node("b", "b.md")]);
    await changes.poll();

    expect(calls.changesCalls).toBe(0);
    expect(isInvalidated(client, "sub")).toBe(true);
    expect(isInvalidated(client, "root")).toBe(false);
    expect(changes.getSnapshot().recent).toEqual([]);
  });

  it("shows an external rename as one delete plus one create", async () => {
    const first = baseIndex();
    const second: VaultIndex = {
      ...first,
      files: first.files.map((file) => (file.id === "a" ? { ...file, modifiedTime: T1 } : file)),
    };
    const third: VaultIndex = {
      ...second,
      files: [
        ...second.files.filter((file) => file.id !== "a"),
        { id: "a-renamed", name: "renamed.md", parentId: "sub", modifiedTime: T2 },
      ],
    };
    const calls = mockSnapshotServer([first, second, third]);
    const client = seededClient();
    const changes = new DriveChanges(client);
    changes.setMode("snapshot");

    await changes.poll();
    await changes.poll();
    expect(changes.getSnapshot().recent.map((entry) => entry.id)).toEqual(["a"]);

    client.setQueryData(childrenKey("root"), [node("a", "a.md"), node("sub", "Sub", "folder")]);
    client.setQueryData(childrenKey("sub"), [node("b", "b.md")]);
    await changes.poll();

    expect(calls.changesCalls).toBe(0);
    expect(isInvalidated(client, "root")).toBe(true);
    expect(isInvalidated(client, "sub")).toBe(true);
    expect(isInvalidated(client, "other")).toBe(false);
    expect(changes.getSnapshot().recent).toEqual([
      { id: "a-renamed", name: "renamed.md", parentId: "sub", time: T2 },
    ]);
  });

  it("does not report our own S3 rename or move as an external create", async () => {
    const nowIso = new Date().toISOString();
    const first = baseIndex();
    const second: VaultIndex = {
      ...first,
      files: [
        ...first.files.filter((file) => file.id !== "a"),
        { id: "a-renamed-id", name: "renamed.md", parentId: "root", modifiedTime: nowIso },
      ],
    };
    const calls = mockSnapshotServer([first, second]);
    server.use(
      http.patch("/api/files/a", () =>
        HttpResponse.json(
          { id: "a-renamed-id", name: "renamed.md", kind: "markdown", modifiedTime: nowIso },
          { headers: { ETag: '"r2"' } },
        ),
      ),
      http.patch("/api/files/b", () =>
        HttpResponse.json(
          { id: "b-moved-id", name: "b.md", kind: "markdown", modifiedTime: nowIso },
          { headers: { ETag: '"r2"' } },
        ),
      ),
      http.patch("/api/attachments/img-old", () =>
        HttpResponse.json({
          id: "img-new",
          name: "new.png",
          mimeType: "image/png",
          modifiedTime: nowIso,
          url: "/api/files/img-new/blob",
        }),
      ),
    );

    const client = seededClient();
    const changes = new DriveChanges(client);
    changes.setMode("snapshot");

    await changes.poll();

    await renameFile("a", "renamed.md");
    await moveFile("b", "other");
    await renameAttachment("img-old", "new.png");
    expect(isSelfChange("b-moved-id", nowIso)).toBe(true);
    expect(isSelfChange("img-new", nowIso)).toBe(true);
    // As the app does with the result of a rename.
    client.setQueryData(childrenKey("root"), [
      node("a-renamed-id", "renamed.md"),
      node("sub", "Sub", "folder"),
    ]);

    await changes.poll();

    expect(calls.changesCalls).toBe(0);
    expect(changes.getSnapshot().recent).toEqual([]);
    expect(isInvalidated(client, "root")).toBe(false);
  });

  it("never touches a pending write when the note changes or disappears", async () => {
    await upsertPendingWrite("a", "local edit a", '"r1"', "base a");
    await upsertPendingWrite("b", "local edit b", '"r1"', "base b");

    const first = baseIndex();
    const second: VaultIndex = {
      ...first,
      files: [
        { id: "a", name: "a.md", parentId: "root", modifiedTime: T1 },
        // b disappears in the new snapshot
        { id: "c", name: "c.md", parentId: "other", modifiedTime: T0 },
      ],
    };
    mockSnapshotServer([first, second]);
    server.use(
      http.get(
        "/api/files/a/content",
        () => new HttpResponse("someone else", { headers: { ETag: '"r9"' } }),
      ),
    );

    const client = seededClient();
    client.setQueryData(["files", "a", "content"], { text: "local edit a", revision: '"r1"' });
    client.setQueryData(["files", "b", "content"], { text: "local edit b", revision: '"r1"' });

    const changes = new DriveChanges(client);
    changes.setMode("snapshot");
    changes.setOpenFileId("a");

    await changes.poll();
    await changes.poll();

    expect(await readPendingWrite("a")).toMatchObject({
      fileId: "a",
      text: "local edit a",
      baseRevision: '"r1"',
      baseText: "base a",
    });
    expect(await readPendingWrite("b")).toMatchObject({
      fileId: "b",
      text: "local edit b",
      baseRevision: '"r1"',
      baseText: "base b",
    });
    expect(client.getQueryData(["files", "a", "content"])).toEqual({
      text: "local edit a",
      revision: '"r1"',
    });
    expect(client.getQueryData(["files", "b", "content"])).toEqual({
      text: "local edit b",
      revision: '"r1"',
    });
    expect(client.getQueryState(["files", "a", "content"])?.isInvalidated).toBe(false);
    expect(client.getQueryState(["files", "b", "content"])?.isInvalidated).toBe(false);
    expect(changes.getSnapshot().external?.fileId).toBe("a");
  });

  it("raises no banner when an open note with a pending write is deleted or matches its base", async () => {
    await upsertPendingWrite("a", "local edit a", '"r1"', "base a");
    await upsertPendingWrite("b", "local edit b", '"r1"', "base b");

    const first = baseIndex();
    const second: VaultIndex = {
      ...first,
      files: [
        { id: "a", name: "a.md", parentId: "root", modifiedTime: T1 },
        { id: "b", name: "b.md", parentId: "sub", modifiedTime: T0 },
        { id: "c", name: "c.md", parentId: "other", modifiedTime: T0 },
      ],
    };
    const third: VaultIndex = {
      ...second,
      files: second.files.filter((file) => file.id !== "b"),
    };
    mockSnapshotServer([first, second, third]);
    server.use(
      http.get(
        "/api/files/a/content",
        () => new HttpResponse("base a", { headers: { ETag: '"r2"' } }),
      ),
    );

    const client = seededClient();
    client.setQueryData(["files", "a", "content"], { text: "local edit a", revision: '"r1"' });
    client.setQueryData(["files", "b", "content"], { text: "local edit b", revision: '"r1"' });

    const changes = new DriveChanges(client);
    changes.setMode("snapshot");
    changes.setOpenFileId("a");

    await changes.poll();
    await changes.poll();
    expect(changes.getSnapshot().external).toBeNull();

    changes.setOpenFileId("b");
    await changes.poll();
    expect(changes.getSnapshot().external).toBeNull();
    expect(await readPendingWrite("b")).toMatchObject({
      fileId: "b",
      text: "local edit b",
      baseRevision: '"r1"',
      baseText: "base b",
    });
    expect(client.getQueryData(["files", "b", "content"])).toEqual({
      text: "local edit b",
      revision: '"r1"',
    });
    expect(client.getQueryState(["files", "b", "content"])?.isInvalidated).toBe(false);
  });

  it("seeds its first snapshot baseline from the persisted vault index after reload", async () => {
    const persisted = baseIndex();
    await writeCachedVaultIndex(persisted);
    const updated: VaultIndex = {
      ...persisted,
      files: [
        ...persisted.files,
        { id: "after-reload", name: "remote.md", parentId: "sub", modifiedTime: T1 },
      ],
    };
    mockSnapshotServer([updated]);
    const client = seededClient();
    const changes = new DriveChanges(client);
    changes.setMode("snapshot");

    await changes.poll();

    expect(isInvalidated(client, "sub")).toBe(true);
    expect(changes.getSnapshot().recent).toEqual([
      { id: "after-reload", name: "remote.md", parentId: "sub", time: T1 },
    ]);
  });

  it("skips deletes when the new index is truncated", async () => {
    const first = baseIndex();
    const second: VaultIndex = {
      ...first,
      files: first.files.filter((file) => file.id !== "b"),
      truncated: true,
    };
    mockSnapshotServer([first, second]);
    const client = seededClient();
    const changes = new DriveChanges(client);
    changes.setMode("snapshot");

    await changes.poll();
    await changes.poll();

    expect(isInvalidated(client, "sub")).toBe(false);
    expect(isIndexInvalidated(client)).toBe(false);
  });

  it("clears the snapshot baseline on reset while keeping snapshot mode", async () => {
    const first = baseIndex();
    const second: VaultIndex = {
      ...first,
      files: [
        ...first.files,
        { id: "new-after-reset", name: "x.md", parentId: "sub", modifiedTime: T1 },
      ],
    };
    const calls = mockSnapshotServer([first, second]);
    const client = seededClient();
    const changes = new DriveChanges(client);
    changes.setMode("snapshot");

    await changes.poll();
    changes.reset();
    await changes.poll();

    expect(calls.indexCalls).toBe(2);
    expect(calls.changesCalls).toBe(0);
    expect(changes.getSnapshot().recent).toEqual([]);
    expect(isInvalidated(client, "sub")).toBe(false);
  });

  it("adds pending operations to the index it hands over, and reports the change", async () => {
    const second: VaultIndex = {
      ...baseIndex(),
      files: [...baseIndex().files, { id: "n", name: "n.md", parentId: "sub", modifiedTime: T1 }],
    };
    mockSnapshotServer([baseIndex(), second]);
    const client = seededClient();
    const changes = new DriveChanges(client);
    changes.setMode("snapshot");
    const overlaid: VaultIndex = { ...second, files: [] };
    const onVaultChange = vi.fn();
    changes.setHooks({ overlayVaultIndex: () => overlaid, onVaultChange });

    await changes.poll();
    expect(onVaultChange).not.toHaveBeenCalled();
    await changes.poll();
    expect(client.getQueryData(VAULT_INDEX_KEY)).toEqual(overlaid);
    expect(onVaultChange.mock.calls).toEqual([[second]]);
  });

  it("asks for the index again when this device changed the cached one during the poll", async () => {
    const second: VaultIndex = { ...baseIndex(), files: [] };
    mockSnapshotServer([baseIndex(), second]);
    const client = seededClient();
    const changes = new DriveChanges(client);
    changes.setMode("snapshot");
    await changes.poll();
    const local: VaultIndex = { ...baseIndex(), folders: [] };
    client.setQueryData(VAULT_INDEX_KEY, local, { updatedAt: Date.now() + 60_000 });
    await changes.poll();
    expect(client.getQueryData(VAULT_INDEX_KEY)).toEqual(local);
    expect(isIndexInvalidated(client)).toBe(true);
  });

  it("hands no index over when a write of ours ended during the poll", async () => {
    const second: VaultIndex = {
      ...baseIndex(),
      files: [...baseIndex().files, { id: "n", name: "n.md", parentId: "sub", modifiedTime: T1 }],
    };
    mockSnapshotServer([baseIndex(), second]);
    const client = seededClient();
    const changes = new DriveChanges(client);
    changes.setMode("snapshot");
    const onVaultChange = vi.fn();
    changes.setHooks({ onVaultChange });
    await changes.poll();
    server.events.on("request:start", () => markSelfWrite("a"));
    await changes.poll();
    server.events.removeAllListeners();
    expect(onVaultChange.mock.calls).toEqual([[undefined]]);
    expect(isIndexInvalidated(client)).toBe(true);
  });

  it("refreshes a folder that still shows a note deleted elsewhere right after our save", async () => {
    const second: VaultIndex = {
      ...baseIndex(),
      files: baseIndex().files.filter((file) => file.id !== "b"),
    };
    mockSnapshotServer([baseIndex(), second]);
    const client = seededClient();
    const changes = new DriveChanges(client);
    changes.setMode("snapshot");
    await changes.poll();
    markSelfWrite("b");
    await changes.poll();
    expect(isInvalidated(client, "sub")).toBe(true);
    expect(isInvalidated(client, "root")).toBe(false);
  });

  it("refreshes every folder once the index is complete again", async () => {
    mockSnapshotServer([{ ...baseIndex(), truncated: true }, baseIndex()]);
    const client = seededClient();
    const changes = new DriveChanges(client);
    changes.setMode("snapshot");
    await changes.poll();
    expect(changes.seesEveryChange()).toBe(false);
    await changes.poll();
    expect(changes.seesEveryChange()).toBe(true);
    expect(isInvalidated(client, "other")).toBe(true);
  });

  it("leaves the stored index alone when nothing changed", async () => {
    mockSnapshotServer([baseIndex()]);
    const changes = new DriveChanges(seededClient());
    changes.setMode("snapshot");
    await changes.poll();
    const edited: VaultIndex = { ...baseIndex(), folders: [] };
    await writeCachedVaultIndex(edited);
    await changes.poll();
    expect(await readCachedVaultIndex()).toEqual(edited);
  });

  it.each([
    ["an image's creation time", { images: [{ id: "i", createdTime: T1 }] }],
    ["the truncated flag", { truncated: true }],
  ])("stores the index again when only %s changed", async (_name, change) => {
    const image = { id: "i", name: "i.png", parentId: "sub", modifiedTime: T0 };
    const first: VaultIndex = { ...baseIndex(), images: [image] };
    const second = {
      ...first,
      ...change,
      images: [{ ...image, ...("images" in change ? change.images[0] : {}) }],
    } as VaultIndex;
    mockSnapshotServer([first, second]);
    const changes = new DriveChanges(seededClient());
    changes.setMode("snapshot");
    await changes.poll();
    await changes.poll();
    expect(await readCachedVaultIndex()).toEqual(second);
  });

  describe("background polling", () => {
    function start(mode: ChangesMode) {
      const changes = new DriveChanges(seededClient());
      const poll = vi.spyOn(changes, "poll");
      function Harness() {
        useDriveChangesPolling(changes, true, mode);
        return null;
      }
      render(createElement(Harness));
      return { changes, poll };
    }

    async function startQuiet() {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const harness = start("snapshot");
      // Stands in for polls that find nothing: the real ones wait on IndexedDB.
      harness.poll.mockResolvedValue();
      await vi.advanceTimersByTimeAsync(0);
      return harness;
    }

    it("slows down while nothing changes, and polls at once on focus", async () => {
      const { poll } = await startQuiet();
      poll.mockClear();
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(poll.mock.calls.length).toBeGreaterThan(4);
      expect(poll.mock.calls.length).toBeLessThan(10);

      poll.mockClear();
      window.dispatchEvent(new Event("focus"));
      expect(poll).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(poll).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(119_000);
      expect(poll).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1000);
      expect(poll).toHaveBeenCalledTimes(3);
    });

    it("starts over after a change by others or a failure", async () => {
      const edited: VaultIndex = {
        ...baseIndex(),
        files: baseIndex().files.map((file) => ({ ...file, modifiedTime: T1 })),
      };
      const first = baseIndex();
      mockSnapshotServer([first, first, first, first, first, edited, edited]);
      const changes = new DriveChanges(seededClient());
      changes.setMode("snapshot");
      const delays: number[] = [];
      const backgroundPoll = async () => {
        changes.extendPollDelay();
        await changes.poll();
        delays.push(changes.pollDelay() / 60_000);
      };
      await changes.poll();
      for (let index = 0; index < 6; index += 1) {
        await backgroundPoll();
      }
      expect(delays).toEqual([2, 4, MAX_SNAPSHOT_INTERVAL_MS / 60_000, 5, 1, 2]);
      server.use(http.get("/api/vault/index", () => HttpResponse.error()));
      await backgroundPoll();
      expect(delays.at(-1)).toBe(1);
    });

    it("keeps the one-minute interval on the changes feed", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const { poll } = start("delta");
      poll.mockResolvedValue();
      await vi.advanceTimersByTimeAsync(0);
      poll.mockClear();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(poll).toHaveBeenCalledTimes(10);
    });

    it("polls once when a return to the app fires both visibilitychange and focus", async () => {
      const { poll } = await startQuiet();
      poll.mockClear();
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
      window.dispatchEvent(new Event("focus"));
      expect(poll).toHaveBeenCalledTimes(1);
      window.dispatchEvent(new Event("focus"));
      expect(poll).toHaveBeenCalledTimes(2);
      window.dispatchEvent(new Event("focus"));
      expect(poll).toHaveBeenCalledTimes(3);
    });
  });

  it("polls immediately when switching from delta mode to snapshot mode", async () => {
    const calls = mockSnapshotServer([baseIndex()]);
    const client = seededClient();
    const changes = new DriveChanges(client);

    function Harness({ mode }: { mode: ChangesMode }) {
      useDriveChangesPolling(changes, true, mode);
      return null;
    }

    const { rerender } = render(createElement(Harness, { mode: "delta" }));
    await vi.waitFor(() => expect(calls.changesCalls).toBe(1));
    expect(calls.indexCalls).toBe(0);

    rerender(createElement(Harness, { mode: "snapshot" }));
    await vi.waitFor(() => expect(calls.indexCalls).toBe(1));
    expect(calls.changesCalls).toBe(1);
  });
});
