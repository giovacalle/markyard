import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vite-plus/test";
import type { DriveNode } from "./api";
import {
  CACHE_STALE_TIMESTAMP,
  clearLocalCache,
  readAllCachedFolders,
  readAllPendingOps,
  writeCachedFile,
} from "./localCache";
import { makeLocalId } from "./localIds";
import { OpsQueue } from "./opsQueue";
import { SyncQueue } from "./syncQueue";
import { childrenKey, type FolderEntry, renameChild, removeChild } from "./treeCache";
import { readTemplates } from "./vaultDocuments";
import {
  ensureVaultFolder,
  folderSubtreeIds,
  listVaultFolderPaths,
  loadFolderChildren,
  matchFolderChild,
  resolveAttachmentsFolderId,
  resolveFolderInMap,
  resolveVaultFolder,
  resolveVaultFolderSync,
  withoutAttachmentsFolder,
} from "./vaultFolders";
import { nodesModifiedAt, startServer } from "./test-app";
import { setOnline } from "./test-online";

const server = startServer();

const MODIFIED = "2026-11-21T09:05:00.000Z";
const node = nodesModifiedAt(MODIFIED);
const ROOT: DriveNode = { id: "root-id", name: "Notes", kind: "folder", modifiedTime: MODIFIED };

function makeClient(rootChildren?: DriveNode[]): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["root"], ROOT);
  if (rootChildren !== undefined) {
    client.setQueryData(childrenKey(ROOT.id), rootChildren);
  }
  return client;
}

describe("matchFolderChild", () => {
  it("matches case-insensitively and prefers exact case regardless of order", () => {
    const lower = node("dir-lower", "templates", "folder");
    const exact = node("dir-exact", "Templates", "folder");
    const file = node("file-1", "Templates", "markdown");

    expect(matchFolderChild([file, lower, exact], "Templates")).toEqual(exact);
    expect(matchFolderChild([exact, lower], "templates")).toEqual(lower);
    expect(matchFolderChild([file, lower], "Templates")).toEqual(lower);
    expect(matchFolderChild([file], "Templates")).toBeUndefined();
  });
});

