import { QueryClient } from "@tanstack/react-query";
import { HttpResponse, http } from "msw";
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
import type { DriveNode } from "./api";
import { DriveChanges, MAX_RECENT_CHANGES } from "./driveChanges";
import {
  readChangesState,
  updateChangesState,
  upsertPendingWrite,
  writeCachedSession,
} from "./localCache";
import * as localCache from "./localCache";
import { clearSelfWrites, markSelfWrite } from "./selfWrites";
import { childrenKey } from "./treeCache";

const server = setupServer();

beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  vi.restoreAllMocks();
  server.resetHandlers();
  clearSelfWrites();
});
afterAll(() => server.close());
// Changes state is scoped to the signed-in account.
beforeEach(() => writeCachedSession("owner@example.com"));

const T0 = "2026-11-20T12:00:00.000Z";

function node(id: string, name: string, kind: DriveNode["kind"] = "markdown"): DriveNode {
  return { id, name, kind, modifiedTime: T0 };
}

function change(fileId: string, parentIds: string[], extra: Record<string, unknown> = {}) {
  return {
    fileId,
    removed: false,
    time: new Date().toISOString(),
    node: node(fileId, `${fileId}.md`),
    parentIds,
    ...extra,
  };
}

function seededClient(): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["root"], node("root", "Notes", "folder"));
  client.setQueryData(childrenKey("root"), [node("a", "a.md"), node("sub", "Sub", "folder")]);
  client.setQueryData(childrenKey("sub"), [node("b", "b.md")]);
  client.setQueryData(childrenKey("other"), [node("c", "c.md")]);
  return client;
}

function isInvalidated(client: QueryClient, folderId: string): boolean {
  return client.getQueryState(childrenKey(folderId))?.isInvalidated ?? false;
}

