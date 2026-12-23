import { QueryClient } from "@tanstack/react-query";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { DriveNode } from "./api";
import {
  clearLocalCache,
  discardPendingWrite,
  hasPersistedPendingWork,
  onStoredNotesChange,
  readAllPendingOps,
  readCachedFile,
  readCachedFileStamps,
  readCachedFolderIds,
  readPendingWrite,
  readStoredNotes,
  readSyncedFile,
  restoreDeletedFileInDb,
  upsertPendingWrite,
  writeCachedFile,
  writeCachedFolder,
  writeCachedSession,
} from "./localCache";
import { isLocalId } from "./localIds";
import { OpsQueue } from "./opsQueue";
import { SyncQueue } from "./syncQueue";
import { childrenKey } from "./treeCache";

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  server.resetHandlers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setOnline(true);
});

afterAll(() => {
  server.close();
});

function setOnline(online: boolean): void {
  Object.defineProperty(navigator, "onLine", { configurable: true, value: online });
}

function makeNode(id: string, name: string, kind: DriveNode["kind"]): DriveNode {
  return { id, name, kind, modifiedTime: "2026-11-23T10:00:00.000Z" };
}

/** Makes every write to the named stores fail as it does when the storage quota is used up. */
function fillStorage(...stores: string[]) {
  const spies = (["put", "add"] as const).map((method) => {
    const original = IDBObjectStore.prototype[method];
    return vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      if (stores.includes(this.name)) {
        throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      }
      return key === undefined ? original.call(this, value) : original.call(this, value, key);
    });
  });
  return {
    free: () => spies.forEach((spy) => spy.mockRestore()),
    attempts: () => spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0),
  };
}

function makeHarness() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const syncQueue = new SyncQueue(queryClient);
  const opsQueue = new OpsQueue(queryClient, syncQueue);
  syncQueue.setOnLocalFileFlush(() => {
    void opsQueue.flushAll();
  });
  return {
    queryClient,
    syncQueue,
    opsQueue,
    dispose: () => {
      opsQueue.dispose();
      syncQueue.dispose();
    },
  };
}

function recordPuts(fileId: string) {
  const puts: { ifMatch: string | null; text: string }[] = [];
  server.use(
    http.put(`/api/files/${fileId}/content`, async ({ request }) => {
      puts.push({ ifMatch: request.headers.get("If-Match"), text: await request.text() });
      return new HttpResponse(null, { status: 204, headers: { ETag: `"etag-${puts.length}-up"` } });
    }),
  );
  return puts;
}

const failures: [string, () => void][] = [
  ["IndexedDB is missing", () => vi.stubGlobal("indexedDB", undefined)],
  ["storage is full", () => void fillStorage("outbox", "ops")],
];