describe("resolveVaultFolderSync", () => {
  it("resolves single-segment, nested, and empty (vault root) paths with pathIds and nodes", () => {
    const meta = node("meta-id", "Meta", "folder");
    const templates = node("tpl-id", "Templates", "folder");
    const client = makeClient([meta]);
    client.setQueryData(childrenKey(meta.id), [templates]);

    expect(resolveVaultFolderSync(client, "Meta")).toEqual({
      status: "found",
      folder: meta,
      pathIds: [ROOT.id, meta.id],
      nodes: [meta],
    });
    expect(resolveVaultFolderSync(client, "/Meta/Templates/")).toEqual({
      status: "found",
      folder: templates,
      pathIds: [ROOT.id, meta.id, templates.id],
      nodes: [meta, templates],
    });
    expect(resolveVaultFolderSync(client, "", { allowEmpty: true })).toEqual({
      status: "found",
      folder: ROOT,
      pathIds: [ROOT.id],
      nodes: [],
    });
  });

  it("prefers exact case over case-insensitive matches at every level", () => {
    const metaLower = node("meta-lower", "meta", "folder");
    const metaExact = node("meta-exact", "Meta", "folder");
    const tplLower = node("tpl-lower", "templates", "folder");
    const tplExact = node("tpl-exact", "Templates", "folder");
    const client = makeClient([metaLower, metaExact]);
    client.setQueryData(childrenKey(metaLower.id), [node("wrong-tpl", "Templates", "folder")]);
    client.setQueryData(childrenKey(metaExact.id), [tplLower, tplExact]);

    const exact = resolveVaultFolderSync(client, "Meta/Templates");
    expect(exact).toEqual({
      status: "found",
      folder: tplExact,
      pathIds: [ROOT.id, metaExact.id, tplExact.id],
      nodes: [metaExact, tplExact],
    });

    const insensitive = resolveVaultFolderSync(client, "META/TEMPLATES");
    expect(insensitive).toEqual({
      status: "found",
      folder: node("wrong-tpl", "Templates", "folder"),
      pathIds: [ROOT.id, metaLower.id, "wrong-tpl"],
      nodes: [metaLower, node("wrong-tpl", "Templates", "folder")],
    });
  });

  it("reports missing at root or nested level with traversed pathIds", () => {
    const meta = node("meta-id", "Meta", "folder");
    const client = makeClient([meta]);
    client.setQueryData(childrenKey(meta.id), [node("other-id", "Other", "folder")]);

    expect(resolveVaultFolderSync(client, "Missing/Sub")).toEqual({
      status: "missing",
      pathIds: [ROOT.id],
      nodes: [],
      missingSegment: "Missing",
      missingSegments: ["Missing", "Sub"],
    });
    expect(resolveVaultFolderSync(client, "Meta/Templates/Daily")).toEqual({
      status: "missing",
      pathIds: [ROOT.id, meta.id],
      nodes: [meta],
      missingSegment: "Templates",
      missingSegments: ["Templates", "Daily"],
    });
  });

  it("reports unknown when root or an intermediate listing is not cached", () => {
    const emptyClient = new QueryClient();
    expect(resolveVaultFolderSync(emptyClient, "Meta/Templates")).toEqual({
      status: "unknown",
      pathIds: [],
      nodes: [],
      unloadedFolderId: null,
      remainingSegments: ["Meta", "Templates"],
    });

    const meta = node("meta-id", "Meta", "folder");
    const client = makeClient([meta]);
    expect(resolveVaultFolderSync(client, "Meta/Templates")).toEqual({
      status: "unknown",
      pathIds: [ROOT.id, meta.id],
      nodes: [meta],
      unloadedFolderId: meta.id,
      remainingSegments: ["Templates"],
    });
  });

  it("reflects ancestor renames and deletions on re-resolution", () => {
    const meta = node("meta-id", "Meta", "folder");
    const templates = node("tpl-id", "Templates", "folder");
    const client = makeClient([meta]);
    client.setQueryData(childrenKey(meta.id), [templates]);

    expect(resolveVaultFolderSync(client, "Meta/Templates").status).toBe("found");

    renameChild(client, meta.id, { ...meta, name: "Config" });
    expect(resolveVaultFolderSync(client, "Meta/Templates")).toMatchObject({
      status: "missing",
      pathIds: [ROOT.id],
      missingSegment: "Meta",
    });
    expect(resolveVaultFolderSync(client, "Config/Templates")).toMatchObject({
      status: "found",
      folder: templates,
      pathIds: [ROOT.id, meta.id, templates.id],
    });

    removeChild(client, meta.id);
    expect(resolveVaultFolderSync(client, "Config/Templates").status).toBe("missing");
  });
});

