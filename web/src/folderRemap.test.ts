import { QueryClient } from "@tanstack/react-query";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { DriveNode, VaultIndex } from "./api";
import { remapFolderSubtreeIds } from "./folderRemap";
import {
  completePendingWrite,
  enqueueOrCoalesceOp,
  moveLatePendingWrites,
  pendingVersions,
  readAllCachedFolders,
  readAllPendingOps,
  readCachedFile,
  readPendingWrite,
  upsertPendingWrite,
  writeCachedFile,
  writeCachedFolder,
  writeCachedSession,
  writeCachedVaultIndex,
} from "./localCache";
import { makeOpId } from "./localIds";
import { OpsQueue } from "./opsQueue";
import { SyncQueue } from "./syncQueue";
import { deferred, fillStorage, startServer } from "./test-app";
import { childrenKey, VAULT_INDEX_KEY } from "./treeCache";

const server = startServer();
const MODIFIED = "2026-11-23T10:00:00.000Z";

beforeEach(() => writeCachedSession("owner@example.com"));

afterEach(() => {
  vi.restoreAllMocks();
});

function makeNode(id: string, name: string, kind: DriveNode["kind"]): DriveNode {
  return { id, name, kind, modifiedTime: MODIFIED };
}

/** An S3 folder `name` in the root, with `notes` notes in each of its `subfolders`. */
function makeVault(name: string, subfolders: number, notes: number) {
  const root = `s3:${name}`;
  const listings = new Map([["root", [makeNode(root, name, "folder")]]]);
  const index: VaultIndex = {
    rootId: "root",
    truncated: false,
    folders: [{ id: root, name, parentId: "root", modifiedTime: MODIFIED }],
    files: [],
  };
  const subs = Array.from({ length: subfolders }, (_, i) =>
    makeNode(`${root}/${i}`, `${i}`, "folder"),
  );
  listings.set(root, subs);
  for (const sub of subs) {
    index.folders.push({ id: sub.id, name: sub.name, parentId: root, modifiedTime: MODIFIED });
    const files = Array.from({ length: notes }, (_, i) =>
      makeNode(`${sub.id}/${i}.md`, `${i}.md`, "markdown"),
    );
    listings.set(sub.id, files);
    for (const file of files) {
      index.files.push({
        id: file.id,
        name: file.name,
        parentId: sub.id,
        modifiedTime: MODIFIED,
      });
    }
  }
  return { listings, index };
}

/** Stores the vault with the folder "old", and has the backend answer the one with "new". */
async function setUp(subfolders: number, notes: number) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const syncQueue = new SyncQueue(queryClient);
  const { listings, index } = makeVault("old", subfolders, notes);
  for (const [folderId, nodes] of listings) {
    queryClient.setQueryData(childrenKey(folderId), nodes);
    await writeCachedFolder(folderId, nodes);
  }
  for (const file of index.files) {
    await writeCachedFile(file.id, `text of ${file.id}`, '"r1"');
  }
  queryClient.setQueryData(VAULT_INDEX_KEY, index);
  await writeCachedVaultIndex(index);
  const renamed = makeVault("new", subfolders, notes);
  server.use(http.get("/api/vault/index", () => HttpResponse.json(renamed.index)));
  return { queryClient, syncQueue, renamed };
}

/** The calls of `method` on each stored table, by table name. */
function countCalls(method: "getAll" | "put") {
  const spy = vi.spyOn(IDBObjectStore.prototype, method);
  return (store: string) =>
    spy.mock.contexts.filter((context) => (context as IDBObjectStore).name === store).length;
}

it.each([
  { subfolders: 1, notes: 1 },
  { subfolders: 10, notes: 4 },
])(
  "points $subfolders subfolders of $notes notes to a renamed folder in one go",
  async ({ subfolders, notes }) => {
    const { queryClient, syncQueue, renamed } = await setUp(subfolders, notes);
    const fullReads = countCalls("getAll");

    await remapFolderSubtreeIds({
      queryClient,
      syncQueue,
      oldFolderId: "s3:old",
      updatedFolder: makeNode("s3:new", "new", "folder"),
    });

    // Once for the folder itself, once for all it holds.
    expect([fullReads("folders"), fullReads("ops")]).toEqual([2, 2]);
    const stored = new Map((await readAllCachedFolders()).map((f) => [f.folderId, f.nodes]));
    expect(stored).toEqual(renamed.listings);
    for (const [folderId, nodes] of renamed.listings) {
      expect(queryClient.getQueryData(childrenKey(folderId))).toEqual(nodes);
    }
    for (const { id } of renamed.index.files) {
      const oldId = id.replace("s3:new", "s3:old");
      expect((await readCachedFile(id))?.text).toBe(`text of ${oldId}`);
      expect(await readCachedFile(oldId)).toBeUndefined();
      expect(queryClient.getQueryData(childrenKey(oldId))).toBeUndefined();
    }
    syncQueue.dispose();
  },
);

