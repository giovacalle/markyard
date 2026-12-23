import { QueryClient } from "@tanstack/react-query";
import { HttpResponse, delay, http } from "msw";
import { setupServer } from "msw/node";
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
import type { DriveNode, VaultIndex } from "./api";
import {
  readCachedFile,
  readCachedFolder,
  readVaultState,
  remapItemIdInDb,
  upsertPendingWrite,
  writeCachedFile,
  writeCachedFolder,
  writeCachedSession,
} from "./localCache";
import { SyncQueue } from "./syncQueue";
import { childrenKey, VAULT_INDEX_KEY } from "./treeCache";
import { readVaultDocuments, saveVaultDocument } from "./vaultDocuments";
import {
  VAULT_PIN_STORAGE_KEY,
  VAULT_SYNC_CHANGE_INTERVAL_MS,
  VAULT_SYNC_CONCURRENCY,
  VAULT_SYNC_MIN_INTERVAL_MS,
  VaultSync,
} from "./vaultSync";

const server = setupServer();

beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
beforeEach(() => writeCachedSession("owner@example.com"));
afterEach(() => {
  server.resetHandlers();
  localStorage.removeItem(VAULT_PIN_STORAGE_KEY);
});
afterAll(() => server.close());

const OLD = "2020-01-01T00:00:00.000Z";
const FUTURE = "2999-01-01T00:00:00.000Z";

function index(files: { id: string; modifiedTime: string; parentId?: string }[]): VaultIndex {
  return {
    rootId: "root",
    folders: [{ id: "sub", name: "Sub", parentId: "root", modifiedTime: OLD }],
    files: files.map((file) => ({
      id: file.id,
      name: `${file.id}.md`,
      parentId: file.parentId ?? "root",
      modifiedTime: file.modifiedTime,
    })),
    truncated: false,
  };
}

