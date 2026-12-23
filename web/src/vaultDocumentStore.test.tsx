import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { DriveNode } from "./api";
import {
  clearLocalCache,
  deletePendingWrite,
  upsertPendingWrite,
  writeCachedFile,
  writeCachedSession,
} from "./localCache";
import { childrenKey } from "./treeCache";
import { useVaultDocuments } from "./useVaultDocuments";
import { useVaultNotes } from "./vaultDocuments";

const reads = vi.hoisted(() => vi.fn<(ids: readonly string[] | "all") => void | Promise<void>>());
vi.mock("./localCache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./localCache")>();
  return {
    ...actual,
    readStoredNotes: async (ids?: readonly string[]) => {
      await reads(ids ?? "all");
      return actual.readStoredNotes(ids);
    },
  };
});

const NOTES: DriveNode[] = ["a", "b"].map((id) => ({
  id,
  name: `${id}.md`,
  kind: "markdown",
  modifiedTime: "2026-01-01T00:00:00.000Z",
}));

let queryClient: QueryClient;

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

/** Longer than the store's debounce, for asserting that nothing more happens. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 400)));

beforeEach(async () => {
  reads.mockReset();
  queryClient = new QueryClient();
  queryClient.setQueryData(childrenKey("root"), NOTES);
  await writeCachedSession("owner@example.com");
  await writeCachedFile("a", "a one", "r1");
  await writeCachedFile("b", "b one", "r1");
});

afterEach(async () => {
  // Before the real timers return, or a spy on the fake ones would bring those back.
  vi.restoreAllMocks();
  vi.useRealTimers();
  queryClient.clear();
  await clearLocalCache();
});

it("reads every note once for all views, then only the ones that were written", async () => {
  const first = renderHook(() => useVaultDocuments(), { wrapper });
  const second = renderHook(() => useVaultDocuments(), { wrapper });
  await waitFor(() => expect(first.result.current).toHaveLength(2));
  const [, untouched] = first.result.current!;

  for (const text of ["a two", "a three", "a four"]) {
    await act(() => writeCachedFile("a", text, "r2"));
    await waitFor(() => expect(first.result.current?.[0].text).toBe(text));
  }

  expect(second.result.current).toBe(first.result.current);
  expect(first.result.current?.[1]).toBe(untouched);
  expect(reads.mock.calls).toEqual([["all"], [["a"]], [["a"]], [["a"]]]);
});

it("keeps the same documents when a query event changes no data", async () => {
  const { result } = renderHook(() => useVaultDocuments(), { wrapper });
  await waitFor(() => expect(result.current).toHaveLength(2));
  const before = result.current;

  await act(async () => {
    await queryClient.invalidateQueries({ queryKey: childrenKey("root") });
    queryClient.setQueryData(childrenKey("root"), structuredClone(NOTES));
  });
  await settle();

  expect(result.current).toBe(before);
  expect(reads).toHaveBeenCalledTimes(1);
});

it("forgets every note when the local cache is cleared", async () => {
  const { result } = renderHook(() => useVaultDocuments(), { wrapper });
  await waitFor(() => expect(result.current).toHaveLength(2));
  await act(() => clearLocalCache());
  await waitFor(() => expect(result.current).toEqual([]));
});

it("sees a note written after its last view closed", async () => {
  const first = renderHook(() => useVaultDocuments(), { wrapper });
  await waitFor(() => expect(first.result.current).toHaveLength(2));
  first.unmount();
  await writeCachedFile("a", "a two", "r2");

  const { result } = renderHook(() => useVaultDocuments(), { wrapper });
  await waitFor(() => expect(result.current?.[0].text).toBe("a two"));
  expect(reads.mock.calls).toEqual([["all"], [["a"]]]);
});

it("reads nothing while disabled", async () => {
  renderHook(() => useVaultDocuments(false), { wrapper });
  await settle();
  expect(reads).not.toHaveBeenCalled();
});

it("keeps the note list, without a render, when a refetched folder is unchanged", async () => {
  const renders = vi.fn();
  const { result } = renderHook(
    () => {
      renders();
      return useVaultNotes();
    },
    { wrapper },
  );
  await act(async () => {});
  const before = result.current;
  renders.mockClear();

  await act(async () => {
    await queryClient.invalidateQueries({ queryKey: childrenKey("root") });
    queryClient.setQueryData(childrenKey("root"), structuredClone(NOTES));
  });
  expect(renders).not.toHaveBeenCalled();

  await act(async () => {
    queryClient.setQueryData(childrenKey("root"), [{ ...NOTES[0], name: "new.md" }, NOTES[1]]);
  });
  expect(result.current.map((note) => note.name)).toEqual(["new.md", "b.md"]);
  expect(before).not.toBe(result.current);
});

/** Makes the next read of a stored table fail, as a storage error would. */
function failNextRead(method: "get" | "getAll", table: string) {
  const original = IDBObjectStore.prototype[method] as (...args: unknown[]) => IDBRequest;
  let failed = false;
  vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (
    this: IDBObjectStore,
    ...args: unknown[]
  ) {
    if (!failed && this.name === table) {
      failed = true;
      throw new DOMException("Storage error", "UnknownError");
    }
    return original.apply(this, args);
  });
  return () => failed;
}

