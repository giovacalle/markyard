import Dexie from "dexie";
import { expect, it } from "vite-plus/test";
import { readCachedFile, readPendingWrite, readSyncedFile } from "./localCache";

it("forgets revisions an earlier version may have paired with an older text", async () => {
  const old = new Dexie("markyard");
  old.version(3).stores({
    meta: "key",
    folders: "folderId",
    files: "fileId",
    outbox: "fileId",
    ops: "++seq, targetId, parentId",
  });
  const updatedAt = Date.now();
  await old.table("files").put({ fileId: "a", text: "old text", revision: '"r2"', updatedAt });
  await old.table("outbox").bulkPut([
    { fileId: "b", text: "edit", baseRevision: '"r2"', baseText: "old", seq: 1, updatedAt },
    // Nothing to compare the server's text with: the revision is all there is.
    { fileId: "c", text: "edit", baseRevision: '"r2"', seq: 1, updatedAt },
  ]);
  old.close();

  expect(await readCachedFile("a")).toEqual({ text: "old text", revision: "" });
  expect((await readSyncedFile("a"))?.revision).toBe("");
  expect(await readPendingWrite("b")).toMatchObject({ baseRevision: "", baseText: "old" });
  expect(await readPendingWrite("c")).toMatchObject({ baseRevision: '"r2"' });
});