describe("resolveVaultFolder", () => {
  it("fetches missing intermediate listings online, caches them, and calls onCacheWrite", async () => {
    const meta = node("meta-id", "Meta", "folder");
    const templates = node("tpl-id", "Templates", "folder");
    const client = makeClient([meta]);
    const cacheWrites = vi.fn((write: () => void) => write());

    server.use(
      http.get("/api/folders/meta-id/children", () => HttpResponse.json({ nodes: [templates] })),
    );

    const res = await resolveVaultFolder(client, "meta/templates", { onCacheWrite: cacheWrites });
    expect(res).toEqual({
      status: "found",
      folder: templates,
      pathIds: [ROOT.id, meta.id, templates.id],
      nodes: [meta, templates],
    });
    expect(cacheWrites).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(childrenKey(meta.id))).toEqual([templates]);

    await vi.waitFor(async () => {
      const cached = await readAllCachedFolders();
      expect(cached.find((f) => f.folderId === meta.id)?.nodes).toEqual([templates]);
    });
  });

  it("returns unknown offline when an intermediate listing is not cached, with zero HTTP calls", async () => {
    const meta = node("meta-id", "Meta", "folder");
    const client = makeClient([meta]);
    setOnline(false);

    const res = await resolveVaultFolder(client, "Meta/Templates");
    expect(res).toEqual({
      status: "unknown",
      pathIds: [ROOT.id, meta.id],
      nodes: [meta],
      unloadedFolderId: meta.id,
      remainingSegments: ["Templates"],
    });
  });

  it("returns unknown when an online fetch fails", async () => {
    const meta = node("meta-id", "Meta", "folder");
    const client = makeClient([meta]);
    server.use(
      http.get("/api/folders/meta-id/children", () => new HttpResponse(null, { status: 500 })),
    );

    const res = await resolveVaultFolder(client, "Meta/Templates");
    expect(res).toEqual({
      status: "unknown",
      pathIds: [ROOT.id, meta.id],
      nodes: [meta],
      unloadedFolderId: meta.id,
      remainingSegments: ["Templates"],
    });
  });

  it("never fetches local: folder IDs over HTTP", async () => {
    const localMeta = node(makeLocalId(), "Meta", "folder");
    const client = makeClient([localMeta]);

    const res = await resolveVaultFolder(client, "Meta/Templates");
    expect(res).toEqual({
      status: "missing",
      pathIds: [ROOT.id, localMeta.id],
      nodes: [localMeta],
      missingSegment: "Templates",
      missingSegments: ["Templates"],
    });
  });

  it("refetches stale or invalidated intermediate listings online instead of reporting missing", async () => {
    const meta = node("meta-id", "Meta", "folder");
    const templates = node("tpl-id", "Templates", "folder");
    const brief = node("brief-id", "Brief.md", "markdown");
    const client = makeClient([meta]);
    client.setQueryData(childrenKey(meta.id), [], { updatedAt: CACHE_STALE_TIMESTAMP });
    await client.invalidateQueries({ queryKey: childrenKey(meta.id), exact: true });

    let metaFetches = 0;
    server.use(
      http.get("/api/folders/meta-id/children", () => {
        metaFetches += 1;
        return HttpResponse.json({ nodes: [templates] });
      }),
      http.get("/api/folders/tpl-id/children", () => HttpResponse.json({ nodes: [brief] })),
      http.get("/api/files/brief-id/content", () =>
        HttpResponse.text("# Brief\n", { headers: { ETag: '"r1"' } }),
      ),
    );

    const res = await resolveVaultFolder(client, "Meta/Templates");
    expect(res).toEqual({
      status: "found",
      folder: templates,
      pathIds: [ROOT.id, meta.id, templates.id],
      nodes: [meta, templates],
    });
    expect(metaFetches).toBe(1);

    // Subsequent call sees fresh cache and makes no extra fetch for Meta.
    const notes = await readTemplates(client, undefined, "Meta/Templates");
    expect(metaFetches).toBe(1);
    expect(notes.map((n) => n.name)).toEqual(["Brief.md"]);
  });

  it("refetches a stale target templates folder listing online", async () => {
    const meta = node("meta-id", "Meta", "folder");
    const templates = node("tpl-id", "Templates", "folder");
    const brief = node("brief-id", "Brief.md", "markdown");
    const client = makeClient([meta]);
    client.setQueryData(childrenKey(meta.id), [templates]);
    client.setQueryData(childrenKey(templates.id), [], { updatedAt: CACHE_STALE_TIMESTAMP });

    server.use(
      http.get("/api/folders/tpl-id/children", () => HttpResponse.json({ nodes: [brief] })),
      http.get("/api/files/brief-id/content", () =>
        HttpResponse.text("# Brief\n", { headers: { ETag: '"r1"' } }),
      ),
    );

    const notes = await readTemplates(client, undefined, "Meta/Templates");
    expect(notes.map((n) => n.name)).toEqual(["Brief.md"]);
  });

  it("falls back to stale cached listings for readTemplates when a refresh fails with 503", async () => {
    const meta = node("meta-id", "Meta", "folder");
    const templates = node("tpl-id", "Templates", "folder");
    const brief = node("brief-id", "Brief.md", "markdown");
    const client = makeClient([meta]);
    client.setQueryData(childrenKey(meta.id), [templates], { updatedAt: CACHE_STALE_TIMESTAMP });
    client.setQueryData(childrenKey(templates.id), [brief], { updatedAt: CACHE_STALE_TIMESTAMP });
    await writeCachedFile(brief.id, "# Cached brief\n", '"r1"');

    server.use(
      http.get("/api/folders/meta-id/children", () => new HttpResponse(null, { status: 503 })),
      http.get("/api/folders/tpl-id/children", () => new HttpResponse(null, { status: 503 })),
    );

    const notes = await readTemplates(client, undefined, "Meta/Templates");
    expect(notes).toEqual([{ id: brief.id, name: "Brief.md", text: "# Cached brief\n" }]);
  });

  it("defers root fetches under requireRootListing when unloaded or actively observed, but refetches an inactive invalidated root", async () => {
    const meta = node("meta-id", "Meta", "folder");
    const templates = node("tpl-id", "Templates", "folder");
    let rootFetches = 0;

    server.use(
      http.get("/api/folders/root-id/children", () => {
        rootFetches += 1;
        return HttpResponse.json({ nodes: [node("meta-id", "Archive", "folder")] });
      }),
    );

    // 1. Unloaded root listing defers with zero fetches.
    const unloadedClient = makeClient();
    const unloaded = await resolveVaultFolder(unloadedClient, "Meta/Templates", {
      requireRootListing: true,
    });
    expect(unloaded).toMatchObject({ status: "unknown", unloadedFolderId: ROOT.id });
    expect(rootFetches).toBe(0);

    // 2. Actively observed invalidated root listing defers to the active observer instead of
    // issuing a duplicate fetch.
    const activeClient = makeClient([meta]);
    activeClient.setQueryData(childrenKey(meta.id), [templates]);
    let releaseObserverFetch: (() => void) | null = null;
    const activeObserver = new QueryObserver(activeClient, {
      queryKey: childrenKey(ROOT.id),
      queryFn: async () => {
        await new Promise<void>((resolve) => {
          releaseObserverFetch = resolve;
        });
        return [meta];
      },
    });
    const unsub = activeObserver.subscribe(() => {});
    try {
      const invalidatePromise = activeClient.invalidateQueries({
        queryKey: childrenKey(ROOT.id),
        exact: true,
      });
      await vi.waitFor(() => {
        expect(releaseObserverFetch).not.toBeNull();
      });
      const whileActive = await resolveVaultFolder(activeClient, "Meta/Templates", {
        requireRootListing: true,
      });
      expect(whileActive).toMatchObject({ status: "found", folder: templates });
      expect(rootFetches).toBe(0);
      releaseObserverFetch!();
      await invalidatePromise;
    } finally {
      unsub();
    }

    // 3. Inactive invalidated root listing is refetched so ancestor renames are picked up.
    const inactiveClient = makeClient([meta]);
    inactiveClient.setQueryData(childrenKey(meta.id), [templates]);
    await inactiveClient.invalidateQueries({ queryKey: childrenKey(ROOT.id), exact: true });

    const afterRename = await resolveVaultFolder(inactiveClient, "Meta/Templates", {
      requireRootListing: true,
    });
    expect(rootFetches).toBe(1);
    expect(afterRename).toMatchObject({ status: "missing", missingSegment: "Meta" });
  });
});