/** Holds the next read until the returned function is called. */
function holdNextRead() {
  let release = () => {};
  reads.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
  return () => release();
}

it("follows an edit waiting to sync, and its removal alone", async () => {
  const { result } = renderHook(() => useVaultDocuments(), { wrapper });
  await waitFor(() => expect(result.current).toHaveLength(2));
  await act(() => upsertPendingWrite("a", "a edited", "r1", "a one"));
  await waitFor(() =>
    expect(result.current?.[0]).toMatchObject({ text: "a edited", baseText: "a one" }),
  );
  // Leaves the stored note as it is: only the pending edits tell.
  await act(() => deletePendingWrite("a"));
  await waitFor(() => expect(result.current?.[0].baseText).toBe("a edited"));
});

it("gives a new list after a text was set, even one equal to the stored note", async () => {
  const { result } = renderHook(() => useVaultDocuments(), { wrapper });
  await waitFor(() => expect(result.current).toHaveLength(2));
  const before = result.current!;
  act(() => {
    queryClient.setQueryData(["files", "a", "content"], { text: "a one", revision: "r1" });
  });
  await waitFor(() => expect(result.current).not.toBe(before));
  expect(result.current?.[0]).toBe(before[0]);
});

it("reads everything again when the page returns from the back/forward cache", async () => {
  const { result } = renderHook(() => useVaultDocuments(), { wrapper });
  await waitFor(() => expect(result.current).toHaveLength(2));

  // Another tab's write, which this page did not hear of while frozen.
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("markyard");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise((resolve) => {
    const tx = db.transaction("files", "readwrite");
    tx.objectStore("files").put({ fileId: "a", text: "a two", revision: "r2", updatedAt: 1 });
    tx.oncomplete = resolve;
  });
  db.close();
  await settle();
  expect(result.current?.[0].text).toBe("a one");

  act(() => {
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  await waitFor(() => expect(result.current?.[0].text).toBe("a two"));
});

it("reads every note again after the first read failed", async () => {
  const hasFailed = failNextRead("getAll", "files");
  const { result } = renderHook(() => useVaultDocuments(), { wrapper });
  await waitFor(() => expect(result.current).toEqual([]));
  expect(hasFailed()).toBe(true);

  act(() => {
    queryClient.setQueryData(childrenKey("root"), [...NOTES]);
  });
  await waitFor(() => expect(result.current).toHaveLength(2));
});

it("keeps a note's last known text while its pending edit cannot be read", async () => {
  await upsertPendingWrite("a", "a edited", "r1", "a one");
  const { result } = renderHook(() => useVaultDocuments(), { wrapper });
  await waitFor(() => expect(result.current?.[0].text).toBe("a edited"));

  const hasFailed = failNextRead("get", "outbox");
  await act(() => writeCachedFile("a", "a remote", "r2"));
  await waitFor(() => expect(hasFailed()).toBe(true));
  await settle();
  expect(result.current?.map((doc) => doc.text)).toEqual(["a edited", "b one"]);

  reads.mockClear();
  await act(() => upsertPendingWrite("b", "b edited", "r1", "b one"));
  await waitFor(() => expect(result.current?.[1].text).toBe("b edited"));
  expect(result.current?.[0].text).toBe("a edited");
  expect(reads.mock.calls.flat(2)).toContain("a");
});

it("reads again by itself after a failed first read, a few times at most", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const timers = vi.spyOn(globalThis, "setTimeout");
  const getAll = vi.spyOn(IDBObjectStore.prototype, "getAll").mockImplementation(() => {
    throw new DOMException("Storage error", "UnknownError");
  });
  const { result } = renderHook(() => useVaultDocuments(), { wrapper });
  await vi.waitFor(() => expect(result.current).toEqual([]));
  for (const [delay, count] of [
    [2_000, 2],
    [10_000, 3],
    [60_000, 4],
  ]) {
    // The failed read sets the next timer.
    await vi.waitFor(() => expect(timers).toHaveBeenCalledWith(expect.any(Function), delay));
    await act(() => vi.advanceTimersByTimeAsync(delay));
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(count));
  }
  await act(() => new Promise((resolve) => setImmediate(resolve)));
  await act(() => vi.advanceTimersByTimeAsync(600_000));
  expect(reads).toHaveBeenCalledTimes(4);

  getAll.mockRestore();
  renderHook(() => useVaultDocuments(), { wrapper });
  await vi.waitFor(() => expect(result.current).toHaveLength(2));
});