describe.each(failures)("when %s", (_name, breakStorage) => {
  it("uploads an edit saved online", async () => {
    breakStorage();
    const puts = recordPuts("doc-1");
    const { syncQueue, dispose } = makeHarness();

    const state = await syncQueue.saveAndSettle("doc-1", "my edit", '"etag-1"', "old");

    expect(state).toEqual({ status: "synced" });
    expect(puts).toEqual([{ ifMatch: '"etag-1"', text: "my edit" }]);
    expect(await hasPersistedPendingWork()).toBe(false);
    dispose();
  });

  it("says an offline edit is not stored, then uploads the latest text once online", async () => {
    breakStorage();
    const puts = recordPuts("doc-1");
    const { syncQueue, dispose } = makeHarness();
    setOnline(false);

    await syncQueue.saveAndSettle("doc-1", "first", '"etag-1"', "old");
    const state = await syncQueue.saveAndSettle("doc-1", "second", '"etag-1"', "old");
    expect(state).toMatchObject({ status: "error", notStored: true });
    expect(syncQueue.getSnapshot().pendingCount).toBe(1);

    setOnline(true);
    await syncQueue.flushAll();
    expect(puts).toEqual([{ ifMatch: '"etag-1"', text: "second" }]);
    expect(syncQueue.getFileState("doc-1")).toEqual({ status: "synced" });
    dispose();
  });

  it("keeps a queued operation and sends it, with the edits made to the new note", async () => {
    breakStorage();
    const { queryClient, syncQueue, opsQueue, dispose } = makeHarness();
    queryClient.setQueryData(childrenKey("root"), []);
    const created: { name: string; text: string }[] = [];
    server.use(
      http.post("/api/folders/root/files", async ({ request }) => {
        const url = new URL(request.url);
        created.push({ name: url.searchParams.get("name") ?? "", text: await request.text() });
        return HttpResponse.json(makeNode("real-1", "Idea.md", "markdown"), {
          status: 201,
          headers: { ETag: '"etag-1"' },
        });
      }),
    );
    setOnline(false);

    const res = await opsQueue.createFile({ parentId: "root", name: "Draft.md" });
    expect(isLocalId(res.node.id)).toBe(true);
    await opsQueue.renameFile(res.node.id, "Idea.md", "Draft.md");
    await syncQueue.saveAndSettle(res.node.id, "typed offline", "", "");
    expect(opsQueue.getSnapshot().ops).toMatchObject([
      { op: { kind: "create_file", name: "Idea.md" }, state: { status: "error", notStored: true } },
    ]);

    setOnline(true);
    await opsQueue.flushAll();
    expect(created).toHaveLength(1);
    expect(created[0]!.text).toContain("typed offline");
    expect(opsQueue.getSnapshot().pendingCount).toBe(0);
    expect(await hasPersistedPendingWork()).toBe(false);
    dispose();
  });
});

describe("when storage fills up part-way", () => {
  it("uploads the newest text over the older one still stored, and drops the stored one", async () => {
    const puts = recordPuts("doc-1");
    const { syncQueue, dispose } = makeHarness();
    setOnline(false);
    await syncQueue.saveAndSettle("doc-1", "stored", '"etag-1"', "old");

    const storage = fillStorage("outbox", "files");
    await syncQueue.saveAndSettle("doc-1", "newest", '"etag-x"', "stored");
    setOnline(true);
    await syncQueue.flushAll();
    expect(puts).toEqual([{ ifMatch: '"etag-1"', text: "newest" }]);

    // After a reload, nothing is left that would upload the older text again.
    storage.free();
    await clearMemory();
    expect(await readPendingWrite("doc-1")).toBeUndefined();
    dispose();
  });

  it("does not pile up downloaded notes in memory while an edit cannot be stored", async () => {
    const { syncQueue, dispose } = makeHarness();
    setOnline(false);
    const storage = fillStorage("outbox", "files", "folders");
    await syncQueue.saveAndSettle("doc-1", "my edit", '"etag-1"', "old");
    const before = storage.attempts();
    for (let i = 0; i < 20; i += 1) {
      await writeCachedFile(`remote-${i}`, "downloaded", '"r"');
      await writeCachedFolder(`folder-${i}`, []);
    }
    // At most the kept edit and the new copy per download, never the earlier downloads again.
    expect(storage.attempts() - before).toBeLessThanOrEqual(80);
    expect(await readCachedFile("remote-0")).toBeUndefined();
    expect((await readPendingWrite("doc-1"))?.text).toBe("my edit");
    storage.free();
    dispose();
  });

  it("stores the kept changes as soon as there is room again", async () => {
    const { syncQueue, opsQueue, queryClient, dispose } = makeHarness();
    queryClient.setQueryData(childrenKey("root"), []);
    setOnline(false);
    const storage = fillStorage("outbox", "ops");
    await syncQueue.saveAndSettle("doc-1", "first", '"etag-1"', "old");
    await opsQueue.createFolder({ parentId: "root", name: "New" });

    storage.free();
    const state = await syncQueue.saveAndSettle("doc-2", "second", '"etag-1"', "old");
    expect(state).toEqual({ status: "pending" });

    await clearMemory();
    expect((await readPendingWrite("doc-1"))?.text).toBe("first");
    expect((await readAllPendingOps()).map((op) => op.kind)).toEqual(["create_folder"]);
    dispose();
  });

  it("forgets kept changes on sign-out and on an account change", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const { syncQueue, dispose } = makeHarness();
    setOnline(false);
    await writeCachedSession("alice@example.com");
    await syncQueue.saveAndSettle("doc-1", "alice's", '"etag-1"', "old");
    await writeCachedSession("bob@example.com");
    expect(await readPendingWrite("doc-1")).toBeUndefined();

    await syncQueue.saveAndSettle("doc-1", "bob's", '"etag-1"', "old");
    await clearLocalCache();
    expect(await hasPersistedPendingWork()).toBe(false);
    dispose();
  });
});

