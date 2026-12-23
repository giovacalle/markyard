import { QueryClient } from "@tanstack/react-query";
import { Dexie } from "dexie";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vite-plus/test";
import { ApiError, type DriveNode, type VaultIndex } from "./api";
import { readLocalCloudState } from "./cloudState";
import { getRecentFileIds, recordRecentFile } from "./commandSearch";
import { DriveChanges } from "./driveChanges";
import {
  CACHE_STALE_TIMESTAMP,
  clearLocalCache,
  clearVaultCache,
  deletePendingOp,
  enqueueOrCoalesceOp,
  hasPersistedPendingWork,
  hydrateQueryClient,
  putPendingOp,
  readAllCachedFolders,
  readAllPendingOps,
  readAllPendingWrites,
  readCachedFile,
  readCachedVaultIndex,
  readClaimReleases,
  readPendingWrite,
  upsertPendingWrite,
  writeCachedFile,
  writeCachedFolder,
  writeCachedSession,
  writeCachedVaultIndex,
  type PendingOp,
} from "./localCache";
import { isLocalId, makeLocalId, makeOpId } from "./localIds";
import { isNoteLocked, setNoteLocked } from "./lockedNotes";
import {
  getOpenFileId,
  readLastOpenFile,
  rememberLastOpenFile,
  subscribeOpenDocument,
} from "./openDocument";
import {
  countTotalPendingSync,
  FolderMutationBlockedError,
  OpsQueue,
  type IdRemapEvent,
} from "./opsQueue";
import { SyncQueue } from "./syncQueue";
import { childrenKey, findNode, VAULT_INDEX_KEY } from "./treeCache";
import {
  readExpandedFolders,
  subscribeExpandedFolders,
  writeExpandedFolders,
} from "./treeExpanded";
import { readTemplates } from "./vaultDocuments";
import { VaultSync } from "./vaultSync";
import { contentResponse, deferred, startServer } from "./test-app";
import { setOnline } from "./test-online";
import { nextTurn, settled } from "./test-settled";

const server = startServer();

const MODIFIED = "2026-11-23T10:00:00.000Z";

function makeNode(id: string, name: string, kind: "folder" | "markdown" | "other"): DriveNode {
  return { id, name, kind, modifiedTime: MODIFIED };
}

function makeHarness(callbacks?: {
  onNetworkError?: () => void;
  onNetworkSuccess?: () => void;
  onIdRemapped?: (event: IdRemapEvent) => void;
}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const syncQueue = new SyncQueue(queryClient);
  const opsQueue = new OpsQueue(queryClient, syncQueue, callbacks);
  syncQueue.setOnLocalFileFlush(() => {
    void opsQueue.flushAll();
  });
  return { queryClient, syncQueue, opsQueue };
}

describe("Dexie v3 ops store & hasPersistedPendingWork", () => {
  it("tracks persisted ops and outbox and clears db.ops on vault/local/account reset", async () => {
    expect(await hasPersistedPendingWork()).toBe(false);

    await writeCachedSession("alice@example.com");
    const now = Date.now();
    await enqueueOrCoalesceOp({
      opId: makeOpId(),
      kind: "create_file",
      targetId: makeLocalId(),
      targetName: "Note.md",
      parentId: "root",
      name: "Note.md",
      initialContent: "# Hello",
      createdAt: now,
      updatedAt: now,
    });
    expect(await hasPersistedPendingWork()).toBe(true);
    expect((await readAllPendingOps()).length).toBe(1);

    // Same account preserves ops.
    await writeCachedSession("alice@example.com", "Alice");
    expect((await readAllPendingOps()).length).toBe(1);

    // Account switch wipes ops.
    await writeCachedSession("bob@example.com");
    expect(await readAllPendingOps()).toEqual([]);
    expect(await hasPersistedPendingWork()).toBe(false);

    // clearVaultCache clears ops.
    await enqueueOrCoalesceOp({
      opId: makeOpId(),
      kind: "rename_file",
      targetId: "f-1",
      targetName: "New.md",
      name: "New.md",
      previousName: "Old.md",
      createdAt: now,
      updatedAt: now,
    });
    expect(await hasPersistedPendingWork()).toBe(true);
    await clearVaultCache();
    expect(await readAllPendingOps()).toEqual([]);
    expect(await hasPersistedPendingWork()).toBe(false);

    // clearLocalCache clears ops and outbox.
    await upsertPendingWrite("f-2", "draft", '"etag-1"', "orig");
    expect(await hasPersistedPendingWork()).toBe(true);
    await clearLocalCache();
    expect(await hasPersistedPendingWork()).toBe(false);
  });
});