describe("loadFolderChildren", () => {
  it("rejects only the aborting caller and lets the shared fetch finish for the others", async () => {
    const fresh = [node("fresh-id", "Fresh", "folder")];
    let release: (() => void) | null = null;
    server.use(
      http.get("/api/folders/root-id/children", async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return HttpResponse.json({ nodes: fresh });
      }),
    );
    const client = makeClient();
    client.setQueryData(childrenKey(ROOT.id), [node("meta-id", "Meta", "folder")], {
      updatedAt: CACHE_STALE_TIMESTAMP,
    });

    const waiting = loadFolderChildren(client, ROOT.id);
    const controller = new AbortController();
    const aborting = loadFolderChildren(client, ROOT.id, { signal: controller.signal });
    await vi.waitFor(() => {
      expect(release).not.toBeNull();
    });
    controller.abort();
    await expect(aborting).rejects.toMatchObject({ name: "AbortError" });

    release!();
    await expect(waiting).resolves.toEqual(fresh);
    expect(client.getQueryState(childrenKey(ROOT.id))).toMatchObject({
      status: "success",
      fetchStatus: "idle",
      data: fresh,
    });
  });

  it("does not write a listing to IndexedDB when the local cache was cleared while it was in flight", async () => {
    let release: (() => void) | null = null;
    server.use(
      http.get("/api/folders/root-id/children", async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return HttpResponse.json({ nodes: [node("secret-id", "Secret", "folder")] });
      }),
    );
    const client = makeClient();

    // No caller signal, so nothing cancels the request at sign out.
    const loading = loadFolderChildren(client, ROOT.id);
    await vi.waitFor(() => {
      expect(release).not.toBeNull();
    });
    await clearLocalCache();

    release!();
    await loading;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await readAllCachedFolders()).toEqual([]);
  });

  it("does not write a templates listing abandoned at sign out to IndexedDB", async () => {
    let release: (() => void) | null = null;
    server.use(
      http.get("/api/folders/root-id/children", async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return HttpResponse.json({ nodes: [node("templates-id", "Templates", "folder")] });
      }),
    );
    const client = makeClient();

    const controller = new AbortController();
    const reading = readTemplates(client, controller.signal);
    await vi.waitFor(() => {
      expect(release).not.toBeNull();
    });
    // The dialog closes at sign out: it stops waiting, but the shared listing keeps going.
    controller.abort();
    await reading.catch(() => undefined);
    await clearLocalCache();

    release!();
    await vi.waitFor(() => {
      expect(client.getQueryState(childrenKey(ROOT.id))?.fetchStatus).toBe("idle");
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await readAllCachedFolders()).toEqual([]);
  });
});

