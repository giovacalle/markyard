import Dexie from "dexie";
import { expect, it } from "vite-plus/test";
import {
  readAllPendingOps,
  readCachedFile,
  readCachedFileStamps,
  readPendingWrite,
  readSyncedFile,
  restoreDeletedFileInDb,
  restoreDeletedSubtreeInDb,
} from "./localCache";

it("no longer trusts the revisions stored by an earlier version", async () => {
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
  const op = { targetName: "n", createdAt: updatedAt, updatedAt };
  await old.table("ops").bulkAdd([
    {
      ...op,
      opId: "file",
      kind: "delete_file",
      targetId: "d",
      previousFile: { text: "edit", revision: '"r1"' },
    },
    {
      ...op,
      opId: "folder",
      kind: "delete_folder",
      targetId: "f",
      previousSubtree: { folders: [], files: [{ fileId: "e", text: "edit", revision: '"r1"' }] },
    },
  ]);
  old.close();

  // `localCache` upgrades the database when it first opens it.
  expect(await readCachedFile("a")).toEqual({ text: "old text", revision: "" });
  expect((await readSyncedFile("a"))?.revision).toBe("");
  expect(await readCachedFileStamps()).toEqual(new Map([["a", updatedAt]]));
  expect(await readPendingWrite("b")).toMatchObject({ baseRevision: "", baseText: "old" });
  expect(await readPendingWrite("c")).toMatchObject({ baseRevision: '"r2"' });

  // The text of a note whose deletion was queued may be an unsent edit.
  for (const op of await readAllPendingOps()) {
    if (op.kind === "delete_file") await restoreDeletedFileInDb(op);
    if (op.kind === "delete_folder") await restoreDeletedSubtreeInDb(op);
  }
  // A blank revision makes the upload compare the texts first, so it cannot overwrite blindly.
  expect(await readPendingWrite("d")).toMatchObject({ text: "edit", baseRevision: "" });
  expect(await readPendingWrite("e")).toMatchObject({ text: "edit", baseRevision: "" });
});