it("keeps the other queued operations when an S3 cursor cannot be stored", async () => {
  const { queryClient, opsQueue, dispose } = makeHarness();
  const folders = [makeNode("s3:a", "A", "folder"), makeNode("s3:b", "B", "folder")];
  queryClient.setQueryData(childrenKey("root"), folders);
  await writeCachedFolder("root", folders);
  setOnline(false);
  await opsQueue.renameFolder("s3:a", "A2", "A");
  const other = await opsQueue.createFolder({ parentId: "root", name: "Other" });
  opsQueue.setBackend("s3");

  const cursors: (string | null)[] = [];
  let queuedDuringRename: string[] = [];
  let laterOpId: string | undefined;
  server.use(
    http.patch("/api/folders/s3%3Aa", async ({ request }) => {
      const cursor = new URL(request.url).searchParams.get("cursor");
      cursors.push(cursor);
      if (cursor === null) {
        fillStorage("ops");
        return HttpResponse.json({ cursor: "c0", processed: 0 }, { status: 202 });
      }
      // The snapshot is rebuilt only when the queue changes, so queue one more operation first.
      laterOpId = (await opsQueue.createFolder({ parentId: "local:x", name: "Later" })).opId;
      queuedDuringRename = opsQueue.getSnapshot().ops.map((item) => item.op.opId);
      return HttpResponse.json(makeNode("s3:a", "A2", "folder"));
    }),
    http.post("/api/folders/root/folders", () =>
      HttpResponse.json(makeNode("s3:other", "Other", "folder"), { status: 201 }),
    ),
  );
  setOnline(true);
  await opsQueue.flushAll();

  expect(cursors).toEqual([null, "c0"]);
  expect(queuedDuringRename).toContain(other.opId);
  expect(queuedDuringRename).toContain(laterOpId);
  expect(queuedDuringRename).toHaveLength(3);
  dispose();
});

/** Drops what is only in memory, as a page reload does. */
async function clearMemory(): Promise<void> {
  const { forgetUnstoredChanges } = await import("./localCache");
  forgetUnstoredChanges();
}

it("keeps the text of a new note when storage is full", async () => {
  fillStorage("files", "outbox", "ops");
  const { opsQueue, dispose } = makeHarness();
  setOnline(false);

  const created = await opsQueue.createFile({
    parentId: "root",
    name: "Today.md",
    initialContent: "from the template",
  });
  expect(await readCachedFile(created.node.id)).toMatchObject({ text: "from the template" });
  dispose();
});