describe("resolveVaultFolder shared root refresh", () => {
  it("answers unknown, not missing, when a tree joining the root refresh unmounts and reverts it", async () => {
    let release: (() => void) | null = null;
    server.use(
      http.get("/api/folders/root-id/children", async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return HttpResponse.json({ nodes: [node("meta-id", "Meta", "folder")] });
      }),
    );
    // The stale cached listing predates the "Meta" folder.
    const client = makeClient();
    client.setQueryData(childrenKey(ROOT.id), [node("old-id", "Old", "folder")], {
      updatedAt: CACHE_STALE_TIMESTAMP,
    });

    const resolving = resolveVaultFolder(client, "Meta", { requireRootListing: true });
    await vi.waitFor(() => {
      expect(release).not.toBeNull();
    });
    // A tree mounts mid-fetch, joins it, then unmounts: TanStack cancels the fetch with revert.
    const tree = new QueryObserver(client, {
      queryKey: childrenKey(ROOT.id),
      queryFn: async () => [] as DriveNode[],
    });
    tree.subscribe(() => {})();

    try {
      await expect(resolving).resolves.toMatchObject({
        status: "unknown",
        unloadedFolderId: ROOT.id,
      });
    } finally {
      release!();
    }
  });
});

describe("ensureVaultFolder", () => {
  it("returns the vault root without network calls when path is empty", async () => {
    const client = makeClient([]);
    const syncQueue = new SyncQueue(client);
    const opsQueue = new OpsQueue(client, syncQueue);

    const ensured = await ensureVaultFolder(client, opsQueue, ROOT, "  ");
    expect(ensured).toEqual({
      folder: ROOT,
      pathIds: [ROOT.id],
      nodes: [],
      created: false,
    });
  });

  it("creates missing nested segments online in order and reuses existing prefixes", async () => {
    const client = makeClient([]);
    const syncQueue = new SyncQueue(client);
    const opsQueue = new OpsQueue(client, syncQueue);
    const created: { parentId: string; name: string }[] = [];

    server.use(
      http.post("/api/folders/:parentId/folders", async ({ params, request }) => {
        const body = (await request.json()) as { name: string };
        created.push({ parentId: String(params.parentId), name: body.name });
        const id = body.name === "Journal" ? "journal-id" : "daily-id";
        return HttpResponse.json(node(id, body.name, "folder"), { status: 201 });
      }),
    );

    const first = await ensureVaultFolder(client, opsQueue, ROOT, "Journal/Daily");
    expect(created).toEqual([
      { parentId: ROOT.id, name: "Journal" },
      { parentId: "journal-id", name: "Daily" },
    ]);
    expect(first).toEqual({
      folder: node("daily-id", "Daily", "folder"),
      pathIds: [ROOT.id, "journal-id", "daily-id"],
      nodes: [node("journal-id", "Journal", "folder"), node("daily-id", "Daily", "folder")],
      created: true,
    });

    // Second call finds both segments in cache without creating anything.
    const second = await ensureVaultFolder(client, opsQueue, ROOT, "journal/daily");
    expect(second).toEqual({
      folder: node("daily-id", "Daily", "folder"),
      pathIds: [ROOT.id, "journal-id", "daily-id"],
      nodes: [node("journal-id", "Journal", "folder"), node("daily-id", "Daily", "folder")],
      created: false,
    });
    expect(created).toHaveLength(2);
  });

  it("adopts an existing remote parent on 409 conflict and resolves existing children inside it", async () => {
    // Stale root cache does not know "Journal" already exists on Drive.
    const client = makeClient([]);
    const syncQueue = new SyncQueue(client);
    const opsQueue = new OpsQueue(client, syncQueue);
    const journal = node("journal-remote", "Journal", "folder");
    const daily = node("daily-remote", "Daily", "folder");

    server.use(
      http.post("/api/folders/root-id/folders", () =>
        HttpResponse.json({ code: "name_exists", message: "Exists" }, { status: 409 }),
      ),
      http.get("/api/folders/root-id/children", () => HttpResponse.json({ nodes: [journal] })),
      http.get("/api/folders/journal-remote/children", () => HttpResponse.json({ nodes: [daily] })),
    );

    const ensured = await ensureVaultFolder(client, opsQueue, ROOT, "Journal/Daily");
    expect(ensured).toEqual({
      folder: daily,
      pathIds: [ROOT.id, journal.id, daily.id],
      nodes: [journal, daily],
      created: false,
    });
  });

  it("queues nested folder creations offline with adoptExistingOnConflict and replays on reconnect", async () => {
    const client = makeClient([]);
    const syncQueue = new SyncQueue(client);
    const opsQueue = new OpsQueue(client, syncQueue);
    setOnline(false);

    const ensured = await ensureVaultFolder(client, opsQueue, ROOT, "Journal/Daily");
    expect(ensured.created).toBe(true);
    expect(ensured.nodes.map((n) => n.name)).toEqual(["Journal", "Daily"]);
    expect(ensured.pathIds).toHaveLength(3);

    const ops = await readAllPendingOps();
    expect(ops).toHaveLength(2);
    expect(ops[0]).toMatchObject({
      kind: "create_folder",
      parentId: ROOT.id,
      name: "Journal",
      adoptExistingOnConflict: true,
    });
    expect(ops[1]).toMatchObject({
      kind: "create_folder",
      parentId: ops[0].targetId,
      name: "Daily",
      adoptExistingOnConflict: true,
    });

    // Reconnect: Journal already exists (409 adopt preferring exact case over `journal`), and
    // Daily gets created under the adopted ID.
    const journalRemote = node("journal-real", "Journal", "folder");
    const dailyRemote = node("daily-real", "Daily", "folder");
    const postCalls: { parentId: string; name: string }[] = [];
    server.use(
      http.post("/api/folders/:parentId/folders", async ({ params, request }) => {
        const body = (await request.json()) as { name: string };
        postCalls.push({ parentId: String(params.parentId), name: body.name });
        if (params.parentId === ROOT.id) {
          return HttpResponse.json({ code: "name_exists", message: "Exists" }, { status: 409 });
        }
        return HttpResponse.json(dailyRemote, { status: 201 });
      }),
      http.get("/api/folders/root-id/children", () =>
        HttpResponse.json({ nodes: [node("journal-lower", "journal", "folder"), journalRemote] }),
      ),
      http.get("/api/folders/journal-real/children", () => HttpResponse.json({ nodes: [] })),
    );

    setOnline(true);
    await opsQueue.flushAll();

    expect(postCalls).toEqual([
      { parentId: ROOT.id, name: "Journal" },
      { parentId: "journal-real", name: "Daily" },
    ]);
    expect(await readAllPendingOps()).toHaveLength(0);
  });

  it("adopts a case-differing remote folder on reconnect without creating a duplicate and keeps siblings", async () => {
    const journal = node("journal-id", "Journal", "folder");
    const remoteDaily = node("daily-lower", "daily", "folder");
    const remoteTemplates = node("tpl-sibling", "Templates", "folder");
    const client = makeClient([journal]);
    const syncQueue = new SyncQueue(client);
    const opsQueue = new OpsQueue(client, syncQueue);
    setOnline(false);

    // Offline while Journal's listing is uncached: Daily is queued locally.
    const ensured = await ensureVaultFolder(client, opsQueue, ROOT, "Journal/Daily");
    expect(ensured.created).toBe(true);
    expect(ensured.pathIds[0]).toBe(ROOT.id);
    expect(ensured.pathIds[1]).toBe(journal.id);
    expect(ensured.folder.name).toBe("Daily");

    const ops = await readAllPendingOps();
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      kind: "create_folder",
      parentId: journal.id,
      name: "Daily",
      adoptExistingOnConflict: true,
    });

    // Reconnect: Drive already has `Journal/daily` and sibling `Journal/Templates`.
    const postCalls: { parentId: string; name: string }[] = [];
    server.use(
      http.get("/api/folders/journal-id/children", () =>
        HttpResponse.json({ nodes: [remoteDaily, remoteTemplates] }),
      ),
      http.post("/api/folders/:parentId/folders", async ({ params, request }) => {
        const body = (await request.json()) as { name: string };
        postCalls.push({ parentId: String(params.parentId), name: body.name });
        return HttpResponse.json(node("dup-daily", body.name, "folder"), { status: 201 });
      }),
    );

    setOnline(true);
    await opsQueue.flushAll();

    expect(postCalls).toEqual([]);
    expect(await readAllPendingOps()).toHaveLength(0);
    expect(resolveVaultFolderSync(client, "Journal/Daily")).toMatchObject({
      status: "found",
      folder: remoteDaily,
    });
    expect(resolveVaultFolderSync(client, "Journal/Templates")).toMatchObject({
      status: "found",
      folder: remoteTemplates,
    });
  });

  it("refetches a stale parent listing online before creating a subfolder", async () => {
    const journal = node("journal-id", "Journal", "folder");
    const daily = node("daily-id", "daily", "folder");
    const client = makeClient([journal]);
    client.setQueryData(childrenKey(journal.id), [], { updatedAt: CACHE_STALE_TIMESTAMP });
    const syncQueue = new SyncQueue(client);
    const opsQueue = new OpsQueue(client, syncQueue);

    server.use(
      http.get("/api/folders/journal-id/children", () => HttpResponse.json({ nodes: [daily] })),
    );

    const ensured = await ensureVaultFolder(client, opsQueue, ROOT, "Journal/Daily");
    expect(ensured).toEqual({
      folder: daily,
      pathIds: [ROOT.id, journal.id, daily.id],
      nodes: [journal, daily],
      created: false,
    });
  });

  it("adopts nested case-differing remote folders on reconnect when neither level was cached offline", async () => {
    const client = makeClient(); // root listing uncached
    const syncQueue = new SyncQueue(client);
    const opsQueue = new OpsQueue(client, syncQueue);
    setOnline(false);

    const ensured = await ensureVaultFolder(client, opsQueue, ROOT, "Journal/Daily");
    expect(ensured.created).toBe(true);
    expect(await readAllPendingOps()).toHaveLength(2);

    const remoteJournal = node("journal-lower", "journal", "folder");
    const remoteDaily = node("daily-lower", "daily", "folder");
    const postCalls: { parentId: string; name: string }[] = [];
    server.use(
      http.get("/api/folders/root-id/children", () =>
        HttpResponse.json({ nodes: [remoteJournal] }),
      ),
      http.get("/api/folders/journal-lower/children", () =>
        HttpResponse.json({ nodes: [remoteDaily] }),
      ),
      http.post("/api/folders/:parentId/folders", async ({ params, request }) => {
        const body = (await request.json()) as { name: string };
        postCalls.push({ parentId: String(params.parentId), name: body.name });
        return HttpResponse.json(node("dup-id", body.name, "folder"), { status: 201 });
      }),
    );

    setOnline(true);
    await opsQueue.flushAll();

    expect(postCalls).toEqual([]);
    expect(await readAllPendingOps()).toHaveLength(0);
    expect(resolveVaultFolderSync(client, "Journal/Daily")).toMatchObject({
      status: "found",
      folder: remoteDaily,
      pathIds: [ROOT.id, remoteJournal.id, remoteDaily.id],
    });
  });
});

