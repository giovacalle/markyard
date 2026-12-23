import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";
import { writeCachedFile, writeCachedSession } from "./localCache";
import {
  OpsQueue,
  OpsQueueContext,
  usePendingOpsCount,
  useTotalPendingSyncCount,
} from "./opsQueue";
import { SyncQueue, SyncQueueContext } from "./syncQueue";
import { childrenKey } from "./treeCache";
import { useVaultPinned, VAULT_PIN_STORAGE_KEY, VaultSync, VaultSyncContext } from "./vaultSync";

const server = setupServer();

beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
beforeEach(() => writeCachedSession("owner@example.com"));
afterEach(() => {
  server.resetHandlers();
  localStorage.removeItem(VAULT_PIN_STORAGE_KEY);
  vi.restoreAllMocks();
});
afterAll(() => server.close());

it("renders with the pending count only when the number changes", async () => {
  await writeCachedFile("a", "old", '"r1"');
  const uploads = vi.fn();
  let finishUpload = () => {};
  server.use(
    http.put("/api/files/:id/content", async () => {
      uploads();
      await new Promise<void>((resolve) => {
        finishUpload = resolve;
      });
      return HttpResponse.json(
        { id: "a", name: "a.md", kind: "markdown", modifiedTime: "2026-11-01T10:00:00.000Z" },
        { headers: { ETag: '"r2"' } },
      );
    }),
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(childrenKey("root"), []);
  const syncQueue = new SyncQueue(queryClient);
  const opsQueue = new OpsQueue(queryClient, syncQueue);
  const emits = vi.fn();
  syncQueue.subscribe(emits);
  const counts: string[] = [];
  function Counter() {
    counts.push(`${useTotalPendingSyncCount()}/${usePendingOpsCount()}`);
    return null;
  }
  render(
    <QueryClientProvider client={queryClient}>
      <SyncQueueContext.Provider value={syncQueue}>
        <OpsQueueContext.Provider value={opsQueue}>
          <Counter />
        </OpsQueueContext.Provider>
      </SyncQueueContext.Provider>
    </QueryClientProvider>,
  );
  expect(counts).toEqual(["0/0"]);

  // The queue reports the same upload twice; the count stays at one.
  await act(async () => {
    syncQueue.enqueueSave("a", "new", '"r1"');
    await vi.waitFor(() => expect(uploads).toHaveBeenCalled());
  });
  expect(emits.mock.calls.length).toBeGreaterThan(1);
  expect(counts).toEqual(["0/0", "1/0"]);

  await act(async () => {
    finishUpload();
    await vi.waitFor(() => expect(syncQueue.getFileState("a").status).toBe("synced"));
  });
  expect(counts).toEqual(["0/0", "1/0", "0/0"]);
  syncQueue.dispose();
});

it("counts a queued operation, and does not render when it only changes", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const queryClient = new QueryClient();
  queryClient.setQueryData(childrenKey("root"), []);
  const syncQueue = new SyncQueue(queryClient);
  const opsQueue = new OpsQueue(queryClient, syncQueue);
  const emits = vi.fn();
  opsQueue.subscribe(emits);
  const totals: number[] = [];
  const operations: number[] = [];
  // Apart, so that neither hook renders the other's component.
  function Total() {
    totals.push(useTotalPendingSyncCount());
    return null;
  }
  function Operations() {
    operations.push(usePendingOpsCount());
    return null;
  }
  render(
    <QueryClientProvider client={queryClient}>
      <SyncQueueContext.Provider value={syncQueue}>
        <OpsQueueContext.Provider value={opsQueue}>
          <Total />
          <Operations />
        </OpsQueueContext.Provider>
      </SyncQueueContext.Provider>
    </QueryClientProvider>,
  );

  const { node } = await act(() => opsQueue.createFile({ parentId: "root", name: "One.md" }));
  expect(totals).toEqual([0, 1]);
  expect(operations).toEqual([0, 1]);

  emits.mockClear();
  await act(() => opsQueue.renameFile(node.id, "Two.md"));
  expect(emits).toHaveBeenCalled();
  expect(totals).toEqual([0, 1]);
  expect(operations).toEqual([0, 1]);
  opsQueue.dispose();
  syncQueue.dispose();
});

it("renders once for a pinned vault, however many notes it downloads", async () => {
  server.use(
    http.get("/api/vault/index", () =>
      HttpResponse.json({
        rootId: "root",
        folders: [],
        files: Array.from({ length: 20 }, (_, i) => ({
          id: `n${i}`,
          name: `n${i}.md`,
          parentId: "root",
          modifiedTime: "2020-01-01T00:00:00.000Z",
        })),
        truncated: false,
      }),
    ),
    http.get(
      "/api/files/:id/content",
      () => new HttpResponse("text", { headers: { ETag: '"r1"' } }),
    ),
  );
  const sync = new VaultSync(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  const updates = vi.fn();
  sync.subscribe(updates);
  const renders = vi.fn();
  function Pinned() {
    renders();
    return <p>{useVaultPinned() ? "pinned" : "not pinned"}</p>;
  }
  render(
    <VaultSyncContext.Provider value={sync}>
      <Pinned />
    </VaultSyncContext.Provider>,
  );
  await act(async () => {
    sync.setPinned(true);
    await sync.run(); // The pass that pinning started.
  });
  expect(sync.getSnapshot()).toMatchObject({ running: false, cached: 20 });
  expect(screen.getByText("pinned")).toBeInTheDocument();
  expect(updates.mock.calls.length).toBeGreaterThan(20);
  expect(renders).toHaveBeenCalledTimes(2);
});
