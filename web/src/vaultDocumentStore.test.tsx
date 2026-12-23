import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { DriveNode } from "./api";
import { clearLocalCache, writeCachedFile, writeCachedSession } from "./localCache";
import { childrenKey } from "./treeCache";
import { useVaultDocuments } from "./useVaultDocuments";
import { useVaultNotes } from "./vaultDocuments";

const reads = vi.hoisted(() => vi.fn());
vi.mock("./vaultDocuments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./vaultDocuments")>();
  return {
    ...actual,
    readStoredNotes: (ids?: readonly string[]) => {
      reads(ids ?? "all");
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
  reads.mockClear();
  queryClient = new QueryClient();
  queryClient.setQueryData(childrenKey("root"), NOTES);
  await writeCachedSession("owner@example.com");
  await writeCachedFile("a", "a one", "r1");
  await writeCachedFile("b", "b one", "r1");
});

afterEach(async () => {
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