it("sends an edit made during a folder rename to the note's new path", async () => {
  const { queryClient, syncQueue } = await setUp(1, 2);
  const opsQueue = new OpsQueue(queryClient, syncQueue);
  opsQueue.setBackend("s3");
  const patchReached = deferred<void>();
  const releasePatch = deferred<void>();
  const saved: Array<{ id: string; text: string }> = [];
  server.use(
    http.patch("/api/folders/s3%3Aold", async () => {
      patchReached.resolve();
      await releasePatch.promise;
      return HttpResponse.json(makeNode("s3:new", "new", "folder"));
    }),
    http.put("/api/files/:id/content", async ({ params, request }) => {
      const id = String(params.id);
      if (id.startsWith("s3:old")) {
        return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
      }
      saved.push({ id, text: await request.text() });
      return new HttpResponse(null, { status: 204, headers: { ETag: '"r2"' } });
    }),
  );

  const renaming = opsQueue.renameFolder("s3:old", "new", "old");
  await patchReached.promise;
  syncQueue.enqueueSave("s3:old/0/1.md", "edited", '"r1"', "text of s3:old/0/1.md");
  await vi.waitFor(() => expect(syncQueue.getFileState("s3:old/0/1.md").status).toBe("error"));
  releasePatch.resolve();
  await renaming;

  await vi.waitFor(() => expect(syncQueue.getFileState("s3:new/0/1.md").status).toBe("synced"));
  expect(saved).toEqual([{ id: "s3:new/0/1.md", text: "edited" }]);
  expect(await readPendingWrite("s3:old/0/1.md")).toBeUndefined();
  expect(await readPendingWrite("s3:new/0/1.md")).toBeUndefined();
  opsQueue.dispose();
  syncQueue.dispose();
});

it.each([
  { storage: "free", earlier: undefined },
  { storage: "free", earlier: "first" },
  { storage: "full", earlier: undefined },
  { storage: "full", earlier: "first" },
])(
  "sends the last edit made while the notes move, with storage $storage and earlier edit $earlier",
  async ({ storage, earlier }) => {
    const { queryClient, syncQueue } = await setUp(1, 20);
    const saved: Array<{ id: string; text: string; ifMatch: string | null }> = [];
    server.use(
      http.put("/api/files/:id/content", async ({ params, request }) => {
        const id = String(params.id);
        if (id.startsWith("s3:old")) {
          return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
        }
        const ifMatch = request.headers.get("If-Match");
        saved.push({ id, text: await request.text(), ifMatch });
        return new HttpResponse(null, { status: 204, headers: { ETag: '"r2"' } });
      }),
    );
    if (earlier !== undefined) {
      await upsertPendingWrite("s3:old/0/0.md", earlier, '"r1"', "base");
      const shown = { text: earlier, revision: '"r1"' };
      queryClient.setQueryData(["files", "s3:old/0/0.md", "content"], shown);
    }
    let moves = 0;

    await remapFolderSubtreeIds({
      queryClient,
      syncQueue,
      oldFolderId: "s3:old",
      updatedFolder: makeNode("s3:new", "new", "folder"),
      runSerialized: (fn) => {
        moves += 1;
        // The first move is the folder itself, the second all it holds.
        if (moves === 2 && storage === "full") {
          fillStorage("outbox");
        }
        const moving = fn();
        if (moves === 2) {
          syncQueue.enqueueSave("s3:old/0/0.md", "typed", '"r1"', "base");
          syncQueue.enqueueSave("s3:old/0/0.md", "typed last", '"r1"', "base");
        }
        return moving;
      },
    });

    await vi.waitFor(() => expect(syncQueue.getFileState("s3:new/0/0.md").status).toBe("synced"));
    expect(saved).toEqual([{ id: "s3:new/0/0.md", text: "typed last", ifMatch: '"r1"' }]);
    expect((await readCachedFile("s3:new/0/0.md"))?.text).toBe("typed last");
    expect(await readPendingWrite("s3:old/0/0.md")).toBeUndefined();
    expect(await readPendingWrite("s3:new/0/0.md")).toBeUndefined();
    syncQueue.dispose();
  },
);