describe("resolveFolderInMap, resolveAttachmentsFolderId and withoutAttachmentsFolder", () => {
  function folderMap(entries: FolderEntry[]): Map<string, FolderEntry> {
    return new Map(entries.map((entry) => [entry.id, entry]));
  }

  it("resolves nested folder paths case-insensitively with exact case preferred", () => {
    const folders = folderMap([
      { id: "root-id", name: "Notes", parentId: null },
      { id: "assets-lower", name: "assets", parentId: "root-id" },
      { id: "assets-exact", name: "Assets", parentId: "root-id" },
      { id: "img-lower", name: "images", parentId: "assets-exact" },
      { id: "img-exact", name: "Images", parentId: "assets-exact" },
      { id: "img-under-lower", name: "Images", parentId: "assets-lower" },
    ]);

    expect(resolveFolderInMap(folders, "root-id", "Assets/Images")).toEqual({
      folder: { id: "img-exact", name: "Images", parentId: "assets-exact" },
      pathIds: ["root-id", "assets-exact", "img-exact"],
      nodes: [
        { id: "assets-exact", name: "Assets", parentId: "root-id" },
        { id: "img-exact", name: "Images", parentId: "assets-exact" },
      ],
    });

    expect(resolveFolderInMap(folders, "root-id", "ASSETS/IMAGES")?.folder.id).toBe(
      "img-under-lower",
    );
    expect(resolveFolderInMap(folders, "root-id", "Assets/MISSING")).toBeNull();
    expect(resolveFolderInMap(folders, "root-id", "Assets//Images")).toBeNull();
  });

  it("hides only the resolved nested attachments folder and its descendants while keeping parent visible", () => {
    const folders = folderMap([
      { id: "root-id", name: "Notes", parentId: null },
      { id: "assets-id", name: "Assets", parentId: "root-id" },
      { id: "images-id", name: "Images", parentId: "assets-id" },
      { id: "sub-id", name: "2026", parentId: "images-id" },
      { id: "icons-id", name: "Icons", parentId: "assets-id" },
      { id: "root-images", name: "Images", parentId: "root-id" },
    ]);

    expect([...folderSubtreeIds(folders, "images-id")]).toEqual(["images-id", "sub-id"]);

    const visible = withoutAttachmentsFolder(folders, "root-id", "assets/images");
    expect([...visible.keys()]).toEqual(["root-id", "assets-id", "icons-id", "root-images"]);
  });

  it("resolves attachments folder id from cached listings even when root query is absent", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(childrenKey("root-id"), [
      node("assets-id", "Assets", "folder"),
      node("root-images", "Images", "folder"),
    ]);
    client.setQueryData(childrenKey("assets-id"), [
      node("img-lower", "images", "folder"),
      node("img-exact", "Images", "folder"),
    ]);

    expect(resolveAttachmentsFolderId(client, "root-id", "Assets/Images")).toBe("img-exact");
    expect(resolveAttachmentsFolderId(client, "root-id", "assets/IMAGES")).toBe("img-lower");
    expect(resolveAttachmentsFolderId(client, "root-id", "Assets/Missing")).toBeNull();
  });
});

