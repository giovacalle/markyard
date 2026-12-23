import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  clearLocalCache,
  readCachedFileStamps,
  readCachedFolder,
  readCachedFolderIds,
  writeCachedFile,
  writeCachedFolder,
  writeCachedSession,
} from "./localCache";

beforeEach(() => writeCachedSession("owner@example.com"));

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await clearLocalCache();
});

/** Every IndexedDB call that hands back whole rows, other than a read of one row by its key. */
function spyOnRowReads() {
  return [
    vi.spyOn(IDBObjectStore.prototype, "openCursor"),
    vi.spyOn(IDBObjectStore.prototype, "getAll"),
    vi.spyOn(IDBIndex.prototype, "openCursor"),
    vi.spyOn(IDBIndex.prototype, "getAll"),
  ];
}

it("reads when each note was stored without reading the notes", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_000 });
  await writeCachedFile("a", "text a", "r1");
  await writeCachedFile("b", "text b", "r1");
  vi.setSystemTime(2_000);
  await writeCachedFile("a", "text a, edited", "r2");
  const rowReads = [...spyOnRowReads(), vi.spyOn(IDBObjectStore.prototype, "get")];

  expect(await readCachedFileStamps()).toEqual(
    new Map([
      ["a", 2_000],
      ["b", 1_000],
    ]),
  );
  for (const read of rowReads) {
    expect(read).not.toHaveBeenCalled();
  }
});

it("finds one stored folder, or every folder id, without reading the other listings", async () => {
  const note = { id: "n", name: "n.md", kind: "markdown" as const, modifiedTime: "" };
  await writeCachedFolder("one", [note]);
  await writeCachedFolder("two", []);
  const rowReads = spyOnRowReads();

  expect((await readCachedFolder("one"))?.nodes).toEqual([note]);
  expect(await readCachedFolder("missing")).toBeUndefined();
  expect((await readCachedFolderIds()).sort()).toEqual(["one", "two"]);
  for (const read of rowReads) {
    expect(read).not.toHaveBeenCalled();
  }
});