it("sends an edit made while an earlier late one is moved", async () => {
  const { queryClient, syncQueue } = await setUp(1, 1);
  const oldId = "s3:old/0/0.md";
  const saved: string[] = [];
  server.use(
    http.put("/api/files/:id/content", async ({ params, request }) => {
      if (params.id === oldId) {
        return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
      }
      saved.push(await request.text());
      return new HttpResponse(null, { status: 204, headers: { ETag: '"r2"' } });
    }),
  );
  // Saved from outside the transaction that takes the first edit away from the old path.
  const taken = deferred<void>();
  const savedLater = taken.promise.then(() =>
    syncQueue.enqueueSave(oldId, "typed last", '"r1"', "base"),
  );
  const deleteRow = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, "delete")!.value as (
    key: IDBValidKey | IDBKeyRange,
  ) => IDBRequest<undefined>;
  vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(function (
    this: IDBObjectStore,
    key,
  ) {
    if (this.name === "outbox" && key === oldId) {
      taken.resolve();
    }
    return deleteRow.call(this, key);
  });
  let moves = 0;

  await remapFolderSubtreeIds({
    queryClient,
    syncQueue,
    oldFolderId: "s3:old",
    updatedFolder: makeNode("s3:new", "new", "folder"),
    runSerialized: (fn) => {
      moves += 1;
      const moving = fn();
      if (moves === 2) {
        syncQueue.enqueueSave(oldId, "typed", '"r1"', "base");
      }
      return moving;
    },
  });

  await vi.waitFor(() => expect(syncQueue.getFileState("s3:new/0/0.md").status).toBe("synced"));
  await savedLater;
  expect(saved).toEqual(["typed last"]);
  expect(await readPendingWrite(oldId)).toBeUndefined();
  syncQueue.dispose();
});

it("keeps an edit made while the answer to an earlier upload comes in during the move", async () => {
  const { queryClient, syncQueue } = await setUp(1, 1);
  const oldId = "s3:old/0/0.md";
  const uploading = deferred<void>();
  const answer = deferred<void>();
  let remote = { text: "base", revision: '"r1"' };
  server.use(
    http.put("/api/files/:id/content", async ({ params, request }) => {
      const text = await request.text();
      if (params.id === oldId && text !== "first") {
        return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
      }
      if (request.headers.get("If-Match") !== remote.revision) {
        return HttpResponse.json({ code: "conflict", message: "Changed" }, { status: 412 });
      }
      const revision = text === "first" ? '"r2"' : '"r3"';
      remote = { text, revision };
      if (text === "first") {
        uploading.resolve();
        await answer.promise;
      }
      return new HttpResponse(null, { status: 204, headers: { ETag: revision } });
    }),
    http.get("/api/files/:id/content", () =>
      HttpResponse.text(remote.text, { headers: { ETag: remote.revision } }),
    ),
  );
  syncQueue.enqueueSave(oldId, "first", '"r1"', "base");
  await uploading.promise;
  let moves = 0;

  await remapFolderSubtreeIds({
    queryClient,
    syncQueue,
    oldFolderId: "s3:old",
    updatedFolder: makeNode("s3:new", "new", "folder"),
    runSerialized: async (fn) => {
      moves += 1;
      const moving = fn();
      if (moves === 2) {
        syncQueue.enqueueSave(oldId, "typed last", '"r1"', "base");
        answer.resolve();
        await vi.waitFor(() =>
          expect(queryClient.getQueryData(["files", oldId, "content"])).toMatchObject({
            revision: '"r2"',
          }),
        );
      }
      return moving;
    },
  });

  await vi.waitFor(() => expect(syncQueue.getFileState("s3:new/0/0.md").status).toBe("synced"));
  expect(remote).toEqual({ text: "typed last", revision: '"r3"' });
  expect((await readCachedFile("s3:new/0/0.md"))?.text).toBe("typed last");
  expect(await readPendingWrite(oldId)).toBeUndefined();
  syncQueue.dispose();
});

it("keeps a late edit queued when another tab finishes sending the one it replaced", async () => {
  const oldId = "s3:old/0/0.md";
  const newId = "s3:new/0/0.md";
  const sending = await upsertPendingWrite(newId, "first", '"r1"', "base");
  await upsertPendingWrite(oldId, "typed last", '"r1"', "base", { knownText: "first" });

  await moveLatePendingWrites(new Map([[oldId, makeNode(newId, "0.md", "markdown")]]));
  expect((await readPendingWrite(newId))?.seq).toBe(sending.seq + 1);

  await completePendingWrite(sending, '"r2"');
  expect(await readPendingWrite(newId)).toMatchObject({
    text: "typed last",
    baseRevision: '"r2"',
    baseText: "first",
  });
});