describe("DriveChanges", () => {
  it("runs one follow-up poll for triggers that arrive while a poll is running", async () => {
    await updateChangesState({ startPageToken: "t1" });
    let changesCalls = 0;
    server.use(
      http.get("/api/changes", () => {
        changesCalls += 1;
        return HttpResponse.json({ nextPageToken: "t1", hasMore: false, changes: [] });
      }),
    );
    const changes = new DriveChanges(seededClient());
    const first = changes.poll();
    const second = changes.poll();
    const third = changes.poll();
    expect(third).toBe(second);
    await Promise.all([first, second, third]);
    expect(changesCalls).toBe(2);
  });

  it.each([
    ["delta", "/api/changes?pageToken=t1", 30_000],
    ["snapshot", "/api/vault/index", 120_000],
  ] as const)(
    "gives up on a hanging %s request so later polls run (#225)",
    async (mode, path, limit) => {
      await updateChangesState({ startPageToken: "t1" });
      const timers: { ms: number; controller: AbortController }[] = [];
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const controller = new AbortController();
        timers.push({ ms, controller });
        return controller.signal;
      });
      const requested: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
        requested.push(input as string);
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason as Error));
        });
      });
      const changes = new DriveChanges(seededClient());
      changes.setMode(mode);
      void changes.poll();
      await expect.poll(() => requested).toEqual([path]);
      void changes.poll();
      expect(timers.map((timer) => timer.ms)).toEqual([limit]);

      timers[0].controller.abort(new DOMException("Timed out", "TimeoutError"));
      await expect.poll(() => requested).toEqual([path, path]);
    },
  );

  it("initializes the page token from start-token when none is stored", async () => {
    let changesCalls = 0;
    server.use(
      http.get("/api/changes/start-token", () => HttpResponse.json({ startPageToken: "t1" })),
      http.get("/api/changes", () => {
        changesCalls += 1;
        return HttpResponse.json({ nextPageToken: "t1", hasMore: false, changes: [] });
      }),
    );
    const changes = new DriveChanges(seededClient());
    await changes.poll();
    expect((await readChangesState())?.startPageToken).toBe("t1");
    expect(changesCalls).toBe(0);
  });

  it("writes nothing to storage when the feed has nothing new", async () => {
    await updateChangesState({ startPageToken: "t1" });
    let next = "t1";
    server.use(
      http.get("/api/changes", () =>
        HttpResponse.json({ nextPageToken: next, hasMore: false, changes: [] }),
      ),
    );
    const changes = new DriveChanges(seededClient());
    const write = vi.spyOn(localCache, "updateChangesState");
    await changes.poll();
    expect(write).not.toHaveBeenCalled();
    next = "t2";
    await changes.poll();
    expect((await readChangesState())?.startPageToken).toBe("t2");
  });

  it.each([
    ["renamed", { node: node("b", "other name.md"), parentIds: ["sub"] }, ["sub"]],
    ["moved", { node: node("b", "b.md"), parentIds: ["other"] }, ["sub", "other"]],
    ["deleted", { removed: true, node: undefined, parentIds: [] }, ["sub"]],
    ["only saved", { node: node("b", "b.md"), parentIds: ["sub"] }, []],
  ])("refreshes the right folders when a note we just saved is %s", async (_name, extra, stale) => {
    await updateChangesState({ startPageToken: "t1" });
    server.use(
      http.get("/api/changes", () =>
        HttpResponse.json({
          nextPageToken: "t2",
          hasMore: false,
          changes: [change("b", ["sub"], extra)],
        }),
      ),
    );
    const client = seededClient();
    const changes = new DriveChanges(client);
    markSelfWrite("b");
    await changes.poll();
    expect(["root", "sub", "other"].filter((id) => isInvalidated(client, id))).toEqual(stale);
    expect(changes.getSnapshot().recent).toEqual([]);
  });

  it("does not claim to see every change while the feed fails, and catches up after", async () => {
    let failing = true;
    server.use(
      http.get("/api/changes/start-token", () =>
        failing ? HttpResponse.error() : HttpResponse.json({ startPageToken: "t1" }),
      ),
      http.get("/api/changes", () =>
        failing
          ? HttpResponse.error()
          : HttpResponse.json({ nextPageToken: "t1", hasMore: false, changes: [] }),
      ),
    );
    const client = seededClient();
    const changes = new DriveChanges(client);
    await changes.poll();
    expect(changes.seesEveryChange()).toBe(false);
    failing = false;
    await changes.poll();
    expect(changes.seesEveryChange()).toBe(true);
    // Changes made before the feed's start are not in it.
    expect(isInvalidated(client, "sub")).toBe(true);

    failing = true;
    await changes.poll();
    expect(changes.seesEveryChange()).toBe(false);
    failing = false;
    await changes.poll();
    expect(changes.seesEveryChange()).toBe(true);
  });

  it("reports changes by others to the offline vault, but not our own writes", async () => {
    await updateChangesState({ startPageToken: "t1" });
    let fileId = "a";
    server.use(
      http.get("/api/changes", () =>
        HttpResponse.json({
          nextPageToken: `after-${fileId}`,
          hasMore: false,
          changes: [change(fileId, ["root"])],
        }),
      ),
    );
    const changes = new DriveChanges(seededClient());
    const onVaultChange = vi.fn();
    changes.setHooks({ onVaultChange });
    markSelfWrite("a");
    await changes.poll();
    expect(onVaultChange).not.toHaveBeenCalled();
    fileId = "b";
    await changes.poll();
    expect(onVaultChange).toHaveBeenCalledTimes(1);
  });

  it("invalidates only the folders a change touches and records the note as recent", async () => {
    await updateChangesState({ startPageToken: "t1" });
    const seen: string[] = [];
    server.use(
      http.get("/api/changes", ({ request }) => {
        seen.push(new URL(request.url).searchParams.get("pageToken") ?? "");
        return HttpResponse.json({
          nextPageToken: "t2",
          hasMore: false,
          changes: [change("b", ["sub"]), change("outside", ["elsewhere"])],
        });
      }),
    );
    const client = seededClient();
    const changes = new DriveChanges(client);
    await changes.poll();

    expect(seen).toEqual(["t1"]);
    expect(isInvalidated(client, "sub")).toBe(true);
    expect(isInvalidated(client, "root")).toBe(false);
    expect(isInvalidated(client, "other")).toBe(false);
    expect(changes.getSnapshot().recent.map((entry) => entry.id)).toEqual(["b"]);
    expect((await readChangesState())?.startPageToken).toBe("t2");
  });

  it("invalidates both the old and the new folder when a note moves", async () => {
    await updateChangesState({ startPageToken: "t1" });
    server.use(
      http.get("/api/changes", () =>
        HttpResponse.json({ nextPageToken: "t2", hasMore: false, changes: [change("a", ["sub"])] }),
      ),
    );
    const client = seededClient();
    await new DriveChanges(client).poll();
    expect(isInvalidated(client, "root")).toBe(true);
    expect(isInvalidated(client, "sub")).toBe(true);
    expect(isInvalidated(client, "other")).toBe(false);
  });

  it("skips our own writes", async () => {
    await updateChangesState({ startPageToken: "t1" });
    markSelfWrite("b");
    server.use(
      http.get("/api/changes", () =>
        HttpResponse.json({ nextPageToken: "t2", hasMore: false, changes: [change("b", ["sub"])] }),
      ),
    );
    const client = seededClient();
    const changes = new DriveChanges(client);
    await changes.poll();
    expect(isInvalidated(client, "sub")).toBe(false);
    expect(changes.getSnapshot().recent).toEqual([]);
  });

  it("caps the recent list", async () => {
    await updateChangesState({ startPageToken: "t1" });
    const many = Array.from({ length: MAX_RECENT_CHANGES + 5 }, (_, i) =>
      change(`n${i}`, ["root"]),
    );
    server.use(
      http.get("/api/changes", () =>
        HttpResponse.json({ nextPageToken: "t2", hasMore: false, changes: many }),
      ),
    );
    const changes = new DriveChanges(seededClient());
    await changes.poll();
    expect(changes.getSnapshot().recent).toHaveLength(MAX_RECENT_CHANGES);
  });

  it("points a renamed note's entry at its new id before the stored list is loaded", async () => {
    await updateChangesState({
      recent: [
        { id: "a", name: "a.md", parentId: "root", time: T0 },
        { id: "b", name: "b.md", parentId: "sub", time: T0 },
      ],
    });
    const changes = new DriveChanges(seededClient());
    await changes.renameNote("a", { id: "a2", name: "renamed.md" });
    await changes.renameNote("missing", { id: "c", name: "c.md" });
    const expected = [
      { id: "a2", name: "renamed.md", parentId: "root", time: T0 },
      { id: "b", name: "b.md", parentId: "sub", time: T0 },
    ];
    expect(changes.getSnapshot().recent).toEqual(expected);
    expect((await readChangesState())?.recent).toEqual(expected);
  });

  it("drops a stale entry that already holds a renamed note's new id", async () => {
    await updateChangesState({
      recent: [
        { id: "a", name: "a.md", parentId: "root", time: T0 },
        { id: "b", name: "b.md", parentId: "root", time: T0 },
      ],
    });
    const changes = new DriveChanges(seededClient());
    await changes.renameNote("a", { id: "b", name: "b.md" });
    const expected = [{ id: "b", name: "b.md", parentId: "root", time: T0 }];
    expect(changes.getSnapshot().recent).toEqual(expected);
    expect((await readChangesState())?.recent).toEqual(expected);
  });

  it("re-initializes on 410 token_expired and refreshes the cached folders", async () => {
    await updateChangesState({ startPageToken: "old" });
    server.use(
      http.get("/api/changes", () =>
        HttpResponse.json({ code: "token_expired", message: "Expired" }, { status: 410 }),
      ),
      http.get("/api/changes/start-token", () => HttpResponse.json({ startPageToken: "fresh" })),
    );
    const client = seededClient();
    await new DriveChanges(client).poll();
    expect((await readChangesState())?.startPageToken).toBe("fresh");
    expect(isInvalidated(client, "root")).toBe(true);
    expect(isInvalidated(client, "sub")).toBe(true);
  });

  it("reports the open note when Drive's text differs from ours", async () => {
    await updateChangesState({ startPageToken: "t1" });
    server.use(
      http.get("/api/changes", () =>
        HttpResponse.json({
          nextPageToken: "t2",
          hasMore: false,
          changes: [change("a", ["root"])],
        }),
      ),
      http.get(
        "/api/files/a/content",
        () => new HttpResponse("theirs", { headers: { ETag: '"r2"' } }),
      ),
    );
    const client = seededClient();
    client.setQueryData(["files", "a", "content"], { text: "mine", revision: '"r1"' });
    const changes = new DriveChanges(client);
    changes.setOpenFileId("a");
    await changes.poll();
    expect(changes.getSnapshot().external?.fileId).toBe("a");

    changes.dismissExternal("a");
    expect(changes.getSnapshot().external).toBeNull();
  });

  it("does not report the open note when only our own upload changed it", async () => {
    await updateChangesState({ startPageToken: "t1" });
    markSelfWrite("a");
    server.use(
      http.get("/api/changes", () =>
        HttpResponse.json({
          nextPageToken: "t2",
          hasMore: false,
          changes: [change("a", ["root"])],
        }),
      ),
      http.get(
        "/api/files/a/content",
        () => new HttpResponse("same", { headers: { ETag: '"r2"' } }),
      ),
    );
    const client = seededClient();
    client.setQueryData(["files", "a", "content"], { text: "same", revision: '"r2"' });
    const changes = new DriveChanges(client);
    changes.setOpenFileId("a");
    await changes.poll();
    expect(changes.getSnapshot().external).toBeNull();
  });

  it("reports the open note against a queued edit's base, not the edit itself", async () => {
    await updateChangesState({ startPageToken: "t1" });
    await upsertPendingWrite("a", "local edit", '"r1"', "base");
    server.use(
      http.get("/api/changes", () =>
        HttpResponse.json({
          nextPageToken: "t2",
          hasMore: false,
          changes: [change("a", ["root"])],
        }),
      ),
      http.get(
        "/api/files/a/content",
        () => new HttpResponse("someone else", { headers: { ETag: '"r9"' } }),
      ),
    );
    const changes = new DriveChanges(seededClient());
    changes.setOpenFileId("a");
    await changes.poll();
    expect(changes.getSnapshot().external?.fileId).toBe("a");
  });

  it("forgets the account on reset", async () => {
    await updateChangesState({ startPageToken: "t1" });
    server.use(
      http.get("/api/changes", () =>
        HttpResponse.json({
          nextPageToken: "t2",
          hasMore: false,
          changes: [change("a", ["root"])],
        }),
      ),
    );
    const changes = new DriveChanges(seededClient());
    await changes.poll();
    expect(changes.getSnapshot().recent).toHaveLength(1);
    changes.reset();
    expect(changes.getSnapshot().recent).toEqual([]);
  });

  it("recognizes notes inside folders added to the vault in the same poll batch", async () => {
    await updateChangesState({ startPageToken: "t1" });
    server.use(
      http.get("/api/changes", () =>
        HttpResponse.json({
          nextPageToken: "t2",
          hasMore: false,
          changes: [
            // Intentionally ordered child-before-parent to verify order independence.
            change("look", ["styles"], { name: "look.md", time: "2026-11-20T12:00:00.000Z" }),
            {
              fileId: "styles",
              removed: false,
              time: "2026-11-20T12:00:00.000Z",
              parentIds: ["meta"],
              node: {
                id: "styles",
                name: "Styles",
                kind: "folder",
                modifiedTime: "2026-11-20T12:00:00.000Z",
              },
            },
            {
              fileId: "meta",
              removed: false,
              time: "2026-11-20T12:00:00.000Z",
              parentIds: ["root"],
              node: {
                id: "meta",
                name: "Meta",
                kind: "folder",
                modifiedTime: "2026-11-20T12:00:00.000Z",
              },
            },
          ],
        }),
      ),
    );
    const client = seededClient();
    const changes = new DriveChanges(client);
    await changes.poll();
    expect(changes.getSnapshot().recent).toEqual([
      {
        id: "look",
        name: "look.md",
        parentId: "styles",
        time: "2026-11-20T12:00:00.000Z",
      },
    ]);
    expect(client.getQueryState(childrenKey("root"))?.isInvalidated).toBe(true);
  });
});