it("does not get stuck on a listing that could not be updated while storage was full", async () => {
  const names = new Map([
    ["dir-p", "Parent"],
    ["dir-x", "Doomed"],
    ["dir-s", "Sub"],
    ["dir-i", "Inner"],
  ]);
  const { queryClient, opsQueue, dispose } = makeHarness();
  for (const [parentId, id] of [
    ["root", "dir-p"],
    ["dir-p", "dir-x"],
    ["dir-x", "dir-s"],
    ["dir-s", "dir-i"],
  ]) {
    const nodes = [makeNode(id, names.get(id)!, "folder")];
    queryClient.setQueryData(childrenKey(parentId), nodes);
    await writeCachedFolder(parentId, nodes);
  }
  let deleteFails = true;
  server.use(
    http.patch("/api/folders/:id", async ({ request, params }) => {
      const id = String(params.id);
      const { name } = (await request.json()) as { name?: string };
      return HttpResponse.json(makeNode(id, name ?? names.get(id)!, "folder"));
    }),
    http.delete("/api/folders/:id", () =>
      deleteFails
        ? HttpResponse.json({ code: "failed", message: "Failed" }, { status: 500 })
        : new HttpResponse(null, { status: 204 }),
    ),
  );

  setOnline(false);
  const storage = fillStorage("folders", "ops");
  await opsQueue.moveNode({ id: "dir-s", kind: "folder", toParentId: "root" });
  await opsQueue.deleteFolder("dir-x", "dir-p");
  setOnline(true);
  await opsQueue.flushAll();
  setOnline(false);
  storage.free();
  await opsQueue.moveNode({ id: "dir-i", kind: "folder", toParentId: "dir-p" });
  await opsQueue.renameFolder("dir-i", "Doomed");

  deleteFails = false;
  setOnline(true);
  await opsQueue.flushAll({ force: true });
  expect(opsQueue.getSnapshot().ops).toEqual([]);
  dispose();
});

describe("while an edit is only in memory", () => {
  it("tells the views which note to read again, and what is stored after it is dropped", async () => {
    await clearLocalCache();
    await writeCachedFile("n1", "stored", '"r1"');
    fillStorage("outbox");
    const changes: (string[] | null)[] = [];
    const stop = onStoredNotesChange((ids) => changes.push(ids));

    await upsertPendingWrite("n1", "only in memory", '"r1"', "stored");
    expect(new Set(changes.flat())).toEqual(new Set(["n1"]));
    expect((await readStoredNotes(["n1"]))?.pending.get("n1")?.text).toBe("only in memory");
    expect(await readSyncedFile("n1")).toBeUndefined();

    await discardPendingWrite("n1");
    expect(changes.length).toBeGreaterThan(1);
    expect(changes.flat()).not.toContain(null);
    expect(await readSyncedFile("n1")).toEqual({ text: "stored", revision: '"r1"' });

    changes.length = 0;
    stop();
    await upsertPendingWrite("n1", "after stop", '"r1"', "stored");
    expect(changes).toEqual([]);
  });

  it("still finds the stored folders and note times", async () => {
    await clearLocalCache();
    await writeCachedFile("n1", "stored", '"r1"');
    await writeCachedFolder("root", [makeNode("n1", "n1.md", "markdown")]);
    await writeCachedFile("n2", "untouched", '"r1"');
    const stamp = (await readCachedFileStamps()).get("n2");
    fillStorage("outbox");
    await upsertPendingWrite("n1", "only in memory", '"r1"', "stored");

    const stamps = await readCachedFileStamps();
    expect([...stamps.keys()].sort()).toEqual(["n1", "n2"]);
    expect(stamps.get("n2")).toBe(stamp);
    expect(await readCachedFolderIds()).toEqual(["root"]);
  });
});

it("keeps the unsent edit of a note whose deletion is discarded while storage is full", async () => {
  await clearLocalCache();
  fillStorage("files", "outbox");
  await restoreDeletedFileInDb({
    kind: "delete_file",
    opId: "op-1",
    targetId: "n1",
    targetName: "n1.md",
    createdAt: 1,
    updatedAt: 1,
    previousFile: {
      text: "my edit",
      revision: '"r1"',
      pending: { text: "my edit", baseRevision: '"r1"', seq: 1, updatedAt: 1 },
    },
  });
  expect((await readPendingWrite("n1"))?.text).toBe("my edit");
});