describe("OpsQueue coalescing & simplification rules", () => {
  it("folds rename and move into un-flushed create_file and re-orders when moved into a later local folder", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    queryClient.setQueryData(childrenKey("root"), []);
    await writeCachedFolder("root", []);

    const fileRes = await opsQueue.createFile({
      parentId: "root",
      initialContent: "hello",
    });
    expect(fileRes.status).toBe("queued");
    expect(isLocalId(fileRes.node.id)).toBe(true);

    // Rename folds into create_file and disables autoSuffixOnConflict.
    await opsQueue.renameFile(fileRes.node.id, "Renamed.md", fileRes.node.name);
    let ops = await readAllPendingOps();
    expect(ops).toHaveLength(1);
    expect(ops[0].kind).toBe("create_file");
    if (ops[0].kind === "create_file") {
      expect(ops[0].name).toBe("Renamed.md");
      expect(ops[0].autoSuffixOnConflict).toBe(false);
    }

    // Create a folder AFTER the file, then move the file into that folder:
    // create_file must be re-inserted at tail so create_folder runs first.
    const folderRes = await opsQueue.createFolder({ parentId: "root", name: "Projects" });
    await opsQueue.moveFile(fileRes.node.id, folderRes.node.id, "root");

    ops = await readAllPendingOps();
    expect(ops).toHaveLength(2);
    expect(ops[0].kind).toBe("create_folder");
    expect(ops[0].targetId).toBe(folderRes.node.id);
    expect(ops[1].kind).toBe("create_file");
    expect(ops[1].targetId).toBe(fileRes.node.id);
    if (ops[1].kind === "create_file") {
      expect(ops[1].parentId).toBe(folderRes.node.id);
    }

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("appends move_folder instead of reordering when moving a local folder that already has child ops into a later folder", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    queryClient.setQueryData(childrenKey("root"), []);
    await writeCachedFolder("root", []);

    const folderA = await opsQueue.createFolder({ parentId: "root", name: "A" });
    const childFile = await opsQueue.createFile({ parentId: folderA.node.id, name: "child.md" });
    const folderB = await opsQueue.createFolder({ parentId: "root", name: "B" });

    // Moving folderA (which has childFile under it) into folderB (created later) appends move_folder.
    await opsQueue.moveFolder(folderA.node.id, folderB.node.id, "root");
    const ops = await readAllPendingOps();
    expect(ops.map((o) => o.kind)).toEqual([
      "create_folder",
      "create_file",
      "create_folder",
      "move_folder",
    ]);
    expect(ops[0].targetId).toBe(folderA.node.id);
    expect(ops[1].targetId).toBe(childFile.node.id);
    expect(ops[2].targetId).toBe(folderB.node.id);
    expect(ops[3].targetId).toBe(folderA.node.id);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("cancels un-flushed create_file on delete with 0 network calls and wipes outbox/files", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    queryClient.setQueryData(childrenKey("root"), []);
    await writeCachedFolder("root", []);

    const created = await opsQueue.createFile({
      parentId: "root",
      name: "Temp.md",
      initialContent: "v1",
    });
    syncQueue.enqueueSave(created.node.id, "v2", "", "v1");
    await vi.waitFor(async () => {
      expect((await readPendingWrite(created.node.id))?.text).toBe("v2");
    });

    const del = await opsQueue.deleteFile(created.node.id, "root");
    expect(del.status).toBe("cancelled");
    expect(await readAllPendingOps()).toEqual([]);
    expect(await readPendingWrite(created.node.id)).toBeUndefined();
    expect(await readCachedFile(created.node.id)).toBeUndefined();
    expect(queryClient.getQueryData<DriveNode[]>(childrenKey("root"))).toEqual([]);
    expect(syncQueue.getSnapshot().pendingCount).toBe(0);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("deletes un-flushed local folder with 0 calls for local descendants, while emitting delete_file for a real file moved into it", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    const realFile = makeNode("real-1", "KeepOrTrash.md", "markdown");
    queryClient.setQueryData(childrenKey("root"), [realFile]);
    await writeCachedFolder("root", [realFile]);
    await writeCachedFile("real-1", "real body", '"etag-1"');

    // Create local folder + local subfolder + local note.
    const localDir = await opsQueue.createFolder({ parentId: "root", name: "Scratch" });
    const localSub = await opsQueue.createFolder({ parentId: localDir.node.id, name: "Sub" });
    const localNote = await opsQueue.createFile({
      parentId: localSub.node.id,
      name: "Local.md",
      initialContent: "temp",
    });

    // Move real-1 into localDir and rename it offline.
    await opsQueue.moveFile("real-1", localDir.node.id, "root");
    await opsQueue.renameFile("real-1", "RenamedBeforeTrash.md", "KeepOrTrash.md");

    // Delete localDir: all local ops cancel, real-1's move+rename become delete_file(real-1)!
    const res = await opsQueue.deleteFolder(localDir.node.id, "root");
    expect(res.status).toBe("queued");

    const ops = await readAllPendingOps();
    expect(ops).toHaveLength(1);
    expect(ops[0].kind).toBe("delete_file");
    expect(ops[0].targetId).toBe("real-1");
    if (ops[0].kind === "delete_file") {
      expect(ops[0].previousParentId).toBe("root");
      expect(ops[0].previousNode?.name).toBe("KeepOrTrash.md");
    }
    expect(await readCachedFile(localNote.node.id)).toBeUndefined();
    expect(await readCachedFile("real-1")).toBeUndefined();

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("lets an unconditional folder delete override a queued trash-only-if-empty one", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    const dir = makeNode("dir-1", "Old", "folder");
    queryClient.setQueryData(childrenKey("root"), [dir]);
    await writeCachedFolder("root", [dir]);

    await opsQueue.deleteFolder("dir-1", "root", dir, { onlyIfEmpty: true });
    await opsQueue.deleteFolder("dir-1", "root", dir);

    const ops = await readAllPendingOps();
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ kind: "delete_folder", targetId: "dir-1" });
    expect(ops[0]).not.toHaveProperty("onlyIfEmpty");

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("coalesces multiple renames and moves on a real id and cancels no-op round trips", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    const doc = makeNode("doc-1", "Alpha.md", "markdown");
    const dirA = makeNode("dir-a", "A", "folder");
    const dirB = makeNode("dir-b", "B", "folder");
    queryClient.setQueryData(childrenKey("root"), [doc, dirA, dirB]);
    queryClient.setQueryData(childrenKey("dir-a"), []);
    queryClient.setQueryData(childrenKey("dir-b"), []);
    await writeCachedFolder("root", [doc, dirA, dirB]);
    await writeCachedFolder("dir-a", []);
    await writeCachedFolder("dir-b", []);

    // Rename Alpha -> Beta -> Gamma keeps previousName "Alpha.md".
    await opsQueue.renameFile("doc-1", "Beta.md", "Alpha.md");
    await opsQueue.renameFile("doc-1", "Gamma.md", "Beta.md");
    let ops = await readAllPendingOps();
    expect(ops).toHaveLength(1);
    if (ops[0].kind === "rename_file") {
      expect(ops[0].previousName).toBe("Alpha.md");
      expect(ops[0].name).toBe("Gamma.md");
    }

    // Renaming back to Alpha.md cancels the rename op (0 calls).
    await opsQueue.renameFile("doc-1", "Alpha.md", "Gamma.md");
    expect(await readAllPendingOps()).toEqual([]);

    // Move root -> dir-a -> dir-b keeps previousParentId "root".
    await opsQueue.moveFile("doc-1", "dir-a", "root");
    await opsQueue.moveFile("doc-1", "dir-b", "dir-a");
    ops = await readAllPendingOps();
    expect(ops).toHaveLength(1);
    if (ops[0].kind === "move_file") {
      expect(ops[0].previousParentId).toBe("root");
      expect(ops[0].parentId).toBe("dir-b");
    }

    // Moving back to root cancels the move op (0 calls).
    await opsQueue.moveFile("doc-1", "root", "dir-b");
    expect(await readAllPendingOps()).toEqual([]);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("preserves a preceding move_file when a real file is moved OUT of a real folder before deleting that folder", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    const folder = makeNode("dir-1", "Archive", "folder");
    const saved = makeNode("f-save", "SaveMe.md", "markdown");
    const doomed = makeNode("f-doom", "Doomed.md", "markdown");
    queryClient.setQueryData(childrenKey("root"), [folder]);
    queryClient.setQueryData(childrenKey("dir-1"), [saved, doomed]);
    await writeCachedFolder("root", [folder]);
    await writeCachedFolder("dir-1", [saved, doomed]);
    await writeCachedFile("f-save", "keep", '"e1"');
    await writeCachedFile("f-doom", "bye", '"e2"');
    await upsertPendingWrite("f-doom", "bye edited", '"e2"', "bye");

    // Move f-save OUT of dir-1 into root, then delete dir-1.
    await opsQueue.moveFile("f-save", "root", "dir-1");
    await opsQueue.deleteFolder("dir-1", "root");

    const ops = await readAllPendingOps();
    expect(ops.map((o) => [o.kind, o.targetId])).toEqual([
      ["move_file", "f-save"],
      ["delete_folder", "dir-1"],
    ]);
    // f-doom's outbox was discarded, f-save stayed intact.
    expect(await readPendingWrite("f-doom")).toBeUndefined();
    expect((await readCachedFile("f-save"))?.text).toBe("keep");

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("never mutates an in-flight create_file op; follow-up rename runs on the remapped real id", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    queryClient.setQueryData(childrenKey("root"), []);
    await writeCachedFolder("root", []);

    const created = await opsQueue.createFile({
      parentId: "root",
      name: "Initial.md",
      initialContent: "hello",
    });

    const postGate = deferred<void>();
    const requests: string[] = [];
    server.use(
      http.post("/api/folders/root/files", async ({ request }) => {
        const body = (await request.json()) as { name: string; content: string };
        requests.push(`POST:${body.name}`);
        await postGate.promise;
        return HttpResponse.json(makeNode("real-99", body.name, "markdown"), {
          status: 201,
          headers: { ETag: '"etag-1"' },
        });
      }),
      http.patch("/api/files/real-99", async ({ request }) => {
        const body = (await request.json()) as { name: string };
        requests.push(`PATCH:${body.name}`);
        return HttpResponse.json(makeNode("real-99", body.name, "markdown"), {
          status: 200,
          headers: { ETag: '"etag-2"' },
        });
      }),
    );

    setOnline(true);
    const flushPromise = opsQueue.flushAll();
    await vi.waitFor(() => {
      expect(requests).toEqual(["POST:Initial.md"]);
    });

    // User renames the file WHILE create_file POST is in flight!
    await opsQueue.renameFile(created.node.id, "AfterInFlight.md", "Initial.md");

    // In-flight create_file was NOT mutated; a rename_file op was appended after it.
    const midOps = await readAllPendingOps();
    expect(midOps.map((o) => o.kind)).toEqual(["create_file", "rename_file"]);

    postGate.resolve();
    await flushPromise;

    await vi.waitFor(async () => {
      expect(await readAllPendingOps()).toEqual([]);
    });
    expect(requests).toEqual(["POST:Initial.md", "PATCH:AfterInFlight.md"]);
    expect(findNode(queryClient, "real-99")?.name).toBe("AfterInFlight.md");

    opsQueue.dispose();
    syncQueue.dispose();
  });
});

describe("folder deletes wait for moves out of the folder", () => {
  /** Drive holds `f-1` in `dir-x`; records the deletes sent, and answers moves from `moveStatus`. */
  function serveMoveOut(moveStatus: () => number) {
    const deleted: string[] = [];
    server.use(
      http.patch("/api/files/:id", ({ params }) => {
        const status = moveStatus();
        return status === 200
          ? HttpResponse.json(makeNode(String(params.id), "Keep.md", "markdown"), {
              headers: { ETag: '"e2"' },
            })
          : HttpResponse.json({ code: "failed", message: "Move failed" }, { status });
      }),
      http.delete("/api/folders/:id", ({ params }) => {
        deleted.push(String(params.id));
        return new HttpResponse(null, { status: 204 });
      }),
    );
    return deleted;
  }

  async function seedTree(queryClient: QueryClient) {
    const listings: [string, DriveNode[]][] = [
      ["root", [makeNode("dir-p", "Parent", "folder"), makeNode("dir-y", "Kept", "folder")]],
      ["dir-p", [makeNode("dir-x", "Doomed", "folder")]],
      ["dir-x", [makeNode("f-1", "Keep.md", "markdown")]],
      ["dir-y", []],
    ];
    for (const [id, nodes] of listings) {
      queryClient.setQueryData(childrenKey(id), nodes);
      await writeCachedFolder(id, nodes);
    }
  }

  it.each([500, 429, 409])(
    "keeps a queued folder delete back while the move out of it fails with %i",
    async (status) => {
      setOnline(false);
      const { queryClient, syncQueue, opsQueue } = makeHarness();
      await seedTree(queryClient);
      let moveStatus = status;
      const deleted = serveMoveOut(() => moveStatus);

      await opsQueue.moveFile("f-1", "dir-y", "dir-x");
      await opsQueue.deleteFolder("dir-x", "dir-p");

      setOnline(true);
      await opsQueue.flushAll();
      expect(deleted).toEqual([]);
      expect((await readAllPendingOps()).map((o) => o.kind)).toEqual([
        "move_file",
        "delete_folder",
      ]);

      // Once the move lands, the same pass sends the delete.
      moveStatus = 200;
      await opsQueue.flushAll({ force: true });
      expect(deleted).toEqual(["dir-x"]);
      expect(await readAllPendingOps()).toEqual([]);

      opsQueue.dispose();
      syncQueue.dispose();
    },
  );

  it("keeps back the delete of an ancestor of the folder being moved out of", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const deleted = serveMoveOut(() => 500);

    await opsQueue.moveFile("f-1", "dir-y", "dir-x");
    // Deleting dir-x first detaches it from dir-p locally, but Drive still holds it (and f-1) there.
    await opsQueue.deleteFolder("dir-x", "dir-p");
    await opsQueue.deleteFolder("dir-p", "root");

    setOnline(true);
    await opsQueue.flushAll();
    expect(deleted).toEqual([]);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("queues an online folder delete behind a pending move to an unrelated folder", async () => {
    setOnline(true);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const deleted = serveMoveOut(() => 500);

    expect((await opsQueue.moveFile("f-1", "dir-y", "dir-x")).status).toBe("queued");
    expect((await opsQueue.deleteFolder("dir-x", "dir-p")).status).toBe("queued");
    await opsQueue.flushAll();
    expect(deleted).toEqual([]);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("queues an online delete of an ancestor behind a pending move", async () => {
    setOnline(true);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const deleted = serveMoveOut(() => 500);

    await opsQueue.moveFile("f-1", "dir-y", "dir-x");
    expect((await opsQueue.deleteFolder("dir-p", "root")).status).toBe("queued");
    await opsQueue.flushAll();
    expect(deleted).toEqual([]);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("still waits when the move is retargeted to a folder created after the delete", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const calls: string[] = [];
    server.use(
      http.post("/api/folders/root/folders", () => {
        calls.push("create");
        return HttpResponse.json(makeNode("dir-new", "New", "folder"), { status: 201 });
      }),
      http.patch("/api/files/f-1", () => {
        calls.push("move");
        return HttpResponse.json(makeNode("f-1", "Keep.md", "markdown"), {
          headers: { ETag: '"e2"' },
        });
      }),
      http.delete("/api/folders/dir-x", () => {
        calls.push("delete");
        return new HttpResponse(null, { status: 204 });
      }),
    );

    await opsQueue.moveFile("f-1", "dir-y", "dir-x");
    await opsQueue.deleteFolder("dir-x", "dir-p");
    const created = await opsQueue.createFolder({ parentId: "root", name: "New" });
    await opsQueue.moveFile("f-1", created.node.id, "dir-y");

    setOnline(true);
    await opsQueue.flushAll();
    // The first move goes out on its own: the new folder may reuse the deleted one's name.
    expect(calls).toEqual(["move", "delete", "create", "move"]);
    expect(await readAllPendingOps()).toEqual([]);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("brings the folder back when the move out of it is discarded", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const deleted = serveMoveOut(() => 409);

    const move = await opsQueue.moveFile("f-1", "dir-y", "dir-x");
    await opsQueue.deleteFolder("dir-x", "dir-p");
    setOnline(true);
    await opsQueue.flushAll();

    await opsQueue.discardOp(move.opId!);
    await opsQueue.flushAll();
    expect(deleted).toEqual([]);
    expect(await readAllPendingOps()).toEqual([]);
    const names = (id: string) =>
      queryClient.getQueryData<DriveNode[]>(childrenKey(id))?.map((n) => n.name);
    expect(names("dir-p")).toEqual(["Doomed"]);
    expect(names("dir-x")).toEqual(["Keep.md"]);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("brings the folder back when the new folder the note was moved to is discarded", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const deleted = serveMoveOut(() => 200);

    const created = await opsQueue.createFolder({ parentId: "root", name: "New" });
    await opsQueue.moveFile("f-1", created.node.id, "dir-x");
    await opsQueue.deleteFolder("dir-x", "dir-p");
    await opsQueue.discardOp(created.opId!);

    setOnline(true);
    await opsQueue.flushAll();
    expect(deleted).toEqual([]);
    expect(await readAllPendingOps()).toEqual([]);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("holds back a delete queued by a version that did not record what it waits for", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const deleted = serveMoveOut(() => 500);
    await opsQueue.moveFile("f-1", "dir-y", "dir-x");
    await opsQueue.deleteFolder("dir-x", "dir-p");
    const recorded = (await readAllPendingOps()).find((o) => o.kind === "delete_folder");
    expect(recorded).toHaveProperty("waitsForOpIds");
    await deletePendingOp(recorded!.opId);
    const {
      seq: _seq,
      waitsForOpIds: _waits,
      ...older
    } = recorded as PendingOp & { waitsForOpIds?: string[] };
    await putPendingOp(older as PendingOp);
    expect((await readAllPendingOps()).map((o) => o.kind)).toEqual(["move_file", "delete_folder"]);

    setOnline(true);
    await opsQueue.flushAll();
    expect(deleted).toEqual([]);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it.each(["note", "folder it was moved to"])(
    "keeps the moved note when the delete queued after its move is discarded (%s)",
    async (what) => {
      setOnline(false);
      const { queryClient, syncQueue, opsQueue } = makeHarness();
      await seedTree(queryClient);
      const sent: string[] = [];
      server.use(
        http.patch("/api/files/:id", async ({ request, params }) => {
          const { parentId } = (await request.json()) as { parentId: string };
          sent.push(`move ${String(params.id)} to ${parentId}`);
          return HttpResponse.json(makeNode("f-1", "Keep.md", "markdown"), {
            headers: { ETag: '"e2"' },
          });
        }),
        http.delete("/api/:type/:id", ({ params }) => {
          sent.push(`delete ${String(params.id)}`);
          return new HttpResponse(null, { status: 204 });
        }),
      );

      await opsQueue.moveFile("f-1", "dir-y", "dir-x");
      await opsQueue.deleteFolder("dir-x", "dir-p");
      await (what === "note"
        ? opsQueue.deleteFile("f-1", "dir-y")
        : opsQueue.deleteFolder("dir-y", "root"));
      const lastDelete = (await readAllPendingOps()).find(
        (o) => o.targetId !== "dir-x" && o.kind.startsWith("delete_"),
      );
      await opsQueue.discardOp(lastDelete!.opId);

      setOnline(true);
      await opsQueue.flushAll();
      expect(sent).toEqual(["move f-1 to dir-y", "delete dir-x"]);
      expect(await readAllPendingOps()).toEqual([]);

      opsQueue.dispose();
      syncQueue.dispose();
    },
  );

  it("queues a delete behind a move that another tab queued", async () => {
    setOnline(true);
    const tabA = makeHarness();
    const tabB = makeHarness();
    await seedTree(tabA.queryClient);
    await seedTree(tabB.queryClient);
    await tabB.opsQueue.hydrate();
    const deleted = serveMoveOut(() => 500);

    await tabA.opsQueue.moveFile("f-1", "dir-y", "dir-x");
    expect((await tabB.opsQueue.deleteFolder("dir-x", "dir-p")).status).toBe("queued");
    await tabB.opsQueue.flushAll();
    expect(deleted).toEqual([]);

    for (const tab of [tabA, tabB]) {
      tab.opsQueue.dispose();
      tab.syncQueue.dispose();
    }
  });

  /** Drive with `dir-x` ("Doomed") in `dir-p`: a name stays taken until its folder is deleted. */
  function serveDrive(options: { move?: () => number; remove?: () => number }) {
    const calls: string[] = [];
    let taken = true;
    server.use(
      http.get("/api/folders/dir-p/children", () =>
        HttpResponse.json({ nodes: taken ? [makeNode("dir-x", "Doomed", "folder")] : [] }),
      ),
      http.post("/api/folders/dir-p/folders", () => {
        if (taken) {
          return HttpResponse.json({ code: "exists", message: "Taken" }, { status: 409 });
        }
        calls.push("create folder");
        return HttpResponse.json(makeNode("dir-new", "Doomed", "folder"), { status: 201 });
      }),
      http.post("/api/folders/:id/files", ({ params }) => {
        calls.push(`create note in ${String(params.id)}`);
        return HttpResponse.json(makeNode("f-new", "Today.md", "markdown"), {
          status: 201,
          headers: { ETag: '"n1"' },
        });
      }),
      http.patch("/api/files/f-1", async ({ request }) => {
        const status = options.move?.() ?? 200;
        if (status !== 200) {
          return HttpResponse.json({ code: "failed", message: "Move failed" }, { status });
        }
        calls.push(`move ${await request.text()}`);
        return HttpResponse.json(makeNode("f-1", "Keep.md", "markdown"), {
          headers: { ETag: '"e2"' },
        });
      }),
      http.delete("/api/folders/dir-x", () => {
        const status = options.remove?.() ?? 204;
        if (status !== 204) {
          return HttpResponse.json({ code: "failed", message: "Delete failed" }, { status });
        }
        taken = false;
        calls.push("delete");
        return new HttpResponse(null, { status: 204 });
      }),
    );
    return calls;
  }

  it.each(["move out of it", "delete itself"])(
    "makes a new folder of the same name wait for the old one while the %s fails",
    async (failing) => {
      setOnline(false);
      const { queryClient, syncQueue, opsQueue } = makeHarness();
      await seedTree(queryClient);
      let status = 500;
      const calls = serveDrive(
        failing === "delete itself"
          ? { remove: () => (status === 500 ? 500 : 204) }
          : { move: () => status },
      );

      if (failing !== "delete itself") {
        await opsQueue.moveFile("f-1", "dir-y", "dir-x");
      }
      await opsQueue.deleteFolder("dir-x", "dir-p");
      const again = await opsQueue.createFolder({
        parentId: "dir-p",
        name: "doomed",
        adoptExistingOnConflict: true,
      });
      await opsQueue.createFile({ parentId: again.node.id, name: "Today.md" });

      setOnline(true);
      await opsQueue.flushAll();
      expect(calls).toEqual([]);

      status = 200;
      await opsQueue.flushAll({ force: true });
      expect(calls.slice(-3)).toEqual(["delete", "create folder", "create note in dir-new"]);
      expect(await readAllPendingOps()).toEqual([]);

      opsQueue.dispose();
      syncQueue.dispose();
    },
  );

  it("queues a folder created online under the name of one still being deleted", async () => {
    setOnline(true);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const calls = serveDrive({ move: () => 500 });

    await opsQueue.moveFile("f-1", "dir-y", "dir-x");
    await opsQueue.deleteFolder("dir-x", "dir-p");
    await opsQueue.flushAll();
    const again = await opsQueue.createFolder({ parentId: "dir-p", name: "Doomed" });
    expect(again.status).toBe("queued");
    await opsQueue.flushAll();
    expect(calls).toEqual([]);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("sends a note moved out, then into a new folder of the same name", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const calls = serveDrive({});

    await opsQueue.moveFile("f-1", "dir-y", "dir-x");
    await opsQueue.deleteFolder("dir-x", "dir-p");
    const again = await opsQueue.createFolder({ parentId: "dir-p", name: "Doomed" });
    await opsQueue.moveFile("f-1", again.node.id, "dir-y");

    setOnline(true);
    await opsQueue.flushAll();
    expect(calls).toEqual([
      expect.stringMatching(/^move .*dir-y/),
      "delete",
      "create folder",
      expect.stringMatching(/^move .*dir-new/),
    ]);
    expect(await readAllPendingOps()).toEqual([]);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("keeps the note where its later move puts it when the first move is discarded", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const first = await opsQueue.moveFile("f-1", "dir-y", "dir-x");
    await opsQueue.deleteFolder("dir-x", "dir-p");
    const again = await opsQueue.createFolder({ parentId: "root", name: "New" });
    await opsQueue.moveFile("f-1", again.node.id, "dir-y");

    await opsQueue.discardOp(first.opId!);
    expect(queryClient.getQueryData<DriveNode[]>(childrenKey(again.node.id))).toMatchObject([
      { id: "f-1" },
    ]);
    // Discarding the later move too puts the note back where it really is.
    const later = (await readAllPendingOps()).find((o) => o.kind === "move_file");
    expect(later).toMatchObject({ previousParentId: "dir-x" });

    opsQueue.dispose();
    syncQueue.dispose();
  });

  /** A Drive that keeps its state, seeded like `seedTree`. A folder delete trashes what it holds. */
  function serveStatefulDrive() {
    const items = new Map<string, { name: string; parentId: string; kind: "folder" | "markdown" }>([
      ["dir-p", { name: "Parent", parentId: "root", kind: "folder" }],
      ["dir-y", { name: "Kept", parentId: "root", kind: "folder" }],
      ["dir-x", { name: "Doomed", parentId: "dir-p", kind: "folder" }],
      ["f-1", { name: "Keep.md", parentId: "dir-x", kind: "markdown" }],
    ]);
    const nodeOf = (id: string) => makeNode(id, items.get(id)!.name, items.get(id)!.kind);
    const childIds = (parentId: string) =>
      [...items].filter(([, item]) => item.parentId === parentId).map(([id]) => id);
    const isTaken = (parentId: string, name: string, except?: string) =>
      childIds(parentId).some((id) => id !== except && items.get(id)!.name === name);
    const conflict = () => HttpResponse.json({ code: "exists", message: "Taken" }, { status: 409 });
    const trash = (id: string) => {
      childIds(id).forEach(trash);
      items.delete(id);
    };
    /** Items whose next change is refused once with a 500. */
    const failNext = new Set<string>();
    const failed = () => HttpResponse.json({ code: "failed", message: "Failed" }, { status: 500 });
    const patch = async ({ request, params }: { request: Request; params: { id?: unknown } }) => {
      const id = String(params.id);
      if (failNext.delete(id)) {
        return failed();
      }
      const item = items.get(id);
      if (item === undefined) {
        return HttpResponse.json({ code: "not_found", message: "Missing" }, { status: 404 });
      }
      const next = { ...item, ...((await request.json()) as { name?: string; parentId?: string }) };
      if (isTaken(next.parentId, next.name, id)) {
        return conflict();
      }
      items.set(id, next);
      return HttpResponse.json(nodeOf(id), { headers: { ETag: '"e2"' } });
    };
    server.use(
      http.get("/api/folders/:id/children", ({ params }) =>
        HttpResponse.json({ nodes: childIds(String(params.id)).map(nodeOf) }),
      ),
      http.post("/api/folders/:id/folders", async ({ request, params }) => {
        const { name } = (await request.json()) as { name: string };
        const parentId = String(params.id);
        if (isTaken(parentId, name)) {
          return conflict();
        }
        const id = `new-${items.size}`;
        items.set(id, { name, parentId, kind: "folder" });
        return HttpResponse.json(nodeOf(id), { status: 201 });
      }),
      http.patch("/api/files/:id", patch),
      http.patch("/api/folders/:id", patch),
      http.delete("/api/:type/:id", ({ params }) => {
        const id = String(params.id);
        if (failNext.delete(id)) {
          return failed();
        }
        trash(id);
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const pathOf = (id: string): string => {
      const item = items.get(id);
      return item === undefined ? "" : `${pathOf(item.parentId)}/${item.name}`;
    };
    return { items, failNext, paths: () => [...items.keys()].map(pathOf).sort() };
  }

  it("does not make two folder deletes wait for each other through a reused name", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const other = makeNode("f-2", "Other.md", "markdown");
    queryClient.setQueryData(childrenKey("dir-y"), [other]);
    await writeCachedFolder("dir-y", [other]);
    const drive = serveStatefulDrive();
    drive.items.set("f-2", { name: "Other.md", parentId: "dir-y", kind: "markdown" });

    await opsQueue.moveFile("f-1", "dir-y", "dir-x");
    await opsQueue.deleteFolder("dir-x", "dir-p");
    const again = await opsQueue.createFolder({ parentId: "dir-p", name: "Doomed" });
    await opsQueue.moveFile("f-2", again.node.id, "dir-y");
    await opsQueue.deleteFolder("dir-y", "root");

    setOnline(true);
    await opsQueue.flushAll();
    expect(await readAllPendingOps()).toEqual([]);
    expect(drive.paths()).toEqual(["/Parent", "/Parent/Doomed", "/Parent/Doomed/Other.md"]);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("keeps a note moved out of a folder whose own move is discarded after its delete", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const drive = serveStatefulDrive();
    drive.failNext.add("f-1");

    const moved = await opsQueue.moveFolder("dir-x", "dir-y", "dir-p");
    await opsQueue.moveFile("f-1", "dir-y", "dir-x");
    await opsQueue.deleteFolder("dir-x", "dir-y");
    await opsQueue.discardOp(moved.opId!);
    await opsQueue.deleteFolder("dir-p", "root");

    setOnline(true);
    await opsQueue.flushAll();
    expect(drive.paths()).toEqual(["/Kept", "/Parent", "/Parent/Doomed", "/Parent/Doomed/Keep.md"]);
    await opsQueue.flushAll({ force: true });
    expect(await readAllPendingOps()).toEqual([]);
    expect(drive.paths()).toEqual(["/Kept", "/Kept/Keep.md"]);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it.each([
    ["a folder created in it", false],
    ["a note moved into it", false],
    ["a note moved into a folder created in it", false],
    ["a note moved into a folder that then leaves it", true],
  ])("when Drive refuses %s, the folder delete waits: %s", async (refused, waits) => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const other = makeNode("f-2", "Other.md", "markdown");
    const sub = makeNode("dir-s", "Sub", "folder");
    await writeCachedFolder("dir-y", [other]);
    queryClient.setQueryData(childrenKey("dir-y"), [other]);
    const drive = serveStatefulDrive();
    drive.items.set("f-2", { name: "Other.md", parentId: "dir-y", kind: "markdown" });

    if (refused === "a note moved into it") {
      drive.items.set("f-3", { name: "Other.md", parentId: "dir-x", kind: "markdown" });
      await opsQueue.moveFile("f-2", "dir-x", "dir-y");
    } else if (refused === "a note moved into a folder that then leaves it") {
      const inside = [makeNode("f-1", "Keep.md", "markdown"), sub];
      await writeCachedFolder("dir-x", inside);
      queryClient.setQueryData(childrenKey("dir-x"), inside);
      await writeCachedFolder("dir-s", []);
      drive.items.set("dir-s", { name: "Sub", parentId: "dir-x", kind: "folder" });
      drive.items.set("f-3", { name: "Keep.md", parentId: "dir-s", kind: "markdown" });
      await opsQueue.moveFile("f-1", "dir-s", "dir-x");
      await opsQueue.moveFolder("dir-s", "dir-y", "dir-x");
    } else {
      drive.items.set("dir-s", { name: "Sub", parentId: "dir-x", kind: "folder" });
      const created = await opsQueue.createFolder({ parentId: "dir-x", name: "Sub" });
      if (refused === "a note moved into a folder created in it") {
        await opsQueue.moveFile("f-2", created.node.id, "dir-y");
      }
    }
    await opsQueue.deleteFolder("dir-x", "dir-p");

    setOnline(true);
    await opsQueue.flushAll();
    expect(drive.items.has("dir-x")).toBe(waits);
    expect(drive.items.has("f-1")).toBe(waits);
    expect(drive.items.has("f-2")).toBe(true);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("does not make a delete wait for a later move whose source is unknown", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const drive = serveStatefulDrive();
    drive.items.set("f-2", { name: "Other.md", parentId: "dir-y", kind: "markdown" });

    await opsQueue.deleteFolder("dir-x", "dir-p");
    const again = await opsQueue.createFolder({ parentId: "dir-p", name: "Doomed" });
    await opsQueue.moveFile("f-2", again.node.id);
    expect((await readAllPendingOps()).at(-1)).not.toHaveProperty("previousParentId");

    setOnline(true);
    await opsQueue.flushAll();
    expect(await readAllPendingOps()).toEqual([]);
    expect(drive.paths()).toContain("/Parent/Doomed/Other.md");

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it.each([
    ["renamed", false],
    ["renamed", true],
    ["moved", false],
    ["moved", true],
  ])(
    "keeps a note in a new folder that is %s onto a deleted one's name (adopting: %s)",
    async (change, adoptExistingOnConflict) => {
      setOnline(false);
      const { queryClient, syncQueue, opsQueue } = makeHarness();
      await seedTree(queryClient);
      const drive = serveStatefulDrive();

      const created = await opsQueue.createFolder(
        change === "renamed"
          ? { parentId: "dir-p", name: "Tmp", adoptExistingOnConflict }
          : { parentId: "root", name: "Doomed", adoptExistingOnConflict },
      );
      const folderId = created.node.id;
      await opsQueue.moveFile("f-1", folderId, "dir-x");
      await opsQueue.deleteFolder("dir-x", "dir-p");
      await (change === "renamed"
        ? opsQueue.renameFolder(folderId, "Doomed")
        : opsQueue.moveNode({ id: folderId, kind: "folder", toParentId: "dir-p" }));

      setOnline(true);
      await opsQueue.flushAll();
      expect(await readAllPendingOps()).toEqual([]);
      expect(drive.paths()).toEqual([
        "/Kept",
        "/Parent",
        "/Parent/Doomed",
        "/Parent/Doomed/Keep.md",
      ]);

      opsQueue.dispose();
      syncQueue.dispose();
    },
  );

  it("renames a folder again, onto the name of one deleted after the first rename", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const second = makeNode("dir-z", "First", "folder");
    queryClient.setQueryData<DriveNode[]>(childrenKey("dir-p"), (prev) => [...prev!, second]);
    const drive = serveStatefulDrive();
    drive.items.set("dir-z", { name: "First", parentId: "dir-p", kind: "folder" });

    await opsQueue.renameFolder("dir-z", "Second");
    await opsQueue.moveFile("f-1", "dir-z", "dir-x");
    await opsQueue.deleteFolder("dir-x", "dir-p");
    await opsQueue.renameFolder("dir-z", "Doomed");

    setOnline(true);
    await opsQueue.flushAll();
    expect(await readAllPendingOps()).toEqual([]);
    expect(drive.paths()).toContain("/Parent/Doomed/Keep.md");

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("sends a new folder once, under its last name, after a rename kept apart is replaced", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);

    const created = await opsQueue.createFolder({ parentId: "dir-p", name: "Tmp" });
    await opsQueue.deleteFolder("dir-x", "dir-p");
    await opsQueue.renameFolder(created.node.id, "Doomed");
    expect((await readAllPendingOps()).map((o) => o.kind)).toEqual([
      "create_folder",
      "delete_folder",
      "rename_folder",
    ]);
    await opsQueue.renameFolder(created.node.id, "Final");
    expect(await readAllPendingOps()).toMatchObject([
      { kind: "create_folder", name: "Final" },
      { kind: "delete_folder" },
    ]);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("moves a new folder that takes over a deleted one's name without creating it under its old name", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const drive = serveStatefulDrive();
    drive.items.set("dir-t", { name: "Tmp", parentId: "dir-y", kind: "folder" });

    const created = await opsQueue.createFolder({ parentId: "dir-p", name: "Tmp" });
    await opsQueue.deleteFolder("dir-x", "dir-p");
    await opsQueue.renameFolder(created.node.id, "Doomed");
    await opsQueue.moveNode({ id: created.node.id, kind: "folder", toParentId: "dir-y" });

    setOnline(true);
    await opsQueue.flushAll();
    expect(await readAllPendingOps()).toEqual([]);
    expect(drive.paths()).toEqual(["/Kept", "/Kept/Doomed", "/Kept/Tmp", "/Parent"]);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("creates a new folder where its last move puts it", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const drive = serveStatefulDrive();

    const created = await opsQueue.createFolder({ parentId: "root", name: "Doomed" });
    await opsQueue.deleteFolder("dir-x", "dir-p");
    await opsQueue.moveNode({ id: created.node.id, kind: "folder", toParentId: "dir-p" });
    await opsQueue.moveNode({ id: created.node.id, kind: "folder", toParentId: "dir-y" });

    setOnline(true);
    await opsQueue.flushAll();
    expect(await readAllPendingOps()).toEqual([]);
    expect(drive.paths()).toEqual(["/Kept", "/Kept/Doomed", "/Parent"]);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("moves a folder again, to a place whose name is freed after its first move", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const other = makeNode("dir-z", "Doomed", "folder");
    queryClient.setQueryData<DriveNode[]>(childrenKey("root"), (prev) => [...prev!, other]);
    const drive = serveStatefulDrive();
    drive.items.set("dir-z", { name: "Doomed", parentId: "root", kind: "folder" });

    await opsQueue.moveNode({ id: "dir-z", kind: "folder", toParentId: "dir-y" });
    await opsQueue.deleteFolder("dir-x", "dir-p");
    await opsQueue.moveNode({ id: "dir-z", kind: "folder", toParentId: "dir-p" });

    setOnline(true);
    await opsQueue.flushAll();
    expect(await readAllPendingOps()).toEqual([]);
    expect(drive.items.get("dir-z")).toMatchObject({ parentId: "dir-p" });

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("does not make a delete-only-if-empty wait for a move out of the folder", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const drive = serveStatefulDrive();
    server.use(
      http.patch("/api/files/:id", () =>
        HttpResponse.json({ code: "failed", message: "Failed" }, { status: 500 }),
      ),
    );

    await opsQueue.moveFile("f-1", "dir-y", "dir-x");
    await opsQueue.deleteFolder("dir-x", "dir-p", undefined, { onlyIfEmpty: true });
    setOnline(true);
    await opsQueue.flushAll();
    expect((await readAllPendingOps()).map((o) => o.kind)).toEqual(["move_file"]);
    expect(drive.paths()).toContain("/Parent/Doomed/Keep.md");

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("does not adopt a folder whose delete is queued", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const drive = serveStatefulDrive();

    // Queued before the delete, as when the parent's listing was not known yet.
    const created = await opsQueue.createFolder({
      parentId: "dir-p",
      name: "Doomed",
      adoptExistingOnConflict: true,
    });
    await opsQueue.moveFile("f-1", created.node.id, "dir-x");
    await opsQueue.deleteFolder("dir-x", "dir-p");

    setOnline(true);
    await opsQueue.flushAll();
    expect(drive.paths()).toContain("/Parent/Doomed/Keep.md");
    const item = opsQueue.getSnapshot().ops.find((o) => o.op.opId === created.opId);
    expect(item?.state.status).toBe("error");

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("shows the note where its first move puts it when the second is discarded", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    await opsQueue.moveFile("f-1", "dir-y", "dir-x");
    await opsQueue.deleteFolder("dir-x", "dir-p");
    const again = await opsQueue.createFolder({ parentId: "root", name: "New" });
    const second = await opsQueue.moveFile("f-1", again.node.id, "dir-y");

    await opsQueue.discardOp(second.opId!);
    expect(queryClient.getQueryData(childrenKey(again.node.id))).toEqual([]);
    expect(queryClient.getQueryData(childrenKey("dir-y"))).toMatchObject([{ id: "f-1" }]);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  describe("with a folder inside the deleted one", () => {
    /** `seedTree` plus Doomed/Sub, which holds Deep.md. */
    async function nestedTree() {
      setOnline(false);
      const harness = makeHarness();
      const { queryClient, syncQueue, opsQueue } = harness;
      await seedTree(queryClient);
      const drive = serveStatefulDrive();
      drive.items.set("dir-s", { name: "Sub", parentId: "dir-x", kind: "folder" });
      drive.items.set("f-2", { name: "Deep.md", parentId: "dir-s", kind: "markdown" });
      for (const [id, nodes] of [
        ["dir-x", [makeNode("f-1", "Keep.md", "markdown"), makeNode("dir-s", "Sub", "folder")]],
        ["dir-s", [makeNode("f-2", "Deep.md", "markdown")]],
      ] as const) {
        queryClient.setQueryData(childrenKey(id), nodes);
        await writeCachedFolder(id, [...nodes]);
      }
      const dispose = () => {
        opsQueue.dispose();
        syncQueue.dispose();
      };
      return { opsQueue, drive, dispose };
    }

    it("keeps a note whose move out fails once, when its folder was moved and deleted too", async () => {
      const { opsQueue, drive, dispose } = await nestedTree();
      await opsQueue.moveFile("f-2", "dir-p", "dir-s");
      await opsQueue.moveNode({ id: "dir-s", kind: "folder", toParentId: "dir-y" });
      await opsQueue.deleteFolder("dir-y", "root");
      await opsQueue.deleteFolder("dir-x", "dir-p");

      drive.failNext.add("f-2");
      setOnline(true);
      await opsQueue.flushAll();
      expect(drive.items.has("f-2")).toBe(true);
      await opsQueue.flushAll({ force: true });
      expect(await readAllPendingOps()).toEqual([]);
      expect(drive.paths()).toEqual(["/Parent", "/Parent/Deep.md"]);
      dispose();
    });

    it("sends a note moved from a folder moved out into a new one with the deleted one's name", async () => {
      const { opsQueue, drive, dispose } = await nestedTree();
      await opsQueue.moveNode({ id: "dir-s", kind: "folder", toParentId: "dir-y" });
      await opsQueue.deleteFolder("dir-x", "dir-p");
      const again = await opsQueue.createFolder({ parentId: "dir-p", name: "Doomed" });
      await opsQueue.moveFile("f-2", again.node.id, "dir-s");
      await opsQueue.deleteFolder("dir-s", "dir-y");

      setOnline(true);
      await opsQueue.flushAll();
      expect(await readAllPendingOps()).toEqual([]);
      expect(drive.paths()).toEqual([
        "/Kept",
        "/Parent",
        "/Parent/Doomed",
        "/Parent/Doomed/Deep.md",
      ]);
      dispose();
    });
  });

  it("still moves a note out when a delete of its new folder is discarded first", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const drive = serveStatefulDrive();
    await opsQueue.moveFile("f-1", "dir-y", "dir-x");
    const { opId } = await opsQueue.deleteFolder("dir-y", "root");
    await opsQueue.discardOp(opId!);
    await opsQueue.deleteFolder("dir-x", "dir-p");

    setOnline(true);
    await opsQueue.flushAll();
    expect(await readAllPendingOps()).toEqual([]);
    expect(drive.paths()).toEqual(["/Kept", "/Kept/Keep.md", "/Parent"]);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("does not hold back the delete of an unrelated folder", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    await seedTree(queryClient);
    const other = makeNode("dir-z", "Other", "folder");
    queryClient.setQueryData<DriveNode[]>(childrenKey("root"), (prev) => [...(prev ?? []), other]);
    const deleted = serveMoveOut(() => 500);

    await opsQueue.moveFile("f-1", "dir-y", "dir-x");
    await opsQueue.deleteFolder("dir-z", "root");

    setOnline(true);
    await opsQueue.flushAll();
    expect(deleted).toEqual(["dir-z"]);

    opsQueue.dispose();
    syncQueue.dispose();
  });
});

describe("FIFO replay, causal pause, and deferred conflict handling", () => {
  it("pauses dependent ops transitively when a parent create_folder fails permanently, while independent ops flush", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    queryClient.setQueryData(childrenKey("root"), []);
    await writeCachedFolder("root", []);

    const dir1 = await opsQueue.createFolder({ parentId: "root", name: "Existing" });
    const dir2 = await opsQueue.createFolder({ parentId: dir1.node.id, name: "Nested" });
    const depFile = await opsQueue.createFile({ parentId: dir2.node.id, name: "Inside.md" });
    const indepFile = await opsQueue.createFile({ parentId: "root", name: "Independent.md" });

    const calls: string[] = [];
    server.use(
      http.post("/api/folders/root/folders", () => {
        calls.push("POST:folder:Existing");
        return HttpResponse.json(
          { code: "name_exists", message: "Folder exists" },
          { status: 409 },
        );
      }),
      http.post("/api/folders/root/files", async ({ request }) => {
        const body = (await request.json()) as { name: string };
        calls.push(`POST:file:${body.name}`);
        return HttpResponse.json(makeNode("real-indep", body.name, "markdown"), {
          status: 201,
          headers: { ETag: '"e-indep"' },
        });
      }),
    );

    setOnline(true);
    await opsQueue.flushAll();

    expect(calls).toEqual(["POST:folder:Existing", "POST:file:Independent.md"]);
    const remaining = opsQueue.getSnapshot().ops;
    expect(remaining.map((v) => v.op.targetId)).toEqual([
      dir1.node.id,
      dir2.node.id,
      depFile.node.id,
    ]);
    expect(remaining[0].state.status).toBe("error");
    expect(remaining[1].state.status).toBe("pending");
    expect(remaining[2].state.status).toBe("pending");
    expect(findNode(queryClient, "real-indep")?.name).toBe("Independent.md");
    expect(findNode(queryClient, indepFile.node.id)).toBeUndefined();

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("handles deferred autoSuffixOnConflict, adoptExistingOnConflict, openExistingOnConflict, delete 404, and rename-to-fix", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    queryClient.setQueryData(childrenKey("root"), []);
    await writeCachedFolder("root", []);

    const dailyDir = await opsQueue.createFolder({
      parentId: "root",
      name: "Daily",
      adoptExistingOnConflict: true,
    });
    const dailyNote = await opsQueue.createFile({
      parentId: dailyDir.node.id,
      name: "2026-11-23.md",
      initialContent: "# 2026-11-23\n\n",
      openExistingOnConflict: true,
    });
    // User edits the offline daily note so it must NOT silently adopt remote on 409.
    syncQueue.enqueueSave(dailyNote.node.id, "# 2026-11-23\n\nMy offline notes", "", "");
    await vi.waitFor(async () => {
      expect((await readPendingWrite(dailyNote.node.id))?.text).toContain("My offline notes");
    });

    const untitled = await opsQueue.createFile({ parentId: "root" });
    const goneFile = makeNode("gone-1", "Gone.md", "markdown");
    queryClient.setQueryData(childrenKey("root"), [
      ...(queryClient.getQueryData<DriveNode[]>(childrenKey("root")) ?? []),
      goneFile,
    ]);
    await opsQueue.deleteFile("gone-1", "root", goneFile);

    server.use(
      http.post("/api/folders/root/folders", () =>
        HttpResponse.json({ code: "name_exists", message: "Exists" }, { status: 409 }),
      ),
      http.get("/api/folders/root/children", () =>
        HttpResponse.json({ nodes: [makeNode("real-daily", "Daily", "folder")] }),
      ),
      http.post("/api/folders/real-daily/files", async ({ request }) => {
        const body = (await request.json()) as { name: string; content: string };
        if (body.name === "2026-11-23.md") {
          return HttpResponse.json({ code: "name_exists", message: "Exists" }, { status: 409 });
        }
        return HttpResponse.json(makeNode("real-daily-note", body.name, "markdown"), {
          status: 201,
          headers: { ETag: '"e-daily"' },
        });
      }),
      http.post("/api/folders/root/files", async ({ request }) => {
        const body = (await request.json()) as { name: string };
        if (body.name === "Untitled.md") {
          return HttpResponse.json({ code: "name_exists", message: "Exists" }, { status: 409 });
        }
        return HttpResponse.json(makeNode("real-u2", body.name, "markdown"), {
          status: 201,
          headers: { ETag: '"e-u2"' },
        });
      }),
      http.delete("/api/files/gone-1", () =>
        HttpResponse.json({ code: "not_found", message: "Gone" }, { status: 404 }),
      ),
    );

    setOnline(true);
    await opsQueue.flushAll();

    // Daily folder adopted -> real-daily; Untitled.md auto-suffixed -> Untitled 2.md; gone-1 404 succeeded;
    // edited 2026-11-23.md paused with 409 error!
    expect(findNode(queryClient, "real-daily")?.name).toBe("Daily");
    expect(findNode(queryClient, "real-u2")?.name).toBe("Untitled 2.md");
    expect(findNode(queryClient, untitled.node.id)).toBeUndefined();
    expect(opsQueue.getSnapshot().ops).toHaveLength(1);
    expect(opsQueue.getSnapshot().ops[0].op.targetId).toBe(dailyNote.node.id);
    expect(opsQueue.getSnapshot().ops[0].state.status).toBe("error");

    // Renaming the conflicted note folds into create_file and auto-retries online!
    await opsQueue.renameFile(dailyNote.node.id, "2026-11-23-offline.md", "2026-11-23.md");
    await vi.waitFor(async () => {
      expect(await readAllPendingOps()).toEqual([]);
    });
    expect(findNode(queryClient, "real-daily-note")?.name).toBe("2026-11-23-offline.md");

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("keeps ops in db.ops and invalidates session on 401 without clearing local cache", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    queryClient.setQueryData(["session"], { email: "u@example.com" });
    queryClient.setQueryData(childrenKey("root"), []);
    await writeCachedFolder("root", []);

    const created = await opsQueue.createFile({ parentId: "root", name: "Secret.md" });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    server.use(
      http.post("/api/folders/root/files", () =>
        HttpResponse.json({ code: "unauthenticated", message: "Expired" }, { status: 401 }),
      ),
    );

    setOnline(true);
    await opsQueue.flushAll();

    expect(await readAllPendingOps()).toHaveLength(1);
    expect(opsQueue.getSnapshot().ops[0].state.status).toBe("error");
    expect(findNode(queryClient, created.node.id)?.name).toBe("Secret.md");
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["session"] });

    opsQueue.dispose();
    syncQueue.dispose();
  });
});

describe("Atomic localId -> realId remap & SyncQueue coordination", () => {
  it("remaps localId -> realId across Dexie, React Query, SyncQueue, openDocument, recentFiles, treeExpanded, and onIdRemapped", async () => {
    setOnline(false);
    const remapped: IdRemapEvent[] = [];
    const { queryClient, syncQueue, opsQueue } = makeHarness({
      onIdRemapped: (ev) => remapped.push(ev),
    });

    const initialIndex: VaultIndex = {
      rootId: "root",
      folders: [],
      files: [],
      truncated: false,
    };
    queryClient.setQueryData(childrenKey("root"), []);
    queryClient.setQueryData(VAULT_INDEX_KEY, initialIndex);
    await writeCachedFolder("root", []);

    const dir = await opsQueue.createFolder({ parentId: "root", name: "Journal" });
    const note = await opsQueue.createFile({
      parentId: dir.node.id,
      name: "Entry.md",
      initialContent: "initial",
    });

    // Simulate user expanding local folder, opening local note, and editing it offline.
    writeExpandedFolders("root", [dir.node.id]);
    const expandedEvents: (readonly string[])[] = [];
    const unsubExpanded = subscribeExpandedFolders((_root, list) => expandedEvents.push(list));

    window.history.replaceState(null, "", `/?file=${encodeURIComponent(note.node.id)}`);
    rememberLastOpenFile(note.node.id);
    recordRecentFile(note.node.id);
    setNoteLocked(note.node.id, true);
    const lockDuringOpenEvent: Array<{ id: string | null; locked: boolean }> = [];
    const unsubOpen = subscribeOpenDocument(() => {
      const id = getOpenFileId();
      lockDuringOpenEvent.push({ id, locked: id !== null && isNoteLocked(id) });
    });

    syncQueue.enqueueSave(note.node.id, "edited offline", "", "initial");
    await vi.waitFor(async () => {
      expect((await readPendingWrite(note.node.id))?.text).toBe("edited offline");
    });

    // SyncQueue.flushFile on localId must NEVER issue PUT /api/files/local:...
    const putCalls: string[] = [];
    const postBodies: { parentId: string; name: string; content: string }[] = [];
    server.use(
      http.post("/api/folders/root/folders", async ({ request }) => {
        const body = (await request.json()) as { name: string };
        return HttpResponse.json(makeNode("real-dir", body.name, "folder"), { status: 201 });
      }),
      http.post("/api/folders/real-dir/files", async ({ request }) => {
        const body = (await request.json()) as { name: string; content: string };
        postBodies.push({ parentId: "real-dir", ...body });
        return HttpResponse.json(makeNode("real-note", body.name, "markdown"), {
          status: 201,
          headers: { ETag: '"etag-created"' },
        });
      }),
      http.put("/api/files/:id/content", ({ params }) => {
        putCalls.push(String(params.id));
        return new HttpResponse(null, { status: 204, headers: { ETag: '"etag-2"' } });
      }),
    );

    const historyLengthBefore = window.history.length;
    setOnline(true);
    await opsQueue.flushAll();

    // Single POST sent the latest outbox text, zero PUTs were issued!
    expect(postBodies).toEqual([
      { parentId: "real-dir", name: "Entry.md", content: "edited offline" },
    ]);
    expect(putCalls).toEqual([]);

    // Dexie remapped atomically.
    expect(await readAllPendingOps()).toEqual([]);
    expect(await readPendingWrite(note.node.id)).toBeUndefined();
    expect(await readPendingWrite("real-note")).toBeUndefined();
    expect(await readCachedFile("real-note")).toEqual({
      text: "edited offline",
      revision: '"etag-created"',
    });
    const folders = await readAllCachedFolders();
    expect(folders.find((f) => f.folderId === dir.node.id)).toBeUndefined();
    expect(folders.find((f) => f.folderId === "real-dir")?.nodes.map((n) => n.id)).toEqual([
      "real-note",
    ]);

    // React Query & VaultIndex remapped.
    expect(
      queryClient.getQueryData<DriveNode[]>(childrenKey("real-dir"))?.map((n) => n.id),
    ).toEqual(["real-note"]);
    expect(queryClient.getQueryData(["files", "real-note", "content"])).toEqual({
      text: "edited offline",
      revision: '"etag-created"',
    });
    const updatedIndex = queryClient.getQueryData<VaultIndex>(VAULT_INDEX_KEY);
    expect(updatedIndex?.folders.map((f) => f.id)).toEqual(["real-dir"]);
    expect(updatedIndex?.files.map((f) => [f.id, f.parentId])).toEqual([["real-note", "real-dir"]]);

    // URL, localStorage, recent files, expanded folders, SyncQueue, and onIdRemapped updated.
    expect(getOpenFileId()).toBe("real-note");
    expect(readLastOpenFile()).toBe("real-note");
    expect(window.history.length).toBe(historyLengthBefore);
    expect(getRecentFileIds()).toContain("real-note");
    expect(getRecentFileIds()).not.toContain(note.node.id);
    expect(lockDuringOpenEvent).toEqual([{ id: "real-note", locked: true }]);
    expect(isNoteLocked("real-note")).toBe(true);
    expect(isNoteLocked(note.node.id)).toBe(false);
    expect(readExpandedFolders("root")).toEqual(["real-dir"]);
    expect(expandedEvents).toContainEqual(["real-dir"]);
    expect(syncQueue.getFileState(note.node.id).status).toBe("idle");
    expect(syncQueue.getFileState("real-note").status).toBe("synced");
    expect(remapped.map((r) => [r.kind, r.localId, r.realId])).toEqual([
      ["folder", dir.node.id, "real-dir"],
      ["file", note.node.id, "real-note"],
    ]);

    unsubOpen();
    unsubExpanded();
    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("chains mid-POST edits via sentSeq and automatically PUTs the follow-up edit with fresh ETag", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    queryClient.setQueryData(childrenKey("root"), []);
    await writeCachedFolder("root", []);

    const created = await opsQueue.createFile({
      parentId: "root",
      name: "LiveEdit.md",
      initialContent: "v0",
    });
    syncQueue.enqueueSave(created.node.id, "v1", "", "v0");
    await vi.waitFor(async () => {
      expect((await readPendingWrite(created.node.id))?.text).toBe("v1");
    });

    const postGate = deferred<void>();
    const posts: string[] = [];
    const puts: { ifMatch: string | null; text: string }[] = [];

    server.use(
      http.post("/api/folders/root/files", async ({ request }) => {
        const body = (await request.json()) as { content: string };
        posts.push(body.content);
        await postGate.promise;
        return HttpResponse.json(makeNode("real-live", "LiveEdit.md", "markdown"), {
          status: 201,
          headers: { ETag: '"etag-1"' },
        });
      }),
      http.put("/api/files/real-live/content", async ({ request }) => {
        puts.push({ ifMatch: request.headers.get("If-Match"), text: await request.text() });
        return new HttpResponse(null, { status: 204, headers: { ETag: '"etag-2"' } });
      }),
    );

    setOnline(true);
    const flushPromise = opsQueue.flushAll();
    await vi.waitFor(() => {
      expect(posts).toEqual(["v1"]);
    });

    // User keeps typing while POST is in flight!
    syncQueue.enqueueSave(created.node.id, "v2 while posting", "", "v0");
    await vi.waitFor(async () => {
      expect((await readPendingWrite(created.node.id))?.text).toBe("v2 while posting");
    });

    postGate.resolve();
    await flushPromise;

    await vi.waitFor(() => {
      expect(puts).toEqual([{ ifMatch: '"etag-1"', text: "v2 while posting" }]);
    });
    await vi.waitFor(async () => {
      expect(await readCachedFile("real-live")).toEqual({
        text: "v2 while posting",
        revision: '"etag-2"',
      });
    });
    expect(syncQueue.getFileState("real-live").status).toBe("synced");

    opsQueue.dispose();
    syncQueue.dispose();
  });
});

describe("an edit made while a new note moves to its real id", () => {
  it.each([
    { stored: undefined, midPost: undefined },
    { stored: "v1", midPost: undefined },
    { stored: "v1", midPost: "v2" },
    { stored: undefined, midPost: "v2" },
  ])(
    "is sent without a conflict (edits before: $stored, $midPost)",
    async ({ stored, midPost }) => {
      setOnline(false);
      const { queryClient, syncQueue, opsQueue } = makeHarness();
      queryClient.setQueryData(childrenKey("root"), []);
      await writeCachedFolder("root", []);
      const { node } = await opsQueue.createFile({
        parentId: "root",
        name: "New.md",
        initialContent: "v0",
      });
      const type = (text: string) => syncQueue.enqueueSave(node.id, text, "", "v0");
      if (stored !== undefined) {
        type(stored);
        await settled();
      }
      let remote = { text: "", revision: "" };
      server.use(
        http.post("/api/folders/root/files", async ({ request }) => {
          remote = { text: ((await request.json()) as { content: string }).content, revision: "1" };
          if (midPost !== undefined) {
            type(midPost);
            await vi.waitFor(async () =>
              expect((await readPendingWrite(node.id))?.text).toBe(midPost),
            );
          }
          return HttpResponse.json(makeNode("real", "New.md", "markdown"), {
            status: 201,
            headers: { ETag: remote.revision },
          });
        }),
        http.get("/api/files/real/content", () =>
          HttpResponse.text(remote.text, { headers: { ETag: remote.revision } }),
        ),
        http.put("/api/files/real/content", async ({ request }) => {
          if (request.headers.get("If-Match") !== remote.revision) {
            return HttpResponse.json({ code: "conflict", message: "Changed" }, { status: 412 });
          }
          remote = { text: await request.text(), revision: `${Number(remote.revision) + 1}` };
          return new HttpResponse(null, { status: 204, headers: { ETag: remote.revision } });
        }),
      );
      let isTyped = false;
      const deleteRow = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, "delete")!
        .value as (key: IDBValidKey | IDBKeyRange) => IDBRequest<undefined>;
      const spy = vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(function (
        this: IDBObjectStore,
        key,
      ) {
        if (this.name === "files" && key === node.id && !isTyped) {
          isTyped = true;
          // Stored after the transaction that moves the note, as a save of the editor is.
          Dexie.ignoreTransaction(() => type("typed last"));
        }
        return deleteRow.call(this, key);
      });

      setOnline(true);
      await opsQueue.flushAll();
      await settled();
      spy.mockRestore();

      expect(remote.text).toBe("typed last");
      expect(syncQueue.getFileState("real").status).toBe("synced");
      expect(await readPendingWrite("real")).toBeUndefined();
      expect(await readPendingWrite(node.id)).toBeUndefined();
      expect(await readCachedFile(node.id)).toBeUndefined();
      opsQueue.dispose();
      syncQueue.dispose();
    },
  );
});

describe("Hybrid eager-online execution & transient fallback", () => {
  it("rejects permanent 409/400 errors inline when online without queuing", async () => {
    setOnline(true);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    const doc = makeNode("doc-1", "Note.md", "markdown");
    queryClient.setQueryData(childrenKey("root"), [doc]);

    server.use(
      http.post("/api/folders/root/folders", () =>
        HttpResponse.json({ code: "name_exists", message: "Already exists" }, { status: 409 }),
      ),
      http.patch("/api/files/doc-1", () =>
        HttpResponse.json({ code: "invalid_move", message: "Bad move" }, { status: 400 }),
      ),
    );

    await expect(opsQueue.createFolder({ parentId: "root", name: "Dup" })).rejects.toMatchObject({
      status: 409,
    });
    await expect(opsQueue.moveFile("doc-1", "dir-bad", "root")).rejects.toBeInstanceOf(ApiError);
    expect(await readAllPendingOps()).toEqual([]);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("falls back cleanly to queuing with auto-retry when online request hits a transient error", async () => {
    setOnline(true);
    const onNetworkError = vi.fn();
    const { queryClient, syncQueue, opsQueue } = makeHarness({ onNetworkError });
    queryClient.setQueryData(childrenKey("root"), []);
    await writeCachedFolder("root", []);

    let attempts = 0;
    server.use(
      http.post("/api/folders/root/files", () => {
        attempts += 1;
        if (attempts === 1) {
          return HttpResponse.error(); // triggers TypeError
        }
        return HttpResponse.json(makeNode("real-after-retry", "Flaky.md", "markdown"), {
          status: 201,
          headers: { ETag: '"e1"' },
        });
      }),
    );

    const res = await opsQueue.createFile({
      parentId: "root",
      name: "Flaky.md",
      initialContent: "draft",
    });
    expect(res.status).toBe("queued");
    expect(isLocalId(res.node.id)).toBe(true);
    expect(onNetworkError).toHaveBeenCalledTimes(1);

    const view = opsQueue.getSnapshot().ops[0];
    expect(view.state.status).toBe("error");
    if (view.state.status === "error") {
      expect(view.state.retry?.attempt).toBe(1);
    }

    // Manual retry flushes cleanly.
    await opsQueue.retryOp(view.op.opId);
    expect(await readAllPendingOps()).toEqual([]);
    expect(findNode(queryClient, "real-after-retry")?.name).toBe("Flaky.md");

    opsQueue.dispose();
    syncQueue.dispose();
  });
});

describe("discardOp rollback", () => {
  it("rolls back rename, move, delete_file, delete_folder, and create_folder cleanly", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();

    const doc = makeNode("doc-1", "Orig.md", "markdown");
    const folderA = makeNode("dir-a", "FolderA", "folder");
    const folderB = makeNode("dir-b", "FolderB", "folder");
    const insideA = makeNode("f-in-a", "InsideA.md", "markdown");
    queryClient.setQueryData(childrenKey("root"), [doc, folderA, folderB]);
    queryClient.setQueryData(childrenKey("dir-a"), [insideA]);
    queryClient.setQueryData(childrenKey("dir-b"), []);
    queryClient.setQueryData(["files", "doc-1", "content"], { text: "body1", revision: '"r1"' });
    await writeCachedFolder("root", [doc, folderA, folderB]);
    await writeCachedFolder("dir-a", [insideA]);
    await writeCachedFolder("dir-b", []);
    await writeCachedFile("doc-1", "body1", '"r1"');
    await writeCachedFile("f-in-a", "inside body", '"ra"');

    // 1. Discard rename_file -> reverts to Orig.md.
    const ren = await opsQueue.renameFile("doc-1", "Changed.md", "Orig.md");
    expect(findNode(queryClient, "doc-1")?.name).toBe("Changed.md");
    await opsQueue.discardOp(ren.opId!);
    expect(findNode(queryClient, "doc-1")?.name).toBe("Orig.md");

    // 2. Discard move_file -> moves back to root.
    const mov = await opsQueue.moveFile("doc-1", "dir-b", "root");
    expect(queryClient.getQueryData<DriveNode[]>(childrenKey("dir-b"))?.map((n) => n.id)).toContain(
      "doc-1",
    );
    await opsQueue.discardOp(mov.opId!);
    expect(queryClient.getQueryData<DriveNode[]>(childrenKey("root"))?.map((n) => n.id)).toContain(
      "doc-1",
    );
    expect(
      queryClient.getQueryData<DriveNode[]>(childrenKey("dir-b"))?.map((n) => n.id),
    ).not.toContain("doc-1");

    // 3. Discard delete_file -> restores node + content and unmarks syncQueue.deletedFiles.
    const delFile = await opsQueue.deleteFile("doc-1", "root");
    expect(findNode(queryClient, "doc-1")).toBeUndefined();
    expect(syncQueue.isDeleted("doc-1")).toBe(true);
    await opsQueue.discardOp(delFile.opId!);
    expect(findNode(queryClient, "doc-1")?.name).toBe("Orig.md");
    expect((await readCachedFile("doc-1"))?.text).toBe("body1");
    expect(syncQueue.isDeleted("doc-1")).toBe(false);

    // 4. Discard delete_folder -> restores folder + child note & content.
    const delDir = await opsQueue.deleteFolder("dir-a", "root");
    expect(findNode(queryClient, "dir-a")).toBeUndefined();
    await opsQueue.discardOp(delDir.opId!);
    expect(findNode(queryClient, "dir-a")?.name).toBe("FolderA");
    expect(queryClient.getQueryData<DriveNode[]>(childrenKey("dir-a"))?.map((n) => n.id)).toEqual([
      "f-in-a",
    ]);
    expect((await readCachedFile("f-in-a"))?.text).toBe("inside body");

    // 5. Discard create_folder that had a moved real file -> removes local folder & restores real file to root.
    const localDir = await opsQueue.createFolder({ parentId: "root", name: "TempDir" });
    await opsQueue.moveFile("doc-1", localDir.node.id, "root");
    await opsQueue.discardOp(localDir.opId!);
    expect(findNode(queryClient, localDir.node.id)).toBeUndefined();
    expect(queryClient.getQueryData<DriveNode[]>(childrenKey("root"))?.map((n) => n.id)).toContain(
      "doc-1",
    );
    expect(await readAllPendingOps()).toEqual([]);

    opsQueue.dispose();
    syncQueue.dispose();
  });
});

describe("discarding the deletion of a note with an unsent edit", () => {
  async function editedOffline() {
    setOnline(false);
    const h = makeHarness();
    const folder = makeNode("dir", "Dir", "folder");
    const note = makeNode("doc", "Doc.md", "markdown");
    h.queryClient.setQueryData(childrenKey("root"), [folder]);
    h.queryClient.setQueryData(childrenKey("dir"), [note]);
    await writeCachedFolder("root", [folder]);
    await writeCachedFolder("dir", [note]);
    await writeCachedFile("doc", "saved", '"r1"');
    h.queryClient.setQueryData(["files", "doc", "content"], { text: "edit", revision: '"r1"' });
    await h.syncQueue.saveAndSettle("doc", "edit", '"r1"', "saved");
    const sent: { text: string; ifMatch: string | null }[] = [];
    server.use(
      http.put("/api/files/doc/content", async ({ request }) => {
        sent.push({ text: await request.text(), ifMatch: request.headers.get("If-Match") });
        return new HttpResponse(null, { status: 204, headers: { ETag: '"r2"' } });
      }),
    );
    return { ...h, sent };
  }

  it.each([
    ["note", (ops: OpsQueue) => ops.deleteFile("doc", "dir")],
    ["folder around it", (ops: OpsQueue) => ops.deleteFolder("dir", "root")],
  ])("keeps the edit waiting for upload when the %s was deleted", async (_name, remove) => {
    const { queryClient, syncQueue, opsQueue, sent } = await editedOffline();
    const deleted = await remove(opsQueue);
    expect(await readPendingWrite("doc")).toBeUndefined();

    await opsQueue.discardOp(deleted.opId!);
    expect(await readPendingWrite("doc")).toMatchObject({
      text: "edit",
      baseRevision: '"r1"',
      baseText: "saved",
    });
    expect(syncQueue.hasPendingForFile("doc")).toBe(true);
    expect(queryClient.getQueryData(["files", "doc", "content"])).toEqual({
      text: "edit",
      revision: '"r1"',
    });

    setOnline(true);
    await syncQueue.flushAll();
    expect(sent).toEqual([{ text: "edit", ifMatch: '"r1"' }]);
    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("uploads the edit at once when online", async () => {
    const { syncQueue, opsQueue, sent } = await editedOffline();
    const deleted = await opsQueue.deleteFile("doc", "dir");
    setOnline(true);
    await opsQueue.discardOp(deleted.opId!);
    await vi.waitFor(() => expect(syncQueue.getFileState("doc").status).toBe("synced"));
    expect(sent.map(({ text }) => text)).toEqual(["edit"]);
    expect(await readPendingWrite("doc")).toBeUndefined();
    opsQueue.dispose();
    syncQueue.dispose();
  });
});

describe("overlayListing, overlayVaultIndex, VaultSync, cloudState, vaultDocuments & deduplicated count", () => {
  it("protects local creates, renames, moves, and deletes against stale remote listings", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    const a = makeNode("f-a", "A.md", "markdown");
    const b = makeNode("f-b", "B.md", "markdown");
    const c = makeNode("f-c", "C.md", "markdown");
    const sub = makeNode("sub-1", "Sub", "folder");
    queryClient.setQueryData(childrenKey("root"), [a, b, c, sub]);
    queryClient.setQueryData(childrenKey("sub-1"), []);
    await writeCachedFolder("root", [a, b, c, sub]);
    await writeCachedFolder("sub-1", []);

    const created = await opsQueue.createFile({ parentId: "root", name: "NewLocal.md" });
    await opsQueue.renameFile("f-a", "A-Renamed.md", "A.md");
    await opsQueue.moveFile("f-b", "sub-1", "root");
    await opsQueue.deleteFile("f-c", "root");

    // Stale remote listing arrives from Drive before flush completes:
    const overlaidRoot = opsQueue.overlayListing("root", [a, b, c, sub]);
    expect(overlaidRoot.map((n) => [n.id, n.name])).toEqual([
      ["f-a", "A-Renamed.md"],
      ["sub-1", "Sub"],
      [created.node.id, "NewLocal.md"],
    ]);
    const overlaidSub = opsQueue.overlayListing("sub-1", []);
    expect(overlaidSub.map((n) => n.id)).toEqual(["f-b"]);

    // VaultSync skips downloading pending-deleted and local files and overlays the index.
    const downloaded: string[] = [];
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json<VaultIndex>({
          rootId: "root",
          folders: [{ id: "sub-1", name: "Sub", parentId: "root", modifiedTime: MODIFIED }],
          files: [
            { id: "f-a", name: "A.md", parentId: "root", modifiedTime: MODIFIED },
            { id: "f-b", name: "B.md", parentId: "root", modifiedTime: MODIFIED },
            { id: "f-c", name: "C.md", parentId: "root", modifiedTime: MODIFIED },
          ],
          truncated: false,
        }),
      ),
      http.get("/api/files/:id/content", ({ params }) => {
        downloaded.push(String(params.id));
        return new HttpResponse("remote text", {
          status: 200,
          headers: { "Content-Type": "text/markdown", ETag: '"e-remote"' },
        });
      }),
    );

    const vaultSync = new VaultSync(queryClient, {
      overlayListing: opsQueue.overlayListing,
      overlayVaultIndex: opsQueue.overlayVaultIndex,
      isPendingDeleted: opsQueue.isPendingDeleted,
      syncQueue,
    });
    setOnline(true);
    await vaultSync.run();

    // f-c (pending delete) and created.node.id (local:) must NEVER be fetched!
    expect(downloaded.sort()).toEqual(["f-a", "f-b"]);
    const index = queryClient.getQueryData<VaultIndex>(VAULT_INDEX_KEY);
    expect(index?.files.find((f) => f.id === "f-c")).toBeUndefined();
    expect(index?.files.find((f) => f.id === "f-a")?.name).toBe("A-Renamed.md");
    expect(index?.files.find((f) => f.id === "f-b")?.parentId).toBe("sub-1");
    expect(index?.files.find((f) => f.id === created.node.id)?.name).toBe("NewLocal.md");

    vaultSync.dispose();
    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("filters local: ids from cloudState, guards local: templates in vaultDocuments, and deduplicates pending counts", async () => {
    const localFile = makeLocalId();
    const localFolder = makeLocalId();
    window.history.replaceState(null, "", `/?file=${encodeURIComponent(localFile)}`);
    writeExpandedFolders("root", ["real-dir", localFolder]);

    const cloud = readLocalCloudState("root");
    expect(cloud.lastOpenFileId).toBeNull();
    expect(cloud.expandedFolders).toEqual(["real-dir"]);

    // vaultDocuments.readTemplates must never fetch local: folder or local: file IDs over HTTP.
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(["root"], makeNode("root", "Vault", "folder"));
    queryClient.setQueryData(childrenKey("root"), [makeNode(localFolder, "Templates", "folder")]);
    // Unloaded local Templates folder -> no HTTP call.
    expect(await readTemplates(queryClient)).toEqual([]);

    // Loaded local Templates folder with uncached local note -> no HTTP call.
    queryClient.setQueryData(childrenKey(localFolder), [
      makeNode(localFile, "Daily.md", "markdown"),
    ]);
    expect(await readTemplates(queryClient)).toEqual([]);

    // Deduplicated total pending count: local create_file in BOTH ops and syncStates counts once.
    const now = Date.now();
    const createOp: PendingOp = {
      opId: "op-1",
      kind: "create_file",
      targetId: localFile,
      targetName: "Draft.md",
      parentId: "root",
      name: "Draft.md",
      initialContent: "",
      createdAt: now,
      updatedAt: now,
    };
    const count = countTotalPendingSync(
      [{ op: createOp, state: { status: "pending" } }],
      new Map([
        [localFile, { status: "pending" }],
        ["real-1", { status: "pending" }],
        ["real-2", { status: "synced" }],
      ]),
    );
    expect(count).toBe(2); // op-1 (localFile deduplicated) + real-1
  });

  it("adopts existing remote file when openExistingOnConflict note is untouched, hydrates across reload, discards create_file, cancels on resetAll, and guards DriveChanges", async () => {
    // 1. Untouched openExistingOnConflict adopts remote file across reload via hydrate(true).
    setOnline(false);
    const h1 = makeHarness();
    h1.queryClient.setQueryData(childrenKey("root"), []);
    await writeCachedFolder("root", []);
    const untouched = await h1.opsQueue.createFile({
      parentId: "root",
      name: "2026-11-23.md",
      initialContent: "# 2026-11-23\n\n",
      openExistingOnConflict: true,
    });
    const toDiscard = await h1.opsQueue.createFile({
      parentId: "root",
      name: "DiscardMe.md",
      initialContent: "temp",
    });
    h1.opsQueue.dispose();
    h1.syncQueue.dispose();

    // Simulate reload: fresh OpsQueue hydrates persisted db.ops.
    const h2 = makeHarness();
    h2.queryClient.setQueryData(childrenKey("root"), [untouched.node, toDiscard.node]);
    await h2.opsQueue.hydrate(false);
    expect(h2.opsQueue.getSnapshot().pendingCount).toBe(2);

    // Discard create_file removes it cleanly.
    await h2.opsQueue.discardOp(toDiscard.opId!);
    expect(findNode(h2.queryClient, toDiscard.node.id)).toBeUndefined();
    expect(h2.opsQueue.getSnapshot().pendingCount).toBe(1);

    server.use(
      http.post("/api/folders/root/files", () =>
        HttpResponse.json({ code: "name_exists", message: "Exists" }, { status: 409 }),
      ),
      http.get("/api/folders/root/children", () =>
        HttpResponse.json({ nodes: [makeNode("real-existing", "2026-11-23.md", "markdown")] }),
      ),
    );
    setOnline(true);
    await h2.opsQueue.flushAll();
    expect(await readAllPendingOps()).toEqual([]);
    expect(findNode(h2.queryClient, "real-existing")?.name).toBe("2026-11-23.md");

    // 2. resetAll() cancels in-flight flush commit.
    setOnline(false);
    const inFlightNote = await h2.opsQueue.createFile({ parentId: "root", name: "Race.md" });
    const gate = deferred<void>();
    server.use(
      http.post("/api/folders/root/files", async () => {
        await gate.promise;
        return HttpResponse.json(makeNode("late-real", "Race.md", "markdown"), {
          status: 201,
          headers: { ETag: '"e-late"' },
        });
      }),
    );
    setOnline(true);
    const flushP = h2.opsQueue.flushAll();
    await vi.waitFor(() => {
      expect(h2.opsQueue.getSnapshot().ops[0]?.state.status).toBe("syncing");
    });
    h2.opsQueue.resetAll();
    gate.resolve();
    await flushP;
    expect(findNode(h2.queryClient, "late-real")).toBeUndefined();
    expect(findNode(h2.queryClient, inFlightNote.node.id)).toBeDefined();

    // 3. DriveChanges never fetches content for local: openFileId.
    const changes = new DriveChanges(h2.queryClient);
    const localOpen = makeLocalId();
    changes.setOpenFileId(localOpen);
    server.use(
      http.get("/api/changes/start-token", () => HttpResponse.json({ startPageToken: "tok-1" })),
      http.get("/api/changes", () =>
        HttpResponse.json({
          nextPageToken: "tok-2",
          hasMore: false,
          changes: [
            {
              fileId: localOpen,
              removed: false,
              time: MODIFIED,
              node: makeNode(localOpen, "Local.md", "markdown"),
              parentIds: ["root"],
            },
          ],
        }),
      ),
    );
    await changes.poll(); // gets start token
    await changes.poll(); // reads change mentioning localOpen without calling /api/files/local:.../content
    expect(changes.getSnapshot().external).toBeNull();

    changes.dispose();
    h2.opsQueue.dispose();
    h2.syncQueue.dispose();
  });

  it("seeds uncached destination folder offline with stale timestamp and re-projects after cold reload", async () => {
    const h1 = makeHarness();
    const rootNode = makeNode("root", "Vault", "folder");
    const destFolder = makeNode("dir-uncached", "Archive", "folder");
    const doc = makeNode("doc-1", "note.md", "markdown");
    h1.queryClient.setQueryData(["root"], rootNode);
    h1.queryClient.setQueryData(childrenKey("root"), [destFolder, doc]);
    await writeCachedFolder("root", [destFolder, doc]);

    setOnline(false);
    await h1.opsQueue.moveNode({ id: "doc-1", kind: "markdown", toParentId: "dir-uncached" });

    // Destination folder was seeded in memory with a stale timestamp, never written partially to Dexie.
    expect(h1.queryClient.getQueryData<DriveNode[]>(childrenKey("dir-uncached"))).toEqual([
      expect.objectContaining({ id: "doc-1", name: "note.md" }),
    ]);
    expect(h1.queryClient.getQueryState(childrenKey("dir-uncached"))?.dataUpdatedAt).toBe(
      CACHE_STALE_TIMESTAMP,
    );
    const cachedFolders = await readAllCachedFolders();
    expect(cachedFolders.some((f) => f.folderId === "dir-uncached")).toBe(false);

    // Cold reload offline: hydrateQueryClient + applyPendingOverlaysToCache restores the moved node.
    h1.opsQueue.dispose();
    h1.syncQueue.dispose();
    const h2 = makeHarness();
    await h2.opsQueue.hydrate(false);
    await hydrateQueryClient(h2.queryClient, null, { preserveOnUnauthenticated: true });
    h2.opsQueue.applyPendingOverlaysToCache();

    expect(h2.queryClient.getQueryData<DriveNode[]>(childrenKey("dir-uncached"))).toEqual([
      expect.objectContaining({ id: "doc-1", name: "note.md" }),
    ]);
    expect(h2.queryClient.getQueryState(childrenKey("dir-uncached"))?.dataUpdatedAt).toBe(
      CACHE_STALE_TIMESTAMP,
    );

    h2.opsQueue.dispose();
    h2.syncQueue.dispose();
  });

  it("persists vaultIndex updates only on server-confirmed renames, moves, and deletes (online and flushed)", async () => {
    await clearLocalCache();
    await writeCachedSession("owner@example.com");

    const initialIndex: VaultIndex = {
      rootId: "root",
      folders: [
        { id: "f-notes", name: "Notes", parentId: "root", modifiedTime: MODIFIED },
        { id: "f-sub", name: "Sub", parentId: "f-notes", modifiedTime: MODIFIED },
        { id: "f-archive", name: "Archive", parentId: "root", modifiedTime: MODIFIED },
        { id: "f-trash", name: "TrashMe", parentId: "root", modifiedTime: MODIFIED },
        { id: "f-trash-child", name: "Nested", parentId: "f-trash", modifiedTime: MODIFIED },
      ],
      files: [
        { id: "n-1", name: "One.md", parentId: "f-notes", modifiedTime: MODIFIED },
        { id: "n-2", name: "Two.md", parentId: "f-archive", modifiedTime: MODIFIED },
        { id: "n-in-trash", name: "Gone.md", parentId: "f-trash-child", modifiedTime: MODIFIED },
      ],
      images: [
        {
          id: "img-in-trash",
          name: "pic.png",
          parentId: "f-trash-child",
          modifiedTime: MODIFIED,
        },
      ],
      truncated: false,
    };

    const h = makeHarness();
    await writeCachedVaultIndex(initialIndex);
    h.queryClient.setQueryData(VAULT_INDEX_KEY, initialIndex);
    h.queryClient.setQueryData(childrenKey("root"), [
      makeNode("f-notes", "Notes", "folder"),
      makeNode("f-archive", "Archive", "folder"),
      makeNode("f-trash", "TrashMe", "folder"),
    ]);
    h.queryClient.setQueryData(childrenKey("f-notes"), [
      makeNode("n-1", "One.md", "markdown"),
      makeNode("f-sub", "Sub", "folder"),
    ]);
    h.queryClient.setQueryData(childrenKey("f-archive"), [makeNode("n-2", "Two.md", "markdown")]);
    await writeCachedFolder("root", [
      makeNode("f-notes", "Notes", "folder"),
      makeNode("f-archive", "Archive", "folder"),
      makeNode("f-trash", "TrashMe", "folder"),
    ]);
    await writeCachedFolder("f-notes", [
      makeNode("n-1", "One.md", "markdown"),
      makeNode("f-sub", "Sub", "folder"),
    ]);
    await writeCachedFolder("f-archive", [makeNode("n-2", "Two.md", "markdown")]);

    server.use(
      http.patch("/api/files/:id", async ({ params, request }) => {
        const body = (await request.json()) as { name?: string; parentId?: string };
        const id = String(params.id);
        return HttpResponse.json(
          makeNode(id, body.name ?? (id === "n-1" ? "OneRenamed.md" : "Two.md"), "markdown"),
          { headers: { ETag: '"e-next"' } },
        );
      }),
      http.patch("/api/folders/:id", async ({ params, request }) => {
        const body = (await request.json()) as { name?: string; parentId?: string };
        const id = String(params.id);
        return HttpResponse.json(
          makeNode(id, body.name ?? (id === "f-sub" ? "Sub" : "Journal"), "folder"),
        );
      }),
      http.delete("/api/files/:id", () => new HttpResponse(null, { status: 204 })),
      http.delete("/api/folders/:id", () => new HttpResponse(null, { status: 204 })),
    );

    // 1. Online server-confirmed operations persist directly to meta["vaultIndex"].
    await h.opsQueue.renameFile("n-1", "OneRenamed.md");
    await h.opsQueue.renameFolder("f-notes", "Journal");
    await h.opsQueue.moveFile("n-1", "f-archive", "f-notes");
    await h.opsQueue.moveFolder("f-sub", "f-archive", "f-notes");
    await h.opsQueue.deleteFile("n-2", "f-archive");
    await h.opsQueue.deleteFolder("f-trash", "root");

    await vi.waitFor(async () => {
      const persisted = await readCachedVaultIndex();
      expect(persisted?.files).toEqual([
        { id: "n-1", name: "OneRenamed.md", parentId: "f-archive", modifiedTime: MODIFIED },
      ]);
      expect(persisted?.folders.map((f) => `${f.id}:${f.name}@${f.parentId}`)).toEqual([
        "f-notes:Journal@root",
        "f-sub:Sub@f-archive",
        "f-archive:Archive@root",
      ]);
      expect(persisted?.images).toEqual([]);
    });

    // 2. Queued (offline) operations MUST NOT touch the persisted meta["vaultIndex"].
    const rawBeforeOffline = await readCachedVaultIndex();
    setOnline(false);
    const queuedRename = await h.opsQueue.renameFolder("f-notes", "OfflineJournal");
    const queuedFileRename = await h.opsQueue.renameFile("n-1", "OfflineOne.md");
    const queuedMove = await h.opsQueue.moveFile("n-1", "f-notes", "f-archive");
    const queuedFolderMove = await h.opsQueue.moveFolder("f-sub", "f-notes", "f-archive");
    const queuedDelete = await h.opsQueue.deleteFolder("f-archive", "root");

    expect(queuedRename.status).toBe("queued");
    expect(queuedFileRename.status).toBe("queued");
    expect(queuedMove.status).toBe("queued");
    expect(queuedFolderMove.status).toBe("queued");
    expect(queuedDelete.status).toBe("queued");
    expect(await readCachedVaultIndex()).toEqual(rawBeforeOffline);

    // Discarding a queued op also leaves the persisted index at the raw server state.
    await h.opsQueue.discardOp(queuedDelete.opId!);
    expect(await readCachedVaultIndex()).toEqual(rawBeforeOffline);

    // 3. Re-queue delete_folder (with onlyIfEmpty failing with folder_not_empty) + delete_file
    // and flush: confirmed ops update persisted vaultIndex, while folder_not_empty does not.
    const queuedEmptyDelete = await h.opsQueue.deleteFolder("f-archive", "root", undefined, {
      onlyIfEmpty: true,
    });
    const queuedFileDelete = await h.opsQueue.deleteFile("n-1", "f-notes");
    expect(queuedEmptyDelete.status).toBe("queued");
    expect(queuedFileDelete.status).toBe("queued");
    expect(await readCachedVaultIndex()).toEqual(rawBeforeOffline);

    server.use(
      http.get("/api/folders/f-archive/children", () =>
        HttpResponse.json({ nodes: [makeNode("remote-child", "StillHere.md", "markdown")] }),
      ),
    );

    setOnline(true);
    await h.opsQueue.flushAll();

    const persistedAfterFlush = await readCachedVaultIndex();
    expect(persistedAfterFlush?.folders.map((f) => `${f.id}:${f.name}@${f.parentId}`)).toEqual([
      "f-notes:OfflineJournal@root",
      "f-sub:Sub@f-notes",
      "f-archive:Archive@root",
    ]);
    expect(persistedAfterFlush?.files).toEqual([]);

    // 4. Queued delete_folder that succeeds on flush removes the folder and its subtree.
    setOnline(false);
    await h.opsQueue.deleteFolder("f-notes", "root");
    expect(await readCachedVaultIndex()).toEqual(persistedAfterFlush);

    setOnline(true);
    await h.opsQueue.flushAll();
    const persistedAfterFolderDelete = await readCachedVaultIndex();
    expect(persistedAfterFolderDelete?.folders.map((f) => f.id)).toEqual(["f-archive"]);

    h.opsQueue.dispose();
    h.syncQueue.dispose();
  });

  it("remaps note IDs when a move returns a different ID and rewrites queued follow-up ops", async () => {
    setOnline(false);
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    const doc = makeNode("s3-a", "Note.md", "markdown");
    const dest = makeNode("dir-dest", "Archive", "folder");
    queryClient.setQueryData(childrenKey("root"), [doc, dest]);
    queryClient.setQueryData(childrenKey("dir-dest"), []);
    await writeCachedFolder("root", [doc, dest]);
    await writeCachedFolder("dir-dest", []);

    const remaps: Array<{ localId: string; realId: string }> = [];
    opsQueue.onIdRemapped((ev) => {
      remaps.push({ localId: ev.localId, realId: ev.realId });
    });

    window.history.replaceState(null, "", "/?file=s3-a");
    setNoteLocked("s3-a", true);
    const lockDuringOpenEvent: Array<{ id: string | null; locked: boolean }> = [];
    const unsubOpen = subscribeOpenDocument(() => {
      const id = getOpenFileId();
      lockDuringOpenEvent.push({ id, locked: id !== null && isNoteLocked(id) });
    });

    // Queue an unsaved edit, an offline move, and a follow-up rename on the same note.
    syncQueue.enqueueSave("s3-a", "# Unsaved body", '"etag-1"', "# Old");
    await vi.waitFor(async () => {
      expect((await readPendingWrite("s3-a"))?.text).toBe("# Unsaved body");
    });
    await opsQueue.moveFile("s3-a", "dir-dest", "root");
    await opsQueue.renameFile("s3-a", "Renamed.md");

    const patches: Array<{ id: string; body: Record<string, unknown> }> = [];
    const stored: Array<{ id: string; text: string }> = [];
    server.use(
      http.put("/api/files/:id/content", async ({ params, request }) => {
        const id = String(params.id);
        // Only the last path takes the edit, so it has to follow the note through both.
        if (id !== "s3-c") {
          return HttpResponse.json({ code: "unavailable", message: "Busy" }, { status: 503 });
        }
        stored.push({ id, text: await request.text() });
        return new HttpResponse(null, { status: 204, headers: { ETag: '"etag-2"' } });
      }),
      http.patch("/api/files/:id", async ({ params, request }) => {
        const id = String(params.id);
        const body = (await request.json()) as Record<string, unknown>;
        patches.push({ id, body });
        if (id === "s3-a" && body.parentId === "dir-dest") {
          return HttpResponse.json(makeNode("s3-b", "Note.md", "markdown"), {
            headers: { ETag: '"etag-1"' },
          });
        }
        if (id === "s3-b" && body.name === "Renamed.md") {
          return HttpResponse.json(makeNode("s3-c", "Renamed.md", "markdown"), {
            headers: { ETag: '"etag-1"' },
          });
        }
        return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
      }),
    );

    setOnline(true);
    await opsQueue.flushAll();

    expect(patches).toEqual([
      { id: "s3-a", body: { parentId: "dir-dest" } },
      { id: "s3-b", body: { name: "Renamed.md" } },
    ]);
    expect(remaps).toEqual([
      { localId: "s3-a", realId: "s3-b" },
      { localId: "s3-b", realId: "s3-c" },
    ]);
    expect(lockDuringOpenEvent).toEqual([
      { id: "s3-b", locked: true },
      { id: "s3-c", locked: true },
    ]);
    expect(isNoteLocked("s3-a")).toBe(false);
    expect(isNoteLocked("s3-b")).toBe(false);
    expect(isNoteLocked("s3-c")).toBe(true);
    await vi.waitFor(() => expect(syncQueue.getFileState("s3-c").status).toBe("synced"));
    expect(stored).toEqual([{ id: "s3-c", text: "# Unsaved body" }]);
    expect(await readAllPendingWrites()).toEqual([]);

    unsubOpen();
    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("saves an edit typed during an upload under the new path when the note is renamed", async () => {
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    queryClient.setQueryData(childrenKey("root"), [makeNode("s3:a.md", "a.md", "markdown")]);
    const firstPut = deferred<void>();
    const puts: Array<{ id: string; text: string; ifMatch: string | null }> = [];
    server.use(
      http.put("/api/files/:id/content", async ({ params, request }) => {
        const id = String(params.id);
        puts.push({ id, text: await request.text(), ifMatch: request.headers.get("If-Match") });
        if (puts.length === 1) {
          await firstPut.promise;
        } else if (id === "s3:a.md") {
          return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
        }
        return new HttpResponse(null, { status: 204, headers: { ETag: `"put-${puts.length}"` } });
      }),
      http.patch("/api/files/:id", () =>
        HttpResponse.json(makeNode("s3:b.md", "b.md", "markdown"), {
          headers: { ETag: '"put-1"' },
        }),
      ),
    );

    syncQueue.enqueueSave("s3:a.md", "one", '"etag-1"', "zero");
    await vi.waitFor(() => expect(puts).toHaveLength(1));
    syncQueue.enqueueSave("s3:a.md", "two", '"etag-1"', "zero");
    await vi.waitFor(async () => {
      expect((await readPendingWrite("s3:a.md"))?.text).toBe("two");
    });
    const renamed = opsQueue.renameFile("s3:a.md", "b.md", "a.md");
    firstPut.resolve();
    await renamed;

    await vi.waitFor(() => expect(syncQueue.getFileState("s3:b.md").status).toBe("synced"));
    expect(syncQueue.getFileState("s3:a.md").status).toBe("idle");
    expect(puts.slice(1)).toEqual([{ id: "s3:b.md", text: "two", ifMatch: '"put-1"' }]);
    expect(await readPendingWrite("s3:a.md")).toBeUndefined();
    expect(await readPendingWrite("s3:b.md")).toBeUndefined();
    opsQueue.dispose();
    syncQueue.dispose();
  });

  it.each(["rename", "queued rename", "move", "queued move"])(
    "stores an edit made at any moment while the answer to a %s gives the note a new path",
    async (kind) => {
      const { queryClient, syncQueue, opsQueue } = makeHarness();
      const isRename = kind.endsWith("rename");
      const isQueued = kind.startsWith("queued");
      queryClient.setQueryData(childrenKey("root"), [
        makeNode("s3:dir", "dir", "folder"),
        makeNode("s3:a.md", "a.md", "markdown"),
      ]);
      const vault = { id: "s3:a.md", text: "0", version: 1 };
      const etag = () => `"v${vault.version}"`;
      const refused: string[] = [];
      let answered = deferred<void>();
      server.use(
        http.put("/api/files/:id/content", async ({ params, request }) => {
          if (params.id !== vault.id) {
            refused.push(String(params.id));
            return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
          }
          if (request.headers.get("If-Match") !== etag()) {
            return HttpResponse.json({ code: "conflict", message: "Conflict" }, { status: 412 });
          }
          vault.text = await request.text();
          vault.version += 1;
          return new HttpResponse(null, { status: 204, headers: { ETag: etag() } });
        }),
        http.get("/api/files/:id/content", () => contentResponse(vault.text, etag())),
        http.patch("/api/files/:id", async ({ request }) => {
          const { name, parentId } = (await request.json()) as { name?: string; parentId?: string };
          vault.id = name === undefined ? `s3:${parentId}/a.md` : `s3:${name}`;
          vault.version += 1;
          answered.resolve();
          return HttpResponse.json(makeNode(vault.id, name ?? "a.md", "markdown"), {
            headers: { ETag: etag() },
          });
        }),
      );
      let shownId = vault.id;
      opsQueue.onIdRemapped(({ realId }) => {
        shownId = realId;
      });
      const place = (round: number) =>
        isRename
          ? opsQueue.renameFile(shownId, `n${round}.md`)
          : opsQueue.moveNode({
              id: shownId,
              name: "a.md",
              kind: "markdown",
              toParentId: `dir${round}`,
            });

      for (let turns = 0; turns < 40; turns += 1) {
        answered = deferred();
        const { text, version } = vault;
        if (isQueued) {
          setOnline(false);
          await place(turns);
          setOnline(true);
        }
        const placed = isQueued ? opsQueue.flushAll() : place(turns);
        await answered.promise;
        for (let turn = 0; turn < turns; turn += 1) {
          await nextTurn();
        }
        syncQueue.enqueueSave(shownId, `${text}+`, `"v${version}"`, text, { knownText: text });
        await placed;
        await settled();
        expect({ turns, refused, text: vault.text }).toEqual({
          turns,
          refused: [],
          text: `${text}+`,
        });
        expect(await readAllPendingWrites()).toEqual([]);
      }
      opsQueue.dispose();
      syncQueue.dispose();
    },
  );

  it.each(["create", "queued create", "rename"])(
    "saves edits to a note that takes a deleted note's path by a %s",
    async (how) => {
      const { queryClient, syncQueue, opsQueue } = makeHarness();
      const deleted = makeNode("s3:x.md", "x.md", "markdown");
      const other = makeNode("s3:y.md", "y.md", "markdown");
      queryClient.setQueryData(childrenKey("root"), [deleted, other]);
      const puts: Array<{ id: string; text: string }> = [];
      server.use(
        http.delete("/api/files/:id", () => new HttpResponse(null, { status: 204 })),
        http.post("/api/folders/root/files", () =>
          HttpResponse.json(deleted, { status: 201, headers: { ETag: '"new-1"' } }),
        ),
        http.patch("/api/files/:id", () =>
          HttpResponse.json(deleted, { headers: { ETag: '"new-1"' } }),
        ),
        http.put("/api/files/:id/content", async ({ params, request }) => {
          puts.push({ id: String(params.id), text: await request.text() });
          return new HttpResponse(null, { status: 204, headers: { ETag: '"new-2"' } });
        }),
      );

      await opsQueue.deleteFile(deleted.id, "root", deleted);
      await opsQueue.flushAll();
      if (how === "rename") {
        await opsQueue.renameFile(other.id, "x.md", "y.md");
      } else {
        setOnline(how === "create");
        await opsQueue.createFile({ parentId: "root", name: "x.md", initialContent: "" });
        setOnline(true);
        await opsQueue.flushAll();
      }
      syncQueue.enqueueSave(deleted.id, "typed", '"new-1"', "");

      await vi.waitFor(() => expect(puts).toEqual([{ id: "s3:x.md", text: "typed" }]));
      opsQueue.dispose();
      syncQueue.dispose();
    },
  );

  it("clears locked notes when a file or folder is deleted", async () => {
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    const keep = makeNode("s3:keep.md", "keep.md", "markdown");
    const doomed = makeNode("s3:doomed.md", "doomed.md", "markdown");
    const folder = makeNode("s3:proj", "Projects", "folder");
    const nested = makeNode("s3:proj/nested.md", "nested.md", "markdown");
    queryClient.setQueryData(childrenKey("root"), [keep, doomed, folder]);
    queryClient.setQueryData(childrenKey("s3:proj"), [nested]);

    setNoteLocked("s3:keep.md", true);
    setNoteLocked("s3:doomed.md", true);
    setNoteLocked("s3:proj/nested.md", true);

    server.use(
      http.delete("/api/files/:id", () => new HttpResponse(null, { status: 204 })),
      http.delete("/api/folders/:id", () => new HttpResponse(null, { status: 204 })),
    );

    await opsQueue.deleteFile("s3:doomed.md", "root", doomed);
    expect(isNoteLocked("s3:doomed.md")).toBe(false);
    expect(isNoteLocked("s3:keep.md")).toBe(true);
    expect(isNoteLocked("s3:proj/nested.md")).toBe(true);

    await opsQueue.deleteFolder("s3:proj", "root", folder);
    expect(isNoteLocked("s3:proj/nested.md")).toBe(false);
    expect(isNoteLocked("s3:keep.md")).toBe(true);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("persists the S3 folder cursor after exhausted transient retries and resumes on opsQueue replay without hitting 409", async () => {
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    const folder = makeNode("s3-dir-old", "Projects", "folder");
    queryClient.setQueryData(childrenKey("root"), [folder]);
    await writeCachedFolder("root", [folder]);

    const seenCursors: Array<string | null> = [];
    let planCreated = false;
    let c0FailuresRemaining = 4; // 1 initial attempt + 3 in-memory retries

    server.use(
      http.patch("/api/folders/s3-dir-old", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        seenCursors.push(cursor);
        if (cursor === null) {
          if (planCreated) {
            // Simulates S3 409 collision when destination marker already exists from plan step.
            return HttpResponse.json(
              { code: "name_exists", message: "Already exists" },
              { status: 409 },
            );
          }
          planCreated = true;
          return HttpResponse.json({ cursor: "c0", processed: 0 }, { status: 202 });
        }
        if (cursor === "c0" && c0FailuresRemaining > 0) {
          c0FailuresRemaining -= 1;
          return HttpResponse.json(
            { code: "upstream_error", message: "transient" },
            { status: 502 },
          );
        }
        if (cursor === "c0") {
          return HttpResponse.json({ cursor: "c1", processed: 10 }, { status: 202 });
        }
        expect(cursor).toBe("c1");
        return HttpResponse.json(makeNode("s3-dir-old", "Renamed", "folder"), { status: 200 });
      }),
    );

    const queued = await opsQueue.renameFolder("s3-dir-old", "Renamed", "Projects");
    expect(queued.status).toBe("queued");

    const stored = await readAllPendingOps();
    expect(stored).toHaveLength(1);
    expect(stored[0]?.kind === "rename_folder" && stored[0].cursor).toBe("c0");

    // Replay resumes from cursor "c0" rather than repeating the cursor-less plan step.
    await opsQueue.flushAll({ force: true });

    expect(await readAllPendingOps()).toEqual([]);
    expect(seenCursors).toEqual([null, "c0", "c0", "c0", "c0", "c0", "c1"]);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("remaps the folder's own ID and all descendants across caches, Dexie, expanded state, open note, and recents on S3 folder rename and move", async () => {
    await clearLocalCache();
    await writeCachedSession("owner@example.com");
    const remappedEvents: IdRemapEvent[] = [];
    const { queryClient, syncQueue, opsQueue } = makeHarness({
      onIdRemapped: (ev) => remappedEvents.push(ev),
    });
    opsQueue.setBackend("s3");

    const proj = makeNode("s3:proj", "Projects", "folder");
    const dest = makeNode("s3:dest", "Dest", "folder");
    const sub = makeNode("s3:proj/sub", "Sub", "folder");
    const note = makeNode("s3:proj/sub/note.md", "note.md", "markdown");

    const initialIndex: VaultIndex = {
      rootId: "root",
      truncated: false,
      folders: [
        { id: "s3:proj", name: "Projects", parentId: "root", modifiedTime: MODIFIED },
        { id: "s3:dest", name: "Dest", parentId: "root", modifiedTime: MODIFIED },
        { id: "s3:proj/sub", name: "Sub", parentId: "s3:proj", modifiedTime: MODIFIED },
      ],
      files: [
        {
          id: "s3:proj/sub/note.md",
          name: "note.md",
          parentId: "s3:proj/sub",
          modifiedTime: MODIFIED,
        },
      ],
    };

    queryClient.setQueryData(childrenKey("root"), [proj, dest]);
    queryClient.setQueryData(childrenKey("s3:proj"), [sub]);
    queryClient.setQueryData(childrenKey("s3:proj/sub"), [note]);
    queryClient.setQueryData(childrenKey("s3:dest"), []);
    queryClient.setQueryData(["files", "s3:proj/sub/note.md", "content"], {
      text: "# Body",
      revision: "rev-1",
    });
    queryClient.setQueryData(VAULT_INDEX_KEY, initialIndex);

    await writeCachedFolder("root", [proj, dest]);
    await writeCachedFolder("s3:proj", [sub]);
    await writeCachedFolder("s3:proj/sub", [note]);
    await writeCachedFolder("s3:dest", []);
    await writeCachedFile("s3:proj/sub/note.md", "# Body", "rev-1");
    await writeCachedVaultIndex(initialIndex);

    writeExpandedFolders("root", ["s3:proj", "s3:proj/sub"]);
    window.history.replaceState(null, "", "/?file=s3%3Aproj%2Fsub%2Fnote.md");
    rememberLastOpenFile("s3:proj/sub/note.md");
    recordRecentFile("s3:proj/sub/note.md");
    setNoteLocked("s3:proj/sub/note.md", true);
    const lockDuringOpenEvent: Array<{ id: string | null; locked: boolean }> = [];
    const unsubOpen = subscribeOpenDocument(() => {
      const id = getOpenFileId();
      lockDuringOpenEvent.push({ id, locked: id !== null && isNoteLocked(id) });
    });

    // 1. S3 folder rename returning a new folder ID and refreshed index.
    const renamedIndex: VaultIndex = {
      rootId: "root",
      truncated: false,
      folders: [
        { id: "s3:archive", name: "Archive", parentId: "root", modifiedTime: MODIFIED },
        { id: "s3:dest", name: "Dest", parentId: "root", modifiedTime: MODIFIED },
        { id: "s3:archive/sub", name: "Sub", parentId: "s3:archive", modifiedTime: MODIFIED },
      ],
      files: [
        {
          id: "s3:archive/sub/note.md",
          name: "note.md",
          parentId: "s3:archive/sub",
          modifiedTime: MODIFIED,
        },
      ],
    };

    let currentIndex = renamedIndex;
    server.use(
      http.patch("/api/folders/s3%3Aproj", () =>
        HttpResponse.json(makeNode("s3:archive", "Archive", "folder"), { status: 200 }),
      ),
      http.get("/api/vault/index", () => HttpResponse.json(currentIndex)),
    );

    const renameRes = await opsQueue.renameFolder("s3:proj", "Archive", "Projects");
    expect(renameRes.status).toBe("synced");
    expect(renameRes.node.id).toBe("s3:archive");

    expect(queryClient.getQueryData<DriveNode[]>(childrenKey("root"))?.map((n) => n.id)).toEqual([
      "s3:archive",
      "s3:dest",
    ]);
    expect(queryClient.getQueryData(childrenKey("s3:proj"))).toBeUndefined();
    expect(
      queryClient.getQueryData<DriveNode[]>(childrenKey("s3:archive"))?.map((n) => n.id),
    ).toEqual(["s3:archive/sub"]);
    expect(
      queryClient.getQueryData<DriveNode[]>(childrenKey("s3:archive/sub"))?.map((n) => n.id),
    ).toEqual(["s3:archive/sub/note.md"]);
    expect(queryClient.getQueryData(["files", "s3:archive/sub/note.md", "content"])).toEqual({
      text: "# Body",
      revision: "rev-1",
    });
    expect(readExpandedFolders("root")).toEqual(["s3:archive", "s3:archive/sub"]);
    expect(getOpenFileId()).toBe("s3:archive/sub/note.md");
    expect(readLastOpenFile()).toBe("s3:archive/sub/note.md");
    expect(getRecentFileIds()).toContain("s3:archive/sub/note.md");
    expect(getRecentFileIds()).not.toContain("s3:proj/sub/note.md");
    expect(isNoteLocked("s3:archive/sub/note.md")).toBe(true);
    expect(isNoteLocked("s3:proj/sub/note.md")).toBe(false);
    expect((await readCachedFile("s3:archive/sub/note.md"))?.text).toBe("# Body");
    expect(await readCachedFile("s3:proj/sub/note.md")).toBeUndefined();
    const dbFoldersAfterRename = new Map(
      (await readAllCachedFolders()).map((f) => [f.folderId, f.nodes]),
    );
    expect(dbFoldersAfterRename.has("s3:proj")).toBe(false);
    expect(dbFoldersAfterRename.get("s3:archive")?.map((n) => n.id)).toEqual(["s3:archive/sub"]);
    expect(dbFoldersAfterRename.get("s3:archive/sub")?.map((n) => n.id)).toEqual([
      "s3:archive/sub/note.md",
    ]);
    expect(remappedEvents.map((e) => [e.localId, e.realId])).toEqual([
      ["s3:proj", "s3:archive"],
      ["s3:proj/sub", "s3:archive/sub"],
      ["s3:proj/sub/note.md", "s3:archive/sub/note.md"],
    ]);

    // 2. S3 folder move into Dest returning new IDs.
    const movedIndex: VaultIndex = {
      rootId: "root",
      truncated: false,
      folders: [
        { id: "s3:dest", name: "Dest", parentId: "root", modifiedTime: MODIFIED },
        { id: "s3:dest/archive", name: "Archive", parentId: "s3:dest", modifiedTime: MODIFIED },
        {
          id: "s3:dest/archive/sub",
          name: "Sub",
          parentId: "s3:dest/archive",
          modifiedTime: MODIFIED,
        },
      ],
      files: [
        {
          id: "s3:dest/archive/sub/note.md",
          name: "note.md",
          parentId: "s3:dest/archive/sub",
          modifiedTime: MODIFIED,
        },
      ],
    };
    currentIndex = movedIndex;
    server.use(
      http.patch("/api/folders/s3%3Aarchive", () =>
        HttpResponse.json(makeNode("s3:dest/archive", "Archive", "folder"), { status: 200 }),
      ),
    );

    const moveRes = await opsQueue.moveFolder("s3:archive", "s3:dest", "root");
    expect(moveRes.status).toBe("synced");
    expect(moveRes.node.id).toBe("s3:dest/archive");
    expect(queryClient.getQueryData<DriveNode[]>(childrenKey("root"))?.map((n) => n.id)).toEqual([
      "s3:dest",
    ]);
    expect(queryClient.getQueryData<DriveNode[]>(childrenKey("s3:dest"))?.map((n) => n.id)).toEqual(
      ["s3:dest/archive"],
    );
    expect(readExpandedFolders("root")).toEqual(["s3:dest/archive", "s3:dest/archive/sub"]);
    expect(getOpenFileId()).toBe("s3:dest/archive/sub/note.md");
    expect(isNoteLocked("s3:dest/archive/sub/note.md")).toBe(true);
    expect(isNoteLocked("s3:archive/sub/note.md")).toBe(false);
    expect(lockDuringOpenEvent).toEqual([
      { id: "s3:archive/sub/note.md", locked: true },
      { id: "s3:dest/archive/sub/note.md", locked: true },
    ]);
    expect((await readCachedVaultIndex())?.files.map((f) => f.id)).toEqual([
      "s3:dest/archive/sub/note.md",
    ]);

    unsubOpen();
    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("refuses S3 folder rename/move when offline or when a descendant has pending local edits or ops", async () => {
    await clearLocalCache();
    await writeCachedSession("owner@example.com");
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    opsQueue.setBackend("s3");

    const proj = makeNode("s3:proj", "Projects", "folder");
    const dest = makeNode("s3:dest", "Dest", "folder");
    const note = makeNode("s3:proj/note.md", "note.md", "markdown");
    queryClient.setQueryData(childrenKey("root"), [proj, dest]);
    queryClient.setQueryData(childrenKey("s3:proj"), [note]);

    // Offline guard: refuses without queueing.
    setOnline(false);
    await expect(opsQueue.renameFolder("s3:proj", "Renamed", "Projects")).rejects.toThrow(
      FolderMutationBlockedError,
    );
    await expect(opsQueue.moveFolder("s3:proj", "s3:dest", "root")).rejects.toThrow(
      FolderMutationBlockedError,
    );
    expect(await readAllPendingOps()).toEqual([]);

    // Online with pending descendant outbox edit: refuses without network call or queueing.
    setOnline(true);
    await upsertPendingWrite("s3:proj/note.md", "# Unsynced", "rev-1");
    await expect(opsQueue.renameFolder("s3:proj", "Renamed", "Projects")).rejects.toThrow(
      FolderMutationBlockedError,
    );
    await expect(opsQueue.moveFolder("s3:proj", "s3:dest", "root")).rejects.toThrow(
      FolderMutationBlockedError,
    );
    expect(await readAllPendingOps()).toEqual([]);

    // Online with pending descendant op: refuses without network call or queueing.
    await clearVaultCache();
    const now = Date.now();
    await enqueueOrCoalesceOp({
      opId: makeOpId(),
      kind: "rename_file",
      targetId: "s3:proj/note.md",
      targetName: "renamed.md",
      name: "renamed.md",
      previousName: "note.md",
      createdAt: now,
      updatedAt: now,
    });
    await opsQueue.hydrate(false);
    await expect(opsQueue.renameFolder("s3:proj", "Renamed", "Projects")).rejects.toThrow(
      FolderMutationBlockedError,
    );
    await expect(opsQueue.moveFolder("s3:proj", "s3:dest", "root")).rejects.toThrow(
      FolderMutationBlockedError,
    );
    expect((await readAllPendingOps()).map((o) => o.kind)).toEqual(["rename_file"]);

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("remaps folder and descendant IDs when a cursor-resumed S3 folder op finishes on replay", async () => {
    await clearLocalCache();
    await writeCachedSession("owner@example.com");
    const { queryClient, syncQueue, opsQueue } = makeHarness();
    opsQueue.setBackend("s3");

    const proj = makeNode("s3:proj", "Projects", "folder");
    const note = makeNode("s3:proj/note.md", "note.md", "markdown");
    const initialIndex: VaultIndex = {
      rootId: "root",
      truncated: false,
      folders: [{ id: "s3:proj", name: "Projects", parentId: "root", modifiedTime: MODIFIED }],
      files: [
        { id: "s3:proj/note.md", name: "note.md", parentId: "s3:proj", modifiedTime: MODIFIED },
      ],
    };
    queryClient.setQueryData(childrenKey("root"), [proj]);
    queryClient.setQueryData(childrenKey("s3:proj"), [note]);
    queryClient.setQueryData(VAULT_INDEX_KEY, initialIndex);
    await writeCachedFolder("root", [proj]);
    await writeCachedFolder("s3:proj", [note]);
    await writeCachedVaultIndex(initialIndex);
    writeExpandedFolders("root", ["s3:proj"]);
    window.history.replaceState(null, "", "/?file=s3%3Aproj%2Fnote.md");

    let failuresRemaining = 4;
    server.use(
      http.patch("/api/folders/s3%3Aproj", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        if (cursor === null) {
          return HttpResponse.json({ cursor: "c0", processed: 0 }, { status: 202 });
        }
        if (failuresRemaining > 0) {
          failuresRemaining -= 1;
          return HttpResponse.json({ code: "upstream_error", message: "boom" }, { status: 502 });
        }
        return HttpResponse.json(makeNode("s3:renamed", "Renamed", "folder"), { status: 200 });
      }),
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root",
          folders: [
            { id: "s3:renamed", name: "Renamed", parentId: "root", modifiedTime: MODIFIED },
          ],
          files: [
            {
              id: "s3:renamed/note.md",
              name: "note.md",
              parentId: "s3:renamed",
              modifiedTime: MODIFIED,
            },
          ],
        }),
      ),
    );

    const queued = await opsQueue.renameFolder("s3:proj", "Renamed", "Projects");
    expect(queued.status).toBe("queued");

    await opsQueue.flushAll({ force: true });

    expect(await readAllPendingOps()).toEqual([]);
    expect(queryClient.getQueryData<DriveNode[]>(childrenKey("root"))?.map((n) => n.id)).toEqual([
      "s3:renamed",
    ]);
    expect(readExpandedFolders("root")).toEqual(["s3:renamed"]);
    expect(getOpenFileId()).toBe("s3:renamed/note.md");

    opsQueue.dispose();
    syncQueue.dispose();
  });

  it("persists the S3 folder cursor on onCursor so a reload mid-operation resumes from the saved cursor", async () => {
    await clearLocalCache();
    await writeCachedSession("owner@example.com");
    const h1 = makeHarness();
    h1.opsQueue.setBackend("s3");

    const proj = makeNode("s3:proj", "Projects", "folder");
    h1.queryClient.setQueryData(childrenKey("root"), [proj]);
    await writeCachedFolder("root", [proj]);

    const seenCursors: Array<string | null> = [];
    let releaseHungBatch!: () => void;
    let reachedBatchC1!: () => void;
    const hungBatch = new Promise<void>((resolve) => {
      releaseHungBatch = resolve;
    });
    const batchC1Reached = new Promise<void>((resolve) => {
      reachedBatchC1 = resolve;
    });

    server.use(
      http.patch("/api/folders/s3%3Aproj", async ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        seenCursors.push(cursor);
        if (cursor === null) {
          return HttpResponse.json({ cursor: "c0", processed: 0 }, { status: 202 });
        }
        if (cursor === "c0") {
          return HttpResponse.json({ cursor: "c1", processed: 10 }, { status: 202 });
        }
        if (cursor === "c1") {
          reachedBatchC1();
          await hungBatch;
          return HttpResponse.json(
            { code: "invalid_request", message: "aborted" },
            { status: 400 },
          );
        }
        return HttpResponse.json(
          { code: "invalid_request", message: "unexpected" },
          { status: 400 },
        );
      }),
    );

    // Start online rename; it advances through c0 -> c1 and then stalls on batch c1.
    const inFlight = h1.opsQueue.renameFolder("s3:proj", "Renamed", "Projects");
    await batchC1Reached;

    // Cursor "c1" must ALREADY be persisted in IndexedDB before batch c1 completes.
    const storedMidOp = await readAllPendingOps();
    expect(storedMidOp).toHaveLength(1);
    expect(storedMidOp[0]?.kind === "rename_folder" && storedMidOp[0].cursor).toBe("c1");

    // Simulate tab close / page reload by disposing harness 1 and hydrating harness 2.
    h1.opsQueue.dispose();
    h1.syncQueue.dispose();
    releaseHungBatch();
    await inFlight.catch(() => undefined);

    const resumedCursors: Array<string | null> = [];
    server.use(
      http.patch("/api/folders/s3%3Aproj", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        resumedCursors.push(cursor);
        expect(cursor).toBe("c1");
        return HttpResponse.json(makeNode("s3:renamed", "Renamed", "folder"), { status: 200 });
      }),
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root",
          folders: [
            { id: "s3:renamed", name: "Renamed", parentId: "root", modifiedTime: MODIFIED },
          ],
          files: [],
        }),
      ),
    );

    const h2 = makeHarness();
    h2.opsQueue.setBackend("s3");
    h2.queryClient.setQueryData(childrenKey("root"), [proj]);

    await h2.opsQueue.flushAll();

    expect(seenCursors).toEqual([null, "c0", "c1"]);
    expect(resumedCursors).toEqual(["c1"]);
    expect(await readAllPendingOps()).toEqual([]);
    expect(h2.queryClient.getQueryData<DriveNode[]>(childrenKey("root"))?.map((n) => n.id)).toEqual(
      ["s3:renamed"],
    );

    h2.opsQueue.dispose();
    h2.syncQueue.dispose();
  });

  it("sends the same Idempotency-Key on S3 plan and batches and queues/replays transient plan failures with the same key", async () => {
    await clearLocalCache();
    await writeCachedSession("owner@example.com");
    const h1 = makeHarness();
    h1.opsQueue.setBackend("s3");

    const proj = makeNode("s3:proj", "Projects", "folder");
    h1.queryClient.setQueryData(childrenKey("root"), [proj]);
    await writeCachedFolder("root", [proj]);

    const seen: Array<{ cursor: string | null; key: string | null }> = [];
    let failPlansRemaining = 4; // 1 initial attempt + 3 in-memory retries

    server.use(
      http.patch("/api/folders/s3%3Aproj", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        const key = request.headers.get("Idempotency-Key");
        seen.push({ cursor, key });
        if (cursor === null && failPlansRemaining > 0) {
          failPlansRemaining -= 1;
          return HttpResponse.json(
            { code: "upstream_error", message: "lost 202" },
            { status: 502 },
          );
        }
        if (cursor === null) {
          return HttpResponse.json({ cursor: "c0", processed: 0 }, { status: 202 });
        }
        return HttpResponse.json(makeNode("s3:renamed", "Renamed", "folder"), { status: 200 });
      }),
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root",
          folders: [
            { id: "s3:renamed", name: "Renamed", parentId: "root", modifiedTime: MODIFIED },
          ],
          files: [],
        }),
      ),
    );

    // Online S3 plan fails transiently -> queued with the same Idempotency-Key (not thrown).
    const res = await h1.opsQueue.renameFolder("s3:proj", "Renamed", "Projects");
    expect(res.status).toBe("queued");

    const stored = await readAllPendingOps();
    expect(stored).toHaveLength(1);
    const firstKey = seen[0]?.key;
    expect(firstKey).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(seen.every((s) => s.key === firstKey)).toBe(true);
    expect(stored[0]?.opId).toBe(firstKey);

    // Simulate reload: fresh OpsQueue replays the queued plan and batch with the EXACT same key.
    h1.opsQueue.dispose();
    h1.syncQueue.dispose();
    const h2 = makeHarness();
    h2.opsQueue.setBackend("s3");
    h2.queryClient.setQueryData(childrenKey("root"), [proj]);

    await h2.opsQueue.flushAll({ force: true });

    expect(await readAllPendingOps()).toEqual([]);
    expect(seen.length).toBeGreaterThanOrEqual(6);
    expect(seen.every((s) => s.key === firstKey)).toBe(true);
    expect(seen.slice(-2)).toEqual([
      { cursor: null, key: firstKey },
      { cursor: "c0", key: firstKey },
    ]);

    h2.opsQueue.dispose();
    h2.syncQueue.dispose();
  });

  it("persists S3 folder move and delete checkpoints on onCursor and resumes them with the same Idempotency-Key", async () => {
    await clearLocalCache();
    await writeCachedSession("owner@example.com");

    // 1. Move checkpoint persistence on onCursor
    const m1 = makeHarness();
    m1.opsQueue.setBackend("s3");
    const proj = makeNode("s3:proj", "Projects", "folder");
    const dest = makeNode("s3:dest", "Dest", "folder");
    m1.queryClient.setQueryData(childrenKey("root"), [proj, dest]);
    m1.queryClient.setQueryData(childrenKey("s3:dest"), []);
    await writeCachedFolder("root", [proj, dest]);
    await writeCachedFolder("s3:dest", []);

    const moveKeys: Array<{ cursor: string | null; key: string | null }> = [];
    let releaseMove!: () => void;
    let reachedMoveC1!: () => void;
    const hungMove = new Promise<void>((r) => {
      releaseMove = r;
    });
    const moveC1Reached = new Promise<void>((r) => {
      reachedMoveC1 = r;
    });

    server.use(
      http.patch("/api/folders/s3%3Aproj", async ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        moveKeys.push({ cursor, key: request.headers.get("Idempotency-Key") });
        if (cursor === null) {
          return HttpResponse.json({ cursor: "mc0", processed: 0 }, { status: 202 });
        }
        if (cursor === "mc0") {
          return HttpResponse.json({ cursor: "mc1", processed: 10 }, { status: 202 });
        }
        reachedMoveC1();
        await hungMove;
        return HttpResponse.json({ code: "invalid_request", message: "aborted" }, { status: 400 });
      }),
    );

    const moveInFlight = m1.opsQueue.moveFolder("s3:proj", "s3:dest", "root");
    await moveC1Reached;

    const storedMove = await readAllPendingOps();
    expect(storedMove).toHaveLength(1);
    expect(storedMove[0]?.kind === "move_folder" && storedMove[0].cursor).toBe("mc1");
    const moveKey = moveKeys[0]?.key;
    expect(moveKey).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(moveKeys.every((k) => k.key === moveKey)).toBe(true);

    m1.opsQueue.dispose();
    m1.syncQueue.dispose();
    releaseMove();
    await moveInFlight.catch(() => undefined);

    const resumedMove: Array<{ cursor: string | null; key: string | null }> = [];
    server.use(
      http.patch("/api/folders/s3%3Aproj", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        resumedMove.push({ cursor, key: request.headers.get("Idempotency-Key") });
        return HttpResponse.json(makeNode("s3:dest/proj", "Projects", "folder"), { status: 200 });
      }),
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root",
          folders: [
            { id: "s3:dest", name: "Dest", parentId: "root", modifiedTime: MODIFIED },
            { id: "s3:dest/proj", name: "Projects", parentId: "s3:dest", modifiedTime: MODIFIED },
          ],
          files: [],
        }),
      ),
    );

    const m2 = makeHarness();
    m2.opsQueue.setBackend("s3");
    m2.queryClient.setQueryData(childrenKey("root"), [proj, dest]);
    await m2.opsQueue.flushAll();
    expect(resumedMove).toEqual([{ cursor: "mc1", key: moveKey }]);
    expect(await readAllPendingOps()).toEqual([]);
    m2.opsQueue.dispose();
    m2.syncQueue.dispose();

    // 2. Delete checkpoint persistence on onCursor
    const d1 = makeHarness();
    d1.opsQueue.setBackend("s3");
    const trashDir = makeNode("s3:trashme", "TrashMe", "folder");
    d1.queryClient.setQueryData(childrenKey("root"), [trashDir]);
    await writeCachedFolder("root", [trashDir]);

    const deleteKeys: Array<{ cursor: string | null; key: string | null }> = [];
    let releaseDel!: () => void;
    let reachedDelC1!: () => void;
    const hungDel = new Promise<void>((r) => {
      releaseDel = r;
    });
    const delC1Reached = new Promise<void>((r) => {
      reachedDelC1 = r;
    });

    server.use(
      http.delete("/api/folders/s3%3Atrashme", async ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        deleteKeys.push({ cursor, key: request.headers.get("Idempotency-Key") });
        if (cursor === null) {
          return HttpResponse.json({ cursor: "dc0", processed: 0 }, { status: 202 });
        }
        if (cursor === "dc0") {
          return HttpResponse.json({ cursor: "dc1", processed: 10 }, { status: 202 });
        }
        reachedDelC1();
        await hungDel;
        return HttpResponse.json({ code: "invalid_request", message: "aborted" }, { status: 400 });
      }),
    );

    const delInFlight = d1.opsQueue.deleteFolder("s3:trashme", "root", trashDir);
    await delC1Reached;

    const storedDel = await readAllPendingOps();
    expect(storedDel).toHaveLength(1);
    expect(storedDel[0]?.kind === "delete_folder" && storedDel[0].cursor).toBe("dc1");
    const delKey = deleteKeys[0]?.key;
    expect(delKey).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(deleteKeys.every((k) => k.key === delKey)).toBe(true);

    d1.opsQueue.dispose();
    d1.syncQueue.dispose();
    releaseDel();
    await delInFlight.catch(() => undefined);

    const resumedDel: Array<{ cursor: string | null; key: string | null }> = [];
    server.use(
      http.delete("/api/folders/s3%3Atrashme", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        resumedDel.push({ cursor, key: request.headers.get("Idempotency-Key") });
        return new HttpResponse(null, { status: 204 });
      }),
    );

    const d2 = makeHarness();
    d2.opsQueue.setBackend("s3");
    d2.queryClient.setQueryData(childrenKey("root"), [trashDir]);
    await d2.opsQueue.flushAll();
    expect(resumedDel).toEqual([{ cursor: "dc1", key: delKey }]);
    expect(await readAllPendingOps()).toEqual([]);
    d2.opsQueue.dispose();
    d2.syncQueue.dispose();
  });
});

function installFakeWebLocks(): { restore: () => void; isHeld: (name: string) => boolean } {
  const queues = new Map<string, Promise<void>>();
  const held = new Set<string>();
  const fakeLocks = {
    request<T>(name: string, callback: (lock: { name: string; mode: string }) => Promise<T> | T) {
      const prev = queues.get(name) ?? Promise.resolve();
      let release!: () => void;
      const mine = new Promise<void>((r) => {
        release = r;
      });
      queues.set(name, mine);
      return prev.then(async () => {
        held.add(name);
        try {
          return await callback({ name, mode: "exclusive" });
        } finally {
          held.delete(name);
          if (queues.get(name) === mine) {
            queues.delete(name);
          }
          release();
        }
      });
    },
  };
  const original = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: fakeLocks,
  });
  return {
    isHeld: (name) => held.has(name),
    restore: () => {
      if (original !== undefined) {
        Object.defineProperty(navigator, "locks", original);
      } else {
        Reflect.deleteProperty(navigator, "locks");
      }
    },
  };
}

describe("S3 one tab per op (#145)", () => {
  it("blocks a second tab while h1 hangs and during remap before checkpoint clear, then skips the completed op", async () => {
    await clearLocalCache();
    await writeCachedSession("owner@example.com");
    const locks = installFakeWebLocks();
    const h1 = makeHarness();
    const h2 = makeHarness();
    try {
      h1.opsQueue.setBackend("s3");
      h2.opsQueue.setBackend("s3");

      const proj = makeNode("s3:proj", "Projects", "folder");
      h1.queryClient.setQueryData(childrenKey("root"), [proj]);
      h2.queryClient.setQueryData(childrenKey("root"), [proj]);
      await writeCachedFolder("root", [proj]);

      const patchCursors: Array<string | null> = [];
      const batchReached = deferred<void>();
      const releaseBatch = deferred<void>();
      const vaultIndexReached = deferred<void>();
      const releaseVaultIndex = deferred<void>();

      server.use(
        http.patch("/api/folders/s3%3Aproj", async ({ request }) => {
          const cursor = new URL(request.url).searchParams.get("cursor");
          patchCursors.push(cursor);
          if (cursor === null) {
            return HttpResponse.json({ cursor: "c0", processed: 0 }, { status: 202 });
          }
          if (patchCursors.length === 2) {
            batchReached.resolve();
            await releaseBatch.promise;
          }
          return HttpResponse.json(makeNode("s3:renamed", "Renamed", "folder"), { status: 200 });
        }),
        http.get("/api/vault/index", async () => {
          vaultIndexReached.resolve();
          await releaseVaultIndex.promise;
          return HttpResponse.json({
            rootId: "root",
            folders: [
              { id: "s3:renamed", name: "Renamed", parentId: "root", modifiedTime: MODIFIED },
            ],
            files: [],
          });
        }),
      );

      const h1Rename = h1.opsQueue.renameFolder("s3:proj", "Renamed", "Projects");
      await batchReached.promise;

      // h1 has persisted the c0 checkpoint and is hanging on its batch PATCH.
      const stored = await readAllPendingOps();
      expect(stored).toHaveLength(1);
      const lockName = `markyard-op:${stored[0]!.opId}`;
      expect(locks.isHeld(lockName)).toBe(true);
      expect(patchCursors).toEqual([null, "c0"]);

      // Start h2 draining the same IndexedDB while h1 hangs.
      const h2Flush = h2.opsQueue.flushAll({ force: true });
      await settled();

      // h2 must have sent 0 PATCH while h1 hangs.
      expect(patchCursors).toEqual([null, "c0"]);

      // Resolve h1's final 200 response: right after the response (before h1 finishes remap /
      // clears its checkpoint), h2 must still send 0 PATCH and the lock stays held by h1.
      releaseBatch.resolve();
      expect(patchCursors).toEqual([null, "c0"]);
      await vaultIndexReached.promise;
      await settled();
      expect(locks.isHeld(lockName)).toBe(true);
      expect(patchCursors).toEqual([null, "c0"]);

      // Let h1 finish remap, then wait for both tabs.
      releaseVaultIndex.resolve();
      const res = await h1Rename;
      await h2Flush;

      expect(res.status).toBe("synced");
      expect(patchCursors).toEqual([null, "c0"]);
      expect(locks.isHeld(lockName)).toBe(false);
      expect(await readAllPendingOps()).toEqual([]);
      expect(h2.opsQueue.getSnapshot().ops).toEqual([]);
    } finally {
      h1.opsQueue.dispose();
      h1.syncQueue.dispose();
      h2.opsQueue.dispose();
      h2.syncQueue.dispose();
      locks.restore();
    }
  });

  it("releases the online lock before queueing on transient failure so flushAll does not self-deadlock", async () => {
    await clearLocalCache();
    await writeCachedSession("owner@example.com");
    const locks = installFakeWebLocks();
    const h1 = makeHarness();
    try {
      h1.opsQueue.setBackend("s3");
      const proj = makeNode("s3:proj", "Projects", "folder");
      h1.queryClient.setQueryData(childrenKey("root"), [proj]);
      await writeCachedFolder("root", [proj]);

      let failBatches = 4;
      server.use(
        http.patch("/api/folders/s3%3Aproj", ({ request }) => {
          const cursor = new URL(request.url).searchParams.get("cursor");
          if (cursor === null) {
            return HttpResponse.json({ cursor: "c0", processed: 0 }, { status: 202 });
          }
          if (failBatches > 0) {
            failBatches -= 1;
            return HttpResponse.json({ code: "upstream_error", message: "boom" }, { status: 502 });
          }
          return HttpResponse.json(makeNode("s3:renamed", "Renamed", "folder"), { status: 200 });
        }),
        http.get("/api/vault/index", () =>
          HttpResponse.json({
            rootId: "root",
            folders: [
              { id: "s3:renamed", name: "Renamed", parentId: "root", modifiedTime: MODIFIED },
            ],
            files: [],
          }),
        ),
      );

      const res = await h1.opsQueue.renameFolder("s3:proj", "Renamed", "Projects");
      expect(res.status).toBe("queued");
      const stored = await readAllPendingOps();
      expect(stored).toHaveLength(1);
      expect(locks.isHeld(`markyard-op:${stored[0]!.opId}`)).toBe(false);

      await h1.opsQueue.flushAll({ force: true });
      expect(await readAllPendingOps()).toEqual([]);
    } finally {
      h1.opsQueue.dispose();
      h1.syncQueue.dispose();
      locks.restore();
    }
  });
});

describe("S3 ghost-claim release (#145)", () => {
  type Event =
    | { kind: "patch"; cursor: string | null; key: string | null; body: unknown }
    | { kind: "release"; id: string; key: string | null; body: unknown }
    | { kind: "delete"; id: string };

  const PROJ = makeNode("s3:proj", "Projects", "folder");
  const VAULT_INDEX = {
    rootId: "root",
    folders: [
      { id: "s3:renamed", name: "Renamed", parentId: "root", modifiedTime: MODIFIED },
      { id: "s3:other", name: "Other", parentId: "root", modifiedTime: MODIFIED },
      { id: "s3:archive", name: "Archive", parentId: "root", modifiedTime: MODIFIED },
    ],
    files: [],
  };

  async function setup() {
    await clearLocalCache();
    await writeCachedSession("owner@example.com");
    const h = makeHarness();
    h.opsQueue.setBackend("s3");
    const archive = makeNode("s3:archive", "Archive", "folder");
    h.queryClient.setQueryData(childrenKey("root"), [PROJ, archive]);
    await writeCachedFolder("root", [PROJ, archive]);
    return h;
  }

  function dispose(h: ReturnType<typeof makeHarness>) {
    h.opsQueue.dispose();
    h.syncQueue.dispose();
  }

  /** Records every folder request; `planReply` decides each PATCH answer. */
  function recordFolderRequests(
    events: Event[],
    planReply: (cursor: string | null, body: unknown) => Promise<Response> | Response,
    releaseStatus: () => number = () => 204,
  ) {
    server.use(
      http.patch("/api/folders/s3%3Aproj", async ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        const body = await request.json();
        events.push({ kind: "patch", cursor, key: request.headers.get("Idempotency-Key"), body });
        return planReply(cursor, body);
      }),
      http.post("/api/folders/:id/release-claim", async ({ request, params }) => {
        events.push({
          kind: "release",
          id: String(params.id),
          key: request.headers.get("Idempotency-Key"),
          body: await request.json(),
        });
        const status = releaseStatus();
        return status === 204
          ? new HttpResponse(null, { status })
          : HttpResponse.json({ code: "upstream_error", message: "boom" }, { status });
      }),
      http.delete("/api/folders/:id", ({ params }) => {
        events.push({ kind: "delete", id: String(params.id) });
        return new HttpResponse(null, { status: 204 });
      }),
      http.get("/api/vault/index", () => HttpResponse.json(VAULT_INDEX)),
    );
  }

  const lostPlan = () =>
    HttpResponse.json({ code: "upstream_error", message: "lost 202" }, { status: 502 });

  async function seedRename(name: string, sentPlan?: { name: string }): Promise<string> {
    const opId = makeOpId();
    const now = Date.now();
    await enqueueOrCoalesceOp({
      opId,
      kind: "rename_folder",
      targetId: "s3:proj",
      targetName: name,
      name,
      previousName: "Projects",
      idempotencyKey: opId,
      ...(sentPlan !== undefined ? { sentPlan: { targetId: "s3:proj", body: sentPlan } } : {}),
      createdAt: now,
      updatedAt: now,
    });
    return opId;
  }

  it("sends one release with the sent body and key before the DELETE when a delete cancels a sent rename", async () => {
    const h = await setup();
    try {
      const events: Event[] = [];
      recordFolderRequests(events, lostPlan);

      const queued = await h.opsQueue.renameFolder("s3:proj", "Renamed", "Projects");
      expect(queued.status).toBe("queued");
      const [op] = await readAllPendingOps();
      expect(op).toMatchObject({
        kind: "rename_folder",
        sentPlan: { targetId: "s3:proj", body: { name: "Renamed" } },
      });

      await h.opsQueue.deleteFolder("s3:proj", "root", PROJ);
      await h.opsQueue.flushAll({ force: true });

      const tail = events.filter((e) => e.kind !== "patch");
      expect(tail).toEqual([
        { kind: "release", id: "s3:proj", key: op!.opId, body: { name: "Renamed" } },
        { kind: "delete", id: "s3:proj" },
      ]);
      expect(await readClaimReleases()).toEqual([]);
    } finally {
      dispose(h);
    }
  });

  it("sends one release with the move body when a sent folder move is discarded", async () => {
    const h = await setup();
    try {
      const events: Event[] = [];
      recordFolderRequests(events, lostPlan);

      const queued = await h.opsQueue.moveNode({
        id: "s3:proj",
        kind: "folder",
        toParentId: "s3:archive",
        fromParentId: "root",
      });
      expect(queued.status).toBe("queued");
      const [op] = await readAllPendingOps();

      await h.opsQueue.discardOp(op!.opId);
      await h.opsQueue.flushAll({ force: true });

      expect(events.filter((e) => e.kind === "release")).toEqual([
        { kind: "release", id: "s3:proj", key: op!.opId, body: { parentId: "s3:archive" } },
      ]);
      expect(await readClaimReleases()).toEqual([]);
    } finally {
      dispose(h);
    }
  });

  it("sends no release for an op whose plan was never sent", async () => {
    const h = await setup();
    try {
      const events: Event[] = [];
      recordFolderRequests(events, lostPlan);
      const opId = await seedRename("Renamed");

      await h.opsQueue.discardOp(opId);
      await h.opsQueue.flushAll({ force: true });

      expect(events).toEqual([]);
      expect(await readClaimReleases()).toEqual([]);
    } finally {
      dispose(h);
    }
  });

  it("keeps an offline release persisted and sends it once from a reloaded queue", async () => {
    const h1 = await setup();
    const events: Event[] = [];
    recordFolderRequests(events, lostPlan);
    let opId: string;
    try {
      await h1.opsQueue.renameFolder("s3:proj", "Renamed", "Projects");
      opId = (await readAllPendingOps())[0]!.opId;
      const before = events.length;

      setOnline(false);
      await h1.opsQueue.discardOp(opId);
      await settled();

      expect(events.length).toBe(before);
      expect(await readClaimReleases()).toMatchObject([
        { opId, idempotencyKey: opId, targetId: "s3:proj", body: { name: "Renamed" } },
      ]);
    } finally {
      dispose(h1);
    }

    const h2 = makeHarness();
    try {
      h2.opsQueue.setBackend("s3");
      setOnline(true);
      await h2.opsQueue.flushAll({ force: true });

      expect(events.filter((e) => e.kind === "release")).toEqual([
        { kind: "release", id: "s3:proj", key: opId, body: { name: "Renamed" } },
      ]);
      expect(await readClaimReleases()).toEqual([]);
    } finally {
      dispose(h2);
    }
  });

  it("records a release when a sent rename is retargeted and still sends it after the new plan gets a cursor", async () => {
    const h = await setup();
    try {
      const opId = await seedRename("Renamed", { name: "Renamed" });
      const now = Date.now();
      const retarget = await enqueueOrCoalesceOp({
        opId: makeOpId(),
        kind: "rename_folder",
        targetId: "s3:proj",
        targetName: "Other",
        name: "Other",
        previousName: "Renamed",
        createdAt: now,
        updatedAt: now,
      });
      expect(retarget.claimReleases).toMatchObject([
        { opId, idempotencyKey: opId, targetId: "s3:proj", body: { name: "Renamed" } },
      ]);
      expect(retarget.activeOp).toMatchObject({ opId, name: "Other" });
      expect(retarget.activeOp).not.toHaveProperty("sentPlan");

      const events: Event[] = [];
      let releaseAttempts = 0;
      recordFolderRequests(
        events,
        (cursor) =>
          cursor === null
            ? HttpResponse.json({ cursor: "c0", processed: 0 }, { status: 202 })
            : HttpResponse.json(makeNode("s3:other", "Other", "folder"), { status: 200 }),
        () => {
          releaseAttempts += 1;
          return releaseAttempts === 1 ? 502 : 204;
        },
      );

      await h.opsQueue.flushAll({ force: true });

      const kinds = events.map((e) => (e.kind === "patch" ? `patch:${e.cursor}` : e.kind));
      expect(kinds).toEqual(["release", "patch:null", "patch:c0", "release"]);
      expect(events.filter((e) => e.kind === "release")).toEqual([
        { kind: "release", id: "s3:proj", key: opId, body: { name: "Renamed" } },
        { kind: "release", id: "s3:proj", key: opId, body: { name: "Renamed" } },
      ]);
      expect(await readClaimReleases()).toEqual([]);
      expect(await readAllPendingOps()).toEqual([]);
    } finally {
      dispose(h);
    }
  });

  it("sends a release kept after a 502 before an online rename to the same name", async () => {
    const h = await setup();
    try {
      const events: Event[] = [];
      let releaseAttempts = 0;
      let released = false;
      recordFolderRequests(
        events,
        () => {
          if (!released) {
            return events.some((e) => e.kind === "release")
              ? HttpResponse.json({ code: "name_exists", message: "taken" }, { status: 409 })
              : lostPlan();
          }
          return HttpResponse.json(makeNode("s3:renamed", "Renamed", "folder"), { status: 200 });
        },
        () => {
          releaseAttempts += 1;
          if (releaseAttempts === 1) {
            return 502;
          }
          released = true;
          return 204;
        },
      );

      const queued = await h.opsQueue.renameFolder("s3:proj", "Renamed", "Projects");
      expect(queued.status).toBe("queued");
      const [op] = await readAllPendingOps();
      await h.opsQueue.discardOp(op!.opId);
      await vi.waitFor(() => expect(releaseAttempts).toBe(1));
      await settled();
      expect(await readClaimReleases()).toHaveLength(1);
      const before = events.length;

      const res = await h.opsQueue.renameFolder("s3:proj", "Renamed", "Projects");

      expect(res.status).toBe("synced");
      const kinds = events
        .slice(before)
        .map((e) => (e.kind === "patch" ? `patch:${e.cursor}` : e.kind));
      expect(kinds).toEqual(["release", "patch:null"]);
      expect(events.at(-2)).toMatchObject({ kind: "release", body: { name: "Renamed" } });
      expect(await readClaimReleases()).toEqual([]);
    } finally {
      dispose(h);
    }
  });

  it("sends a release kept after a 502 before an online folder move to the same parent", async () => {
    const h = await setup();
    try {
      const events: Event[] = [];
      let releaseAttempts = 0;
      let released = false;
      recordFolderRequests(
        events,
        () => {
          if (!released) {
            return events.some((e) => e.kind === "release")
              ? HttpResponse.json({ code: "name_exists", message: "taken" }, { status: 409 })
              : lostPlan();
          }
          return HttpResponse.json(makeNode("s3:archive/proj", "Projects", "folder"), {
            status: 200,
          });
        },
        () => {
          releaseAttempts += 1;
          if (releaseAttempts === 1) {
            return 502;
          }
          released = true;
          return 204;
        },
      );
      const move = {
        id: "s3:proj",
        kind: "folder",
        toParentId: "s3:archive",
        fromParentId: "root",
      } as const;

      const queued = await h.opsQueue.moveNode(move);
      expect(queued.status).toBe("queued");
      const [op] = await readAllPendingOps();
      await h.opsQueue.discardOp(op!.opId);
      await vi.waitFor(() => expect(releaseAttempts).toBe(1));
      await settled();
      expect(await readClaimReleases()).toHaveLength(1);
      const before = events.length;

      const res = await h.opsQueue.moveNode(move);

      expect(res.status).toBe("synced");
      const kinds = events
        .slice(before)
        .map((e) => (e.kind === "patch" ? `patch:${e.cursor}` : e.kind));
      expect(kinds).toEqual(["release", "patch:null"]);
      expect(events.at(-2)).toMatchObject({ kind: "release", body: { parentId: "s3:archive" } });
      expect(await readClaimReleases()).toEqual([]);
    } finally {
      dispose(h);
    }
  });

  it("never releases a claim the in-flight plan obtained a cursor for after a discard", async () => {
    const h = await setup();
    try {
      const opId = await seedRename("Renamed");
      const planReached = deferred<void>();
      const releasePlan = deferred<void>();
      const events: Event[] = [];
      recordFolderRequests(events, async (cursor) => {
        if (cursor === null) {
          planReached.resolve();
          await releasePlan.promise;
          return HttpResponse.json({ cursor: "c0", processed: 0 }, { status: 202 });
        }
        return HttpResponse.json(makeNode("s3:renamed", "Renamed", "folder"), { status: 200 });
      });

      const flush = h.opsQueue.flushAll({ force: true });
      await planReached.promise;
      await h.opsQueue.discardOp(opId);
      await settled();
      expect(events.filter((e) => e.kind === "release")).toEqual([]);
      expect(await readClaimReleases()).toHaveLength(1);

      releasePlan.resolve();
      await flush;
      await h.opsQueue.flushAll({ force: true });

      expect(events.filter((e) => e.kind === "release")).toEqual([]);
      expect(await readClaimReleases()).toEqual([]);
    } finally {
      dispose(h);
    }
  });

  it("sends no release from a second tab for a claim the first tab's plan took a cursor for", async () => {
    const locks = installFakeWebLocks();
    const h1 = await setup();
    const h2 = makeHarness();
    try {
      h2.opsQueue.setBackend("s3");
      const opId = await seedRename("Renamed");
      const planReached = deferred<void>();
      const releasePlan = deferred<void>();
      const events: Event[] = [];
      recordFolderRequests(events, async (cursor) => {
        if (cursor === null) {
          planReached.resolve();
          await releasePlan.promise;
          return HttpResponse.json({ cursor: "c0", processed: 0 }, { status: 202 });
        }
        return HttpResponse.json(makeNode("s3:renamed", "Renamed", "folder"), { status: 200 });
      });

      // h1 runs the plan under the op lock; the discard records a release h1 keeps waiting.
      const flush1 = h1.opsQueue.flushAll({ force: true });
      await planReached.promise;
      await h1.opsQueue.discardOp(opId);
      await settled();
      expect(await readClaimReleases()).toHaveLength(1);

      // h2 reads the release list, then blocks on h1's op lock.
      const flush2 = h2.opsQueue.flushAll({ force: true });
      await settled();
      expect(locks.isHeld(`markyard-op:${opId}`)).toBe(true);

      // h1's plan obtains a cursor, so h1 drops the release before h2 gets the lock.
      releasePlan.resolve();
      await flush1;
      await flush2;

      expect(events.filter((e) => e.kind === "release")).toEqual([]);
      expect(await readClaimReleases()).toEqual([]);
    } finally {
      dispose(h1);
      dispose(h2);
      locks.restore();
    }
  });

  it("sends exactly one release after an in-flight plan discarded mid-request fails transiently", async () => {
    const h = await setup();
    try {
      const opId = await seedRename("Renamed");
      const planReached = deferred<void>();
      const releasePlan = deferred<void>();
      const events: Event[] = [];
      let planAttempts = 0;
      recordFolderRequests(events, async () => {
        planAttempts += 1;
        if (planAttempts === 1) {
          planReached.resolve();
          await releasePlan.promise;
        }
        return lostPlan();
      });

      const flush = h.opsQueue.flushAll({ force: true });
      await planReached.promise;
      await h.opsQueue.discardOp(opId);
      await settled();
      expect(events.filter((e) => e.kind === "release")).toEqual([]);

      releasePlan.resolve();
      await flush;
      await h.opsQueue.flushAll({ force: true });

      const kinds = events.map((e) => e.kind);
      expect(kinds).toEqual(["patch", "patch", "patch", "patch", "release"]);
      expect(events.at(-1)).toEqual({
        kind: "release",
        id: "s3:proj",
        key: opId,
        body: { name: "Renamed" },
      });
      expect(await readClaimReleases()).toEqual([]);
    } finally {
      dispose(h);
    }
  });
});

describe("automatic retries", () => {
  const seedRenames = async (h: ReturnType<typeof makeHarness>, ids: string[]) => {
    for (const id of ids) {
      await putPendingOp({
        opId: `op-${id}`,
        kind: "rename_file",
        targetId: id,
        targetName: `${id}.md`,
        name: `${id} new.md`,
        previousName: `${id}.md`,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    }
    await h.opsQueue.hydrate(false);
  };

  /** Answers every rename with `answer` and records when each one was sent and allowed. */
  const recordSends = (
    h: ReturnType<typeof makeHarness>,
    answer: (id: string) => { status: number; retryAfter?: number },
  ) => {
    const sent: { id: string; at: number; notBefore: number }[] = [];
    // An op loses its retry time once it is syncing, so remember the last one shown.
    const notBefore = new Map<string, number>();
    h.opsQueue.subscribe(() => {
      for (const { op, state } of h.opsQueue.getSnapshot().ops) {
        if (state.status === "error") {
          notBefore.set(op.targetId, state.retry?.at ?? Infinity);
        }
      }
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      const id = /files\/([^/?]+)/.exec(url)?.[1] ?? url;
      sent.push({ id, at: Date.now(), notBefore: notBefore.get(id) ?? 0 });
      const { status, retryAfter } = answer(id);
      return Response.json(
        { error: { code: "unavailable", message: "Try later" } },
        {
          status,
          headers: retryAfter === undefined ? {} : { "retry-after": String(retryAfter) },
        },
      );
    });
    return sent;
  };

  const advance = async (seconds: number) => {
    for (let i = 0; i < seconds; i += 1) {
      await vi.advanceTimersByTimeAsync(1000);
      // Lets the IndexedDB work, which runs on real timers, finish.
      for (let turn = 0; turn < 12; turn += 1) {
        await new Promise((r) => setImmediate(r));
      }
    }
  };

  const withFakeClock = async (run: (h: ReturnType<typeof makeHarness>) => Promise<void>) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const h = makeHarness();
    try {
      await run(h);
    } finally {
      h.opsQueue.dispose();
      h.syncQueue.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  };

  it("sends each failing operation a bounded number of times, never before its own retry time", async () => {
    await withFakeClock(async (h) => {
      await seedRenames(h, ["a", "b"]);
      const sent = recordSends(h, () => ({ status: 503 }));

      await h.opsQueue.flushAll();
      // One more manual attempt for `b` only leaves the two at different attempt counts.
      await advance(3);
      await h.opsQueue.retryOp("op-b");
      const manual = sent.length;
      await advance(600);

      const automatic = sent.slice(manual);
      expect(automatic.filter((s) => s.at < s.notBefore)).toEqual([]);
      expect(automatic.filter((s) => s.id === "a").length).toBeLessThanOrEqual(4);
      expect(automatic.filter((s) => s.id === "b").length).toBeLessThanOrEqual(4);
      expect(automatic.length).toBeGreaterThan(0);
    });
  });

  it("does not revive an operation out of retries when another one retries", async () => {
    await withFakeClock(async (h) => {
      await seedRenames(h, ["a"]);
      const sent = recordSends(h, () => ({ status: 503 }));
      await h.opsQueue.flushAll();
      await advance(300);
      expect(sent).toHaveLength(5);

      await seedRenames(h, ["b"]);
      await h.opsQueue.flushAll({ automatic: true });
      await advance(300);
      expect(sent.filter((s) => s.id === "a")).toHaveLength(5);
      expect(sent.filter((s) => s.id === "b")).toHaveLength(5);

      // Asking by hand still tries both again.
      await h.opsQueue.flushAll();
      expect(sent.filter((s) => s.id === "a")).toHaveLength(6);
      expect(sent.filter((s) => s.id === "b")).toHaveLength(6);
    });
  });

  it("sends nothing else until Retry-After once the server answers 429, then goes on", async () => {
    await withFakeClock(async (h) => {
      await seedRenames(h, ["a", "b"]);
      let limited = true;
      const sent = recordSends(h, () =>
        limited ? { status: 429, retryAfter: 20 } : { status: 403 },
      );

      await h.opsQueue.flushAll();
      await advance(19);
      expect(sent.map((s) => s.id)).toEqual(["a"]);

      limited = false;
      await advance(3);
      expect(sent.map((s) => s.id)).toEqual(["a", "a", "b"]);
    });
  });

  it("still sends the other operations when one runs out of retries on 429", async () => {
    await withFakeClock(async (h) => {
      await seedRenames(h, ["a", "b"]);
      const sent = recordSends(h, (id) => ({ status: id === "a" ? 429 : 403 }));
      await h.opsQueue.flushAll();
      await advance(300);
      expect(sent.map((s) => s.id)).toEqual(["a", "a", "a", "a", "a", "b"]);
    });
  });

  it("goes on after Retry-After when the operation that got the 429 is undone meanwhile", async () => {
    await withFakeClock(async (h) => {
      await seedRenames(h, ["a", "b"]);
      const sent = recordSends(h, (id) =>
        id === "a" ? { status: 429, retryAfter: 20 } : { status: 403 },
      );
      await h.opsQueue.flushAll();
      expect(sent.map((s) => s.id)).toEqual(["a"]);

      const undone = await h.opsQueue.renameFile("a", "a.md", "a new.md");
      expect(undone.opId).toBeUndefined();
      await advance(18);
      expect(sent.map((s) => s.id)).toEqual(["a"]);
      await advance(4);
      expect(sent.map((s) => s.id)).toEqual(["a", "b"]);
    });
  });

  it("tries an operation out of retries once the 429 that stopped a manual flush is over", async () => {
    await withFakeClock(async (h) => {
      await seedRenames(h, ["a", "b"]);
      let answers: Record<string, { status: number; retryAfter?: number }> = {};
      const sent = recordSends(h, (id) => answers[id] ?? { status: 503 });
      await h.opsQueue.flushAll();
      await advance(300);
      sent.length = 0;

      answers = { a: { status: 429, retryAfter: 20 }, b: { status: 403 } };
      await h.opsQueue.flushAll();
      expect(sent.map((s) => s.id)).toEqual(["a"]);
      answers.a = { status: 403 };
      await advance(22);
      expect(sent.map((s) => s.id)).toEqual(["a", "a", "b"]);
    });
  });

  it("runs a full pass when a manual flush arrives during an automatic one", async () => {
    await withFakeClock(async (h) => {
      await seedRenames(h, ["a"]);
      const sent = recordSends(h, () => ({ status: 503 }));
      await h.opsQueue.flushAll();
      await advance(300);
      expect(sent).toHaveLength(5);

      const automatic = h.opsQueue.flushAll({ automatic: true });
      await Promise.all([automatic, h.opsQueue.flushAll()]);
      expect(sent).toHaveLength(6);
    });
  });
});