it("reads notes and pending edits in one transaction, so a save cannot land in between", async () => {
  const transactions = new Map<string, IDBTransaction>();
  const { getAll } = Object.getOwnPropertyDescriptors(IDBObjectStore.prototype);
  vi.spyOn(IDBObjectStore.prototype, "getAll").mockImplementation(function (
    this: IDBObjectStore,
    ...args
  ) {
    transactions.set(this.name, this.transaction);
    return getAll.value!.apply(this, args);
  });
  const { result } = renderHook(() => useVaultDocuments(), { wrapper });
  await waitFor(() => expect(result.current).toHaveLength(2));
  expect([...transactions.keys()].sort()).toEqual(["files", "outbox"]);
  expect(transactions.get("files")).toBe(transactions.get("outbox"));
});

it("lets the texts go some time after the last view closed", async () => {
  const first = renderHook(() => useVaultDocuments(), { wrapper });
  await waitFor(() => expect(first.result.current).toHaveLength(2));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  first.unmount();
  vi.advanceTimersByTime(10_000);
  vi.useRealTimers();

  const { result } = renderHook(() => useVaultDocuments(), { wrapper });
  expect(result.current).toBeNull();
  await waitFor(() => expect(result.current).toHaveLength(2));
});

it("never opens a view on the texts of a vault cleared while no view was open", async () => {
  const first = renderHook(() => useVaultDocuments(), { wrapper });
  await waitFor(() => expect(first.result.current).toHaveLength(2));
  first.unmount();
  await clearLocalCache();

  const { result } = renderHook(() => useVaultDocuments(), { wrapper });
  expect(result.current).toBeNull();
  await waitFor(() => expect(result.current).toEqual([]));
});

it.each([
  ["a read still running", 1],
  ["a second read still queued", 2],
])("ignores %s when its views closed for good", async (_case, views) => {
  const release = holdNextRead();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  for (let i = 0; i < views; i += 1) {
    renderHook(() => useVaultDocuments(), { wrapper }).unmount();
  }
  await act(async () => {});
  expect(reads).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(10_000);
  vi.useRealTimers();
  release();
  await settle();
  // Nothing watches the stored notes now, so nothing would have caught this write.
  await writeCachedFile("a", "a two", "r2");

  const { result } = renderHook(() => useVaultDocuments(), { wrapper });
  expect(result.current).toBeNull();
  await waitFor(() => expect(result.current?.[0].text).toBe("a two"));
});