describe("listVaultFolderPaths", () => {
  it("lists root and nested folders as sorted vault-relative paths without the vault root", () => {
    const folders = new Map<string, FolderEntry>([
      [ROOT.id, { id: ROOT.id, name: ROOT.name, parentId: null }],
      ["meta", { id: "meta", name: "Meta", parentId: ROOT.id }],
      ["tpl", { id: "tpl", name: "Templates", parentId: "meta" }],
      ["journal", { id: "journal", name: "Journal", parentId: ROOT.id }],
      ["daily", { id: "daily", name: "Daily", parentId: "journal" }],
      ["att", { id: "att", name: "_attachments", parentId: ROOT.id }],
      ["deep", { id: "deep", name: "2026", parentId: "daily" }],
    ]);

    expect(listVaultFolderPaths(folders, ROOT.id)).toEqual([
      "_attachments",
      "Journal",
      "Journal/Daily",
      "Journal/Daily/2026",
      "Meta",
      "Meta/Templates",
    ]);
  });

  it("works when rootId is absent from the map, deduplicates identical paths, and skips orphans, cycles, and unaddressable names", () => {
    const folders = new Map<string, FolderEntry>([
      ["meta", { id: "meta", name: "Meta", parentId: ROOT.id }],
      ["meta-dup", { id: "meta-dup", name: "Meta", parentId: ROOT.id }],
      ["slash", { id: "slash", name: "A/B", parentId: ROOT.id }],
      ["slash-child", { id: "slash-child", name: "Sub", parentId: "slash" }],
      ["padded", { id: "padded", name: " Padded ", parentId: ROOT.id }],
      ["dot", { id: "dot", name: "..", parentId: ROOT.id }],
      ["orphan", { id: "orphan", name: "Orphan", parentId: "missing-parent" }],
      ["cyc-a", { id: "cyc-a", name: "A", parentId: "cyc-b" }],
      ["cyc-b", { id: "cyc-b", name: "B", parentId: "cyc-a" }],
    ]);

    expect(listVaultFolderPaths(folders, ROOT.id)).toEqual(["Meta"]);
  });
});