function client(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

describe("VaultSync", () => {
  it("seeds folder listings and downloads only missing or stale notes", async () => {
    await writeCachedFile("fresh", "kept", '"r1"');
    await writeCachedFile("stale", "old text", '"r1"');
    const fetched: string[] = [];
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json(
          index([
            { id: "fresh", modifiedTime: OLD },
            { id: "stale", modifiedTime: FUTURE },
            { id: "missing", modifiedTime: OLD, parentId: "sub" },
          ]),
        ),
      ),
      http.get("/api/files/:id/content", ({ params }) => {
        fetched.push(String(params.id));
        return new HttpResponse(`text of ${String(params.id)}`, { headers: { ETag: '"r2"' } });
      }),
    );
    const queryClient = client();
    const sync = new VaultSync(queryClient);
    await sync.run();

    expect(fetched.sort()).toEqual(["missing", "stale"]);
    expect((await readCachedFile("fresh"))?.text).toBe("kept");
    expect((await readCachedFile("stale"))?.text).toBe("text of stale");
    expect((await readCachedFile("missing"))?.text).toBe("text of missing");
    expect(queryClient.getQueryData<DriveNode[]>(childrenKey("sub"))?.map((n) => n.id)).toEqual([
      "missing",
    ]);
    expect(queryClient.getQueryData(VAULT_INDEX_KEY)).toBeDefined();
    const snapshot = sync.getSnapshot();
    expect(snapshot).toMatchObject({ running: false, total: 3, cached: 3, failed: 0 });
    expect(snapshot.lastSyncedAt).not.toBeNull();
    expect(await readVaultState()).toMatchObject({ total: 3, cached: 3 });
  });

  it("stores the listings this device lacks and leaves the stored ones alone", async () => {
    const stored = { id: "seen", name: "seen.md", kind: "markdown" as const, modifiedTime: OLD };
    await writeCachedFolder("root", [stored]);
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json(index([{ id: "n", modifiedTime: OLD, parentId: "sub" }])),
      ),
      http.get("/api/files/:id/content", () => new HttpResponse("text")),
    );
    await new VaultSync(client()).run();

    expect((await readCachedFolder("root"))?.nodes).toEqual([stored]);
    expect((await readCachedFolder("sub"))?.nodes.map((node) => node.id)).toEqual(["n"]);
  });
  it.each([
    [
      "renamed to a new id",
      "note-2",
      () =>
        remapItemIdInDb("note", {
          id: "note-2",
          name: "note-2.md",
          kind: "markdown",
          modifiedTime: OLD,
        }),
    ],
  ] as const)(
    "still downloads another device's edit after the note is %s here (#225)",
    async (_name, id, rename) => {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-01-01T10:00:00.000Z") });
      try {
        await writeCachedFile("note", "old text", '"r1"');
        vi.setSystemTime(Date.parse("2026-01-01T12:00:00.000Z"));
        await rename();
        server.use(
          http.get("/api/vault/index", () =>
            HttpResponse.json(index([{ id, modifiedTime: "2026-01-01T11:00:00.000Z" }])),
          ),
          http.get(
            "/api/files/:id/content",
            () => new HttpResponse("their edit", { headers: { ETag: '"r2"' } }),
          ),
        );
        await new VaultSync(client()).run();
        expect((await readCachedFile(id))?.text).toBe("their edit");
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("never overwrites a note with local edits waiting to sync", async () => {
    await upsertPendingWrite("dirty", "my edit", '"r1"', "base");
    let fetched = 0;
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json(index([{ id: "dirty", modifiedTime: FUTURE }])),
      ),
      http.get("/api/files/:id/content", () => {
        fetched += 1;
        return new HttpResponse("theirs", { headers: { ETag: '"r2"' } });
      }),
    );
    await new VaultSync(client()).run();
    expect(fetched).toBe(0);
  });

  /** One note on Drive, edited here once and synced, with vault sync wired to the save queue. */
  async function editedNote() {
    const drive = { text: "old", revision: 1 };
    const etag = () => `"r${drive.revision}"`;
    const answer = { text: () => drive.text, before: async () => {} };
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json(index([{ id: "n", modifiedTime: FUTURE }])),
      ),
      http.get("/api/files/n/content", async () => {
        const response = new HttpResponse(answer.text(), { headers: { ETag: etag() } });
        await answer.before();
        return response;
      }),
      http.put("/api/files/n/content", async ({ request }) => {
        if (request.headers.get("If-Match") !== etag()) {
          return HttpResponse.json({ code: "conflict", message: "Changed" }, { status: 412 });
        }
        drive.text = await request.text();
        drive.revision += 1;
        return new HttpResponse(null, { status: 204, headers: { ETag: etag() } });
      }),
    );
    const queryClient = client();
    const syncQueue = new SyncQueue(queryClient);
    const vaultSync = new VaultSync(queryClient, { syncQueue });
    queryClient.setQueryData<DriveNode[]>(childrenKey("root"), [
      { id: "n", name: "n.md", kind: "markdown", modifiedTime: OLD },
    ]);
    expect((await syncQueue.saveAndSettle("n", "mine", '"r1"', "old")).status).toBe("synced");
    return { drive, answer, queryClient, syncQueue, vaultSync };
  }

  it("shows a note edited here with the newer text it pulls, and saves on top of it", async () => {
    const { drive, queryClient, syncQueue, vaultSync } = await editedNote();
    drive.text = "mine + theirs";
    drive.revision += 1;
    await vaultSync.run();

    const [doc] = await readVaultDocuments(queryClient);
    expect(doc.text).toBe("mine + theirs");
    saveVaultDocument(syncQueue, doc, "mine + theirs + more");
    await expect.poll(() => syncQueue.getFileState("n").status).toBe("synced");
    expect(drive.text).toBe("mine + theirs + more");
    syncQueue.dispose();
  });

  it("keeps an edit synced while an older copy of the note was downloading", async () => {
    const { drive, answer, queryClient, syncQueue, vaultSync } = await editedNote();
    answer.before = async () => {
      await syncQueue.saveAndSettle("n", "newest", '"r2"', "mine");
    };
    await vaultSync.run();

    expect(drive.text).toBe("newest");
    expect((await readCachedFile("n"))?.text).toBe("newest");
    expect((await readVaultDocuments(queryClient))[0].text).toBe("newest");
    syncQueue.dispose();
  });

  it("keeps a newer text read from Drive while an older copy was downloading", async () => {
    const { drive, answer, queryClient, syncQueue, vaultSync } = await editedNote();
    answer.before = async () => {
      drive.text = "newest";
      drive.revision = 3;
      queryClient.setQueryData(["files", "n", "content"], { text: "newest", revision: '"r3"' });
    };
    await vaultSync.run();

    expect((await readVaultDocuments(queryClient))[0].text).toBe("newest");
    expect((await readCachedFile("n"))?.text).toBe("newest");
    syncQueue.dispose();
  });

  it("keeps the newer text it was downloading when the note is renamed meanwhile", async () => {
    const { drive, answer, queryClient, syncQueue, vaultSync } = await editedNote();
    server.use(
      http.patch("/api/files/n", () => {
        drive.revision += 1;
        return HttpResponse.json(
          { id: "n", name: "renamed.md", kind: "markdown", modifiedTime: FUTURE },
          { headers: { ETag: `"r${drive.revision}"` } },
        );
      }),
    );
    drive.text = "mine + theirs";
    drive.revision += 1;
    let renamed = false;
    answer.before = async () => {
      if (!renamed) {
        renamed = true;
        await syncQueue.renameFile("n", "renamed.md");
      }
    };
    await vaultSync.run();

    expect(renamed).toBe(true);
    const [doc] = await readVaultDocuments(queryClient);
    expect(doc.text).toBe("mine + theirs");
    saveVaultDocument(syncQueue, doc, "mine + theirs + more");
    await expect.poll(() => syncQueue.getFileState("n").status).toBe("synced");
    expect(drive.text).toBe("mine + theirs + more");
    syncQueue.dispose();
  });

  it(`keeps at most ${VAULT_SYNC_CONCURRENCY} downloads in flight`, async () => {
    let inFlight = 0;
    let peak = 0;
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json(
          index(Array.from({ length: 9 }, (_, i) => ({ id: `n${i}`, modifiedTime: OLD }))),
        ),
      ),
      http.get("/api/files/:id/content", async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await delay(5);
        inFlight -= 1;
        return new HttpResponse("x", { headers: { ETag: '"r"' } });
      }),
    );
    const sync = new VaultSync(client());
    await sync.run();
    expect(peak).toBeLessThanOrEqual(VAULT_SYNC_CONCURRENCY);
    expect(peak).toBeGreaterThan(1);
    expect(sync.getSnapshot().cached).toBe(9);
  });

  it("waits out a 429 Retry-After and then retries the same note", async () => {
    let calls = 0;
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json(index([{ id: "a", modifiedTime: OLD }])),
      ),
      http.get("/api/files/:id/content", () => {
        calls += 1;
        if (calls === 1) {
          return HttpResponse.json(
            { code: "rate_limited", message: "Slow down" },
            { status: 429, headers: { "Retry-After": "0" } },
          );
        }
        return new HttpResponse("ok", { headers: { ETag: '"r"' } });
      }),
    );
    const sync = new VaultSync(client());
    await sync.run();
    expect(calls).toBe(2);
    expect(sync.getSnapshot()).toMatchObject({ cached: 1, failed: 0 });
  });

  it("counts a failed note and carries on with the rest", async () => {
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json(
          index([
            { id: "bad", modifiedTime: OLD },
            { id: "good", modifiedTime: OLD },
          ]),
        ),
      ),
      http.get("/api/files/:id/content", ({ params }) =>
        params.id === "bad"
          ? HttpResponse.json({ code: "drive_error", message: "Boom" }, { status: 502 })
          : new HttpResponse("ok", { headers: { ETag: '"r"' } }),
      ),
    );
    const sync = new VaultSync(client());
    await sync.run();
    expect(sync.getSnapshot()).toMatchObject({ cached: 1, failed: 1, total: 2 });
  });

  describe("passes nobody asked for (#228)", () => {
    function countIndexRequests() {
      const calls = { index: 0, content: [] as string[], failContent: false };
      server.use(
        http.get("/api/vault/index", () => {
          calls.index += 1;
          return HttpResponse.json(index([{ id: "a", modifiedTime: OLD }]));
        }),
        http.get("/api/files/:id/content", ({ params }) => {
          calls.content.push(String(params.id));
          return calls.failContent
            ? HttpResponse.json({ code: "internal", message: "Failed" }, { status: 500 })
            : new HttpResponse("x", { headers: { ETag: '"r"' } });
        }),
      );
      return calls;
    }

    function pinnedSync(): VaultSync {
      localStorage.setItem(VAULT_PIN_STORAGE_KEY, "1");
      return new VaultSync(client());
    }

    async function idle(sync: VaultSync) {
      await expect.poll(() => sync.getSnapshot().running).toBe(false);
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    it("runs one pass per sign-in, then only after the interval", async () => {
      const calls = countIndexRequests();
      const sync = pinnedSync();
      sync.runIfDue();
      await idle(sync);
      sync.runIfDue();
      await idle(sync);
      expect(calls.index).toBe(1);

      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + VAULT_SYNC_MIN_INTERVAL_MS });
      sync.runIfDue();
      await idle(sync);
      expect(calls.index).toBe(2);

      sync.reset();
      sync.runIfDue();
      await idle(sync);
      expect(calls.index).toBe(3);
    });

    it("tries again on the next return when a note failed", async () => {
      const calls = countIndexRequests();
      calls.failContent = true;
      const sync = pinnedSync();
      sync.runIfDue();
      await idle(sync);
      calls.failContent = false;
      sync.runIfDue();
      await idle(sync);
      expect(calls.index).toBe(2);
      expect(sync.getSnapshot().failed).toBe(0);
    });

    it("downloads the notes others changed from an index already at hand", async () => {
      const calls = countIndexRequests();
      const sync = pinnedSync();
      await sync.run();
      sync.runAfterChange(index([{ id: "new", modifiedTime: OLD }]));
      await idle(sync);
      expect(calls).toMatchObject({ index: 1, content: ["a", "new"] });
    });

    it("runs one later pass for changes reported without an index", async () => {
      const calls = countIndexRequests();
      const sync = pinnedSync();
      await sync.run();
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      sync.runAfterChange();
      sync.runAfterChange();
      await vi.advanceTimersByTimeAsync(VAULT_SYNC_CHANGE_INTERVAL_MS - 1000);
      expect(sync.getSnapshot().running).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(sync.getSnapshot().running).toBe(true);
      vi.useRealTimers();
      sync.stop();
      expect(calls.index).toBeLessThanOrEqual(2);
    });

    it("does nothing after a change when the vault is not pinned", async () => {
      const calls = countIndexRequests();
      const sync = new VaultSync(client());
      sync.runAfterChange(index([]));
      sync.runIfDue();
      expect(sync.getSnapshot().running).toBe(false);
      expect(calls.index).toBe(0);
    });
  });

  it("stops cleanly when unpinned mid-run", async () => {
    let started = 0;
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json(
          index(Array.from({ length: 20 }, (_, i) => ({ id: `n${i}`, modifiedTime: OLD }))),
        ),
      ),
      http.get("/api/files/:id/content", async () => {
        started += 1;
        await delay(20);
        return new HttpResponse("x", { headers: { ETag: '"r"' } });
      }),
    );
    const sync = new VaultSync(client());
    sync.setPinned(true);
    expect(localStorage.getItem(VAULT_PIN_STORAGE_KEY)).toBe("1");
    await expect.poll(() => started).toBeGreaterThan(0);
    sync.setPinned(false);
    expect(sync.getSnapshot()).toMatchObject({ pinned: false, running: false });
    expect(localStorage.getItem(VAULT_PIN_STORAGE_KEY)).toBeNull();
    const startedAtStop = started;
    await delay(80);
    expect(started).toBe(startedAtStop);
    expect(await readVaultState()).toBeUndefined();
  });
});