it("keeps the edits of other tabs when a late one is moved", async () => {
  const oldId = "s3:old/0/0.md";
  const newId = "s3:new/0/0.md";
  const nodes = new Map([[oldId, makeNode(newId, "0.md", "markdown")]]);
  const unsentTexts = async () =>
    pendingVersions((await readPendingWrite(newId))!).map((version) => version.text);
  await upsertPendingWrite(newId, "first tab", '"r1"', "base", { knownText: "base" });

  await upsertPendingWrite(oldId, "second tab", '"r1"', "base", { knownText: "base" });
  await moveLatePendingWrites(nodes);
  expect(await unsentTexts()).toEqual(["first tab", "second tab"]);

  await upsertPendingWrite(oldId, "second tab, more", '"r1"', "base", { knownText: "second tab" });
  await moveLatePendingWrites(nodes);
  expect(await unsentTexts()).toEqual(["first tab", "second tab, more"]);
});

it("moves the late edits of two tabs onto the revision of the file created from their base", async () => {
  const oldId = "local:note";
  const newId = "s3:note.md";
  await upsertPendingWrite(oldId, "first tab", "", "created", { knownText: "created" });
  await upsertPendingWrite(oldId, "second tab", "", "created", { knownText: "created" });

  const nodes = new Map([[oldId, makeNode(newId, "note.md", "markdown")]]);
  await moveLatePendingWrites(nodes, { sent: undefined, sentText: "created", revision: '"r1"' });

  const versions = pendingVersions((await readPendingWrite(newId))!);
  expect(versions.map(({ text, baseRevision }) => [text, baseRevision])).toEqual([
    ["first tab", '"r1"'],
    ["second tab", '"r1"'],
  ]);
});

it("shows a queued rename in a subfolder already listed under its new path", async () => {
  const { queryClient, syncQueue, renamed } = await setUp(1, 1);
  const listed = renamed.listings.get("s3:new/0")!;
  queryClient.setQueryData(childrenKey("s3:new/0"), listed);
  await writeCachedFolder("s3:new/0", listed);
  await enqueueOrCoalesceOp({
    opId: makeOpId(),
    kind: "rename_file",
    targetId: "s3:old/0/0.md",
    targetName: "queued.md",
    name: "queued.md",
    previousName: "0.md",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  await remapFolderSubtreeIds({
    queryClient,
    syncQueue,
    oldFolderId: "s3:old",
    updatedFolder: makeNode("s3:new", "new", "folder"),
  });

  const expected = [makeNode("s3:new/0/0.md", "queued.md", "markdown")];
  expect(queryClient.getQueryData(childrenKey("s3:new/0"))).toEqual(expected);
  const stored = (await readAllCachedFolders()).find((f) => f.folderId === "s3:new/0");
  expect(stored?.nodes).toEqual(expected);
  syncQueue.dispose();
});

it("reads the queued operations twice, and the vault index once, for each one it replays", async () => {
  const { queryClient, syncQueue, renamed } = await setUp(1, 20);
  const opsQueue = new OpsQueue(queryClient, syncQueue);
  const now = Date.now();
  for (const { id, name } of renamed.index.files) {
    await enqueueOrCoalesceOp({
      opId: makeOpId(),
      kind: "rename_file",
      targetId: id,
      targetName: `renamed ${name}`,
      name: `renamed ${name}`,
      previousName: name,
      createdAt: now,
      updatedAt: now,
    });
  }
  queryClient.setQueryData(VAULT_INDEX_KEY, renamed.index);
  await writeCachedVaultIndex(renamed.index);
  await opsQueue.hydrate(false);
  server.use(
    http.patch("/api/files/:id", async ({ params, request }) => {
      const { name } = (await request.json()) as { name: string };
      return HttpResponse.json(makeNode(String(params.id), name, "markdown"));
    }),
  );
  const fullReads = countCalls("getAll");
  const puts = countCalls("put");

  await opsQueue.flushAll({ force: true });

  // The last read finds nothing left to send.
  expect([fullReads("ops"), puts("meta")]).toEqual([2 * 20 + 1, 20]);
  expect(await readAllPendingOps()).toEqual([]);
  opsQueue.dispose();
  syncQueue.dispose();
});
