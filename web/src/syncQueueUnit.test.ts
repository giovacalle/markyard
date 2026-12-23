import { QueryClient } from "@tanstack/react-query";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vite-plus/test";
import { ApiError, fetchContent } from "./api";
import {
  deleteCachedRemoteFile,
  deleteCachedSubtree,
  deletePendingWrite,
  readCachedFile,
  readPendingWrite,
  upsertPendingWrite,
  writeCachedFile,
  writeCachedFolder,
} from "./localCache";
import { MAX_PARALLEL_UPLOADS, SyncQueue, UPLOAD_SLOT_MS } from "./syncQueue";
import { childrenKey } from "./treeCache";
import { readTemplates } from "./vaultDocuments";
import { contentResponse, deferred, nodesModifiedAt, startServer } from "./test-app";
import { setOnline } from "./test-online";
import { settled } from "./test-settled";

const server = startServer();

const node = nodesModifiedAt("2026-11-23T10:00:00.000Z");

function makeQueue() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const queue = new SyncQueue(queryClient);
  return { queryClient, queue };
}

describe("SyncQueue unit tests", () => {
  it("does not upgrade baseRevision to an unrelated observed remote revision on enqueueSave", async () => {
    const { queue } = makeQueue();
    const puts: { ifMatch: string | null; text: string }[] = [];

    server.use(
      http.put("/api/files/doc-1/content", async ({ request }) => {
        puts.push({ ifMatch: request.headers.get("If-Match"), text: await request.text() });
        return HttpResponse.json({ code: "conflict", message: "Conflict" }, { status: 412 });
      }),
      http.get("/api/files/doc-1/content", () => contentResponse("remote edit", '"etag-2"')),
    );

    // Background GET landed with a different remote text before the user's draft flushed.
    queue.observeRemoteRevision("doc-1", '"etag-2"', "remote edit");
    queue.enqueueSave("doc-1", "my edit", '"etag-1"', "old");

    await vi.waitFor(() => {
      const state = queue.getFileState("doc-1");
      expect(state.status).toBe("error");
      if (state.status === "error") {
        expect(state.error).toBeInstanceOf(ApiError);
        expect((state.error as ApiError).status).toBe(412);
      }
    });

    // Must send the caller's original tag, never the unrelated remote tag.
    expect(puts).toEqual([{ ifMatch: '"etag-1"', text: "my edit" }]);
    queue.dispose();
  });

  it("still inherits an observed remote revision when baseText matches (metadata-only bump) and chains own saves", async () => {
    const { queue } = makeQueue();
    const puts: { ifMatch: string | null; text: string }[] = [];

    server.use(
      http.put("/api/files/doc-1/content", async ({ request }) => {
        puts.push({ ifMatch: request.headers.get("If-Match"), text: await request.text() });
        const nextTag = puts.length === 1 ? '"etag-3"' : '"etag-4"';
        return new HttpResponse(null, { status: 204, headers: { ETag: nextTag } });
      }),
    );

    // Metadata-only remote observation: same text ("old"), newer tag ("etag-2").
    queue.observeRemoteRevision("doc-1", '"etag-2"', "old");
    queue.enqueueSave("doc-1", "v1", '"etag-1"', "old");
    await vi.waitFor(() => expect(queue.getFileState("doc-1").status).toBe("synced"));

    // Rapid follow-up save before caller state updates its fallbackRevision chains on our own "etag-3".
    queue.enqueueSave("doc-1", "v2", '"etag-1"', "old");
    await vi.waitFor(() => expect(puts).toHaveLength(2));
    await vi.waitFor(() => expect(queue.getFileState("doc-1").status).toBe("synced"));

    expect(puts).toEqual([
      { ifMatch: '"etag-2"', text: "v1" },
      { ifMatch: '"etag-3"', text: "v2" },
    ]);
    queue.dispose();
  });

  it("does not overwrite outbox baseRevision on rename/move of a conflicted file, reconciling safely instead", async () => {
    const { queue } = makeQueue();
    let remoteText = "remote edit";
    let remoteTag = '"etag-3"';
    const puts: { ifMatch: string | null; text: string }[] = [];

    server.use(
      http.put("/api/files/doc-1/content", async ({ request }) => {
        const ifMatch = request.headers.get("If-Match");
        const text = await request.text();
        puts.push({ ifMatch, text });
        if (ifMatch !== remoteTag) {
          return HttpResponse.json({ code: "conflict", message: "Conflict" }, { status: 412 });
        }
        remoteTag = '"etag-4"';
        remoteText = text;
        return new HttpResponse(null, { status: 204, headers: { ETag: remoteTag } });
      }),
      http.get("/api/files/doc-1/content", () => contentResponse(remoteText, remoteTag)),
      http.patch("/api/files/doc-1", async ({ request }) => {
        const body = (await request.json()) as { name?: string; parentId?: string };
        return HttpResponse.json(node("doc-1", body.name ?? "a.md", "markdown"), {
          status: 200,
          headers: { ETag: '"etag-3"' },
        });
      }),
    );

    // First save hits a real 412 conflict against remote edit.
    queue.enqueueSave("doc-1", "mine", '"etag-1"', "old");
    await vi.waitFor(() => expect(queue.getFileState("doc-1").status).toBe("error"));

    // Renaming and moving the conflicted file must NOT overwrite outbox.baseRevision with "etag-3".
    await queue.renameFile("doc-1", "renamed.md");
    await queue.moveFile("doc-1", "folder-2");
    expect((await readPendingWrite("doc-1"))?.baseRevision).toBe('"etag-1"');

    // Retrying still surfaces the real 412 conflict instead of clobbering "remote edit".
    await queue.retryFile("doc-1");
    expect(queue.getFileState("doc-1").status).toBe("error");
    expect(puts).toEqual([
      { ifMatch: '"etag-1"', text: "mine" },
      { ifMatch: '"etag-1"', text: "mine" },
    ]);

    // If Drive only had a metadata bump (remote text still equals baseText), reconcile rebases safely.
    remoteText = "old";
    await queue.retryFile("doc-1");
    expect(queue.getFileState("doc-1").status).toBe("synced");
    expect(puts.at(-1)).toEqual({ ifMatch: '"etag-3"', text: "mine" });
    queue.dispose();
  });

  it.each([
    { change: "rename", remoteText: "remote edit", saved: false },
    { change: "move", remoteText: "remote edit", saved: false },
    { change: "rename", remoteText: "clean", saved: true },
    { change: "move", remoteText: "clean", saved: true },
  ])(
    "after a $change, an edit is saved only over the text it was made on ($remoteText)",
    async ({ change, remoteText, saved }) => {
      const { queryClient, queue } = makeQueue();
      const known = { text: "clean", revision: '"etag-1"' };
      await writeCachedFile("doc-1", known.text, known.revision);
      queryClient.setQueryData(["files", "doc-1", "content"], known);
      queue.observeRemoteRevision("doc-1", known.revision, known.text);
      let remote = remoteText;
      server.use(
        http.patch("/api/files/doc-1", () =>
          HttpResponse.json(node("doc-1", "a.md", "markdown"), { headers: { ETag: '"etag-3"' } }),
        ),
        http.get("/api/files/doc-1/content", () => contentResponse(remote, '"etag-3"')),
        http.put("/api/files/doc-1/content", async ({ request }) => {
          if (request.headers.get("If-Match") !== '"etag-3"') {
            return HttpResponse.json({ code: "conflict", message: "Conflict" }, { status: 412 });
          }
          remote = await request.text();
          return new HttpResponse(null, { status: 204, headers: { ETag: '"etag-4"' } });
        }),
      );

      await (change === "rename"
        ? queue.renameFile("doc-1", "renamed.md")
        : queue.moveFile("doc-1", "folder-2"));
      expect(await readCachedFile("doc-1")).toEqual(known);
      expect(queryClient.getQueryData(["files", "doc-1", "content"])).toEqual(known);

      queue.enqueueSave("doc-1", "mine", known.revision, known.text);
      await vi.waitFor(() =>
        expect(queue.getFileState("doc-1").status).toBe(saved ? "synced" : "error"),
      );
      expect(remote).toBe(saved ? "mine" : "remote edit");
      queue.dispose();
    },
  );

  /** Drive with one note whose revision moves on every change; `hold` can delay a request. */
  function serveNote(text: string, hold: Record<string, Promise<void> | undefined> = {}) {
    const drive = { text, version: 1, name: "a.md", requests: [] as string[] };
    const etag = () => `"v${drive.version}"`;
    server.use(
      http.get("/api/files/doc-1/content", async () => {
        drive.requests.push("GET");
        const answer = contentResponse(drive.text, etag());
        await hold.GET;
        return answer;
      }),
      http.put("/api/files/doc-1/content", async ({ request }) => {
        drive.requests.push("PUT");
        const body = await request.text();
        await hold.PUT;
        if (request.headers.get("If-Match") !== etag()) {
          return HttpResponse.json({ code: "conflict", message: "Conflict" }, { status: 412 });
        }
        drive.text = body;
        drive.version += 1;
        return new HttpResponse(null, { status: 204, headers: { ETag: etag() } });
      }),
      http.patch("/api/files/doc-1", async ({ request }) => {
        drive.requests.push("PATCH");
        await hold.PATCH;
        drive.name = ((await request.json()) as { name: string }).name;
        drive.version += 1;
        return HttpResponse.json(node("doc-1", drive.name, "markdown"), {
          headers: { ETag: etag() },
        });
      }),
    );
    return drive;
  }

  it.each(["PUT", "GET"])(
    "saves an edit and renames the note again while the save waits for its %s",
    async (method) => {
      const { queue } = makeQueue();
      const gate = deferred<void>();
      const drive = serveNote("clean", { [method]: gate.promise });
      queue.observeRemoteRevision("doc-1", '"v1"', "clean");
      await queue.renameFile("doc-1", "one.md");

      queue.enqueueSave("doc-1", "mine", '"v1"', "clean");
      await vi.waitFor(() => expect(drive.requests).toContain(method));
      const renames = [queue.renameFile("doc-1", "two.md"), queue.renameFile("doc-1", "three.md")];
      gate.resolve();

      await Promise.all(renames);
      await vi.waitFor(() => expect(queue.getFileState("doc-1").status).toBe("synced"));
      expect(drive).toMatchObject({ text: "mine", name: "three.md" });
      queue.dispose();
    },
  );

  it("saves an edit made on text that was read while a rename was running", async () => {
    const { queue } = makeQueue();
    const gate = deferred<void>();
    const drive = serveNote("clean", { PATCH: gate.promise });
    queue.enqueueSave("doc-1", "mine", '"v1"', "clean");
    await vi.waitFor(() => expect(queue.getFileState("doc-1").status).toBe("synced"));

    drive.text = "remote edit";
    drive.version += 1;
    const renamed = queue.renameFile("doc-1", "one.md");
    queue.observeRemoteRevision("doc-1", `"v${drive.version}"`, drive.text);
    gate.resolve();
    await renamed;

    queue.enqueueSave("doc-1", "remote edit and mine", '"v3"', "remote edit");
    await vi.waitFor(() => expect(queue.getFileState("doc-1").status).toBe("synced"));
    expect(drive.text).toBe("remote edit and mine");
    queue.dispose();
  });

  it("goes on with the backlog when some uploads hang", async () => {
    const { queue } = makeQueue();
    const ids = Array.from({ length: MAX_PARALLEL_UPLOADS + 2 }, (_, i) => `hang-${i}`);
    for (const id of ids) {
      await upsertPendingWrite(id, "edit", '"r1"', "old");
    }
    const flush = vi.spyOn(queue, "flushFile").mockReturnValue(new Promise(() => undefined));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      void queue.flushAll();
      while (flush.mock.calls.length < MAX_PARALLEL_UPLOADS) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      await vi.advanceTimersByTimeAsync(UPLOAD_SLOT_MS - 1);
      expect(flush).toHaveBeenCalledTimes(MAX_PARALLEL_UPLOADS);
      await vi.advanceTimersByTimeAsync(1);
      expect(flush.mock.calls.map(([id]) => id).sort()).toEqual(ids);
    } finally {
      vi.useRealTimers();
      queue.dispose();
      for (const id of ids) {
        await deletePendingWrite(id);
      }
    }
  });

  it("uploads a backlog a few notes at a time, and starts none while the server asks to wait", async () => {
    const { queue } = makeQueue();
    const ids = Array.from({ length: 20 }, (_, i) => `backlog-${i}`);
    for (const id of ids) {
      await upsertPendingWrite(id, "edit", '"r1"', "old");
    }
    let running = 0;
    let peak = 0;
    let limitedAt = 0;
    const startsWhileLimited: string[] = [];
    const saved = new Set<string>();
    server.use(
      http.put("/api/files/:id/content", async ({ params }) => {
        const id = String(params.id);
        if (limitedAt > 0 && Date.now() - limitedAt < 900) {
          startsWhileLimited.push(id);
        }
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 20));
        running -= 1;
        if (limitedAt === 0 && saved.size >= 4) {
          limitedAt = Date.now();
          return HttpResponse.json(
            { code: "rate_limited", message: "Busy." },
            { status: 429, headers: { "Retry-After": "1" } },
          );
        }
        saved.add(id);
        return new HttpResponse(null, { status: 204, headers: { ETag: '"r2"' } });
      }),
    );

    await queue.flushAll();
    await vi.waitFor(() => expect(saved.size).toBe(ids.length));
    expect(peak).toBe(MAX_PARALLEL_UPLOADS);
    // Uploads already on their way when the 429 came may still reach the server.
    expect(startsWhileLimited.length).toBeLessThan(MAX_PARALLEL_UPLOADS);
    queue.dispose();
  });

  it("reverts db.files and React Query on discardFile (and deletes when baseText is missing)", async () => {
    const { queryClient, queue } = makeQueue();
    setOnline(false);

    queue.enqueueSave("doc-1", "unsynced edit", '"etag-1"', "original text");
    await vi.waitFor(async () =>
      expect((await readPendingWrite("doc-1"))?.text).toBe("unsynced edit"),
    );
    expect(await readCachedFile("doc-1")).toEqual({ text: "unsynced edit", revision: '"etag-1"' });

    await queue.discardFile("doc-1");
    expect(await readPendingWrite("doc-1")).toBeUndefined();
    expect(await readCachedFile("doc-1")).toEqual({ text: "original text", revision: '"etag-1"' });
    expect(queryClient.getQueryData(["files", "doc-1", "content"])).toEqual({
      text: "original text",
      revision: '"etag-1"',
    });
    expect(queue.discardVersion("doc-1")).toBe(1);

    // Without baseText, discard removes db.files and clears React Query instead of keeping stale text.
    queue.enqueueSave("doc-2", "orphan edit", '"etag-9"');
    await vi.waitFor(async () =>
      expect((await readPendingWrite("doc-2"))?.text).toBe("orphan edit"),
    );
    await queue.discardFile("doc-2");
    expect(await readPendingWrite("doc-2")).toBeUndefined();
    expect(await readCachedFile("doc-2")).toBeUndefined();
    expect(queryClient.getQueryData(["files", "doc-2", "content"])).toBeUndefined();
    expect(queue.discardVersion("doc-2")).toBe(1);
    queue.dispose();
  });

  it("cancels in-flight PUTs via epochs on cancelDeletedFile, discardFile, and resetAll", async () => {
    const { queryClient, queue } = makeQueue();
    const put1Gate = deferred<Response>();
    const put2Gate = deferred<Response>();
    const put3Gate = deferred<Response>();

    server.use(
      http.put("/api/files/deleted-doc/content", () => put1Gate.promise),
      http.put("/api/files/discarded-doc/content", () => put2Gate.promise),
      http.put("/api/files/reset-doc/content", () => put3Gate.promise),
    );

    // 1. In-flight PUT resolves AFTER cancelDeletedFile: must not resurrect cache, query, or state.
    queue.enqueueSave("deleted-doc", "draft", '"etag-1"', "old");
    await vi.waitFor(() => expect(queue.getFileState("deleted-doc").status).toBe("syncing"));
    await queue.cancelDeletedFile("deleted-doc");
    queryClient.removeQueries({ queryKey: ["files", "deleted-doc", "content"] });
    put1Gate.resolve(new HttpResponse(null, { status: 204, headers: { ETag: '"etag-2"' } }));
    await settled();
    expect(queue.getFileState("deleted-doc").status).toBe("idle");
    expect(await readPendingWrite("deleted-doc")).toBeUndefined();
    expect(queryClient.getQueryData(["files", "deleted-doc", "content"])).toBeUndefined();
    // Stale unmount enqueueSave for deleted file is suppressed.
    queue.enqueueSave("deleted-doc", "resurrected", '"etag-1"', "old");
    await settled();
    expect(await readPendingWrite("deleted-doc")).toBeUndefined();

    // 2. In-flight PUT fails AFTER discardFile: must not record error or schedule retry.
    queue.enqueueSave("discarded-doc", "draft", '"etag-1"', "old");
    await vi.waitFor(() => expect(queue.getFileState("discarded-doc").status).toBe("syncing"));
    await queue.discardFile("discarded-doc");
    put2Gate.resolve(
      HttpResponse.json({ code: "upstream_error", message: "Fail" }, { status: 502 }),
    );
    await settled();
    expect(queue.getFileState("discarded-doc").status).toBe("idle");

    // 3. In-flight PUT resolves AFTER resetAll: must not write back to cache or state.
    queue.enqueueSave("reset-doc", "draft", '"etag-1"', "old");
    await vi.waitFor(() => expect(queue.getFileState("reset-doc").status).toBe("syncing"));
    const epochBefore = queue.sessionEpoch;
    queue.resetAll();
    expect(queue.sessionEpoch).toBe(epochBefore + 1);
    queryClient.clear();
    put3Gate.resolve(new HttpResponse(null, { status: 204, headers: { ETag: '"etag-2"' } }));
    await settled();
    expect(queue.getFileState("reset-doc").status).toBe("idle");
    expect(queryClient.getQueryData(["files", "reset-doc", "content"])).toBeUndefined();
    queue.dispose();
  });

  it("scopes reconcile() per entry.seq so chained edits can each rebase metadata-only 412s", async () => {
    const { queue } = makeQueue();
    const put1RetryGate = deferred<void>();
    let putCount = 0;
    let getCount = 0;
    const puts: { ifMatch: string | null; text: string }[] = [];

    server.use(
      http.put("/api/files/doc-1/content", async ({ request }) => {
        putCount += 1;
        const ifMatch = request.headers.get("If-Match");
        const text = await request.text();
        puts.push({ ifMatch, text });
        if (putCount === 1) {
          // Seq 1 first attempt hits metadata-only 412.
          return HttpResponse.json({ code: "conflict", message: "Conflict" }, { status: 412 });
        }
        if (putCount === 2) {
          // Hold seq 1 rebased retry so seq 2 can arrive mid-flight.
          await put1RetryGate.promise;
          return new HttpResponse(null, { status: 204, headers: { ETag: '"etag-2"' } });
        }
        if (putCount === 3) {
          // Seq 2 first attempt ALSO hits a metadata-only 412.
          return HttpResponse.json({ code: "conflict", message: "Conflict" }, { status: 412 });
        }
        return new HttpResponse(null, { status: 204, headers: { ETag: '"etag-3"' } });
      }),
      http.get("/api/files/doc-1/content", () => {
        getCount += 1;
        return getCount === 1
          ? contentResponse("v0", '"etag-1b"')
          : contentResponse("v1", '"etag-2b"');
      }),
    );

    queue.enqueueSave("doc-1", "v1", '"etag-1"', "v0");
    await vi.waitFor(() => expect(putCount).toBe(2));

    // Queue seq 2 while seq 1's rebased PUT is in flight.
    queue.enqueueSave("doc-1", "v2", '"etag-1"', "v0");
    await vi.waitFor(async () => expect((await readPendingWrite("doc-1"))?.text).toBe("v2"));
    put1RetryGate.resolve();

    await vi.waitFor(() => expect(queue.getFileState("doc-1").status).toBe("synced"));
    expect(puts).toEqual([
      { ifMatch: '"etag-1"', text: "v1" },
      { ifMatch: '"etag-1b"', text: "v1" },
      { ifMatch: '"etag-2"', text: "v2" },
      { ifMatch: '"etag-2b"', text: "v2" },
    ]);
    queue.dispose();
  });

  it("propagates 401 and transient errors from reconcile() after 412 instead of masking them as 412", async () => {
    const { queryClient, queue } = makeQueue();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    // Case 1: 412 followed by 401 on reconcile GET -> must surface 401 and invalidate ["session"].
    server.use(
      http.put("/api/files/doc-401/content", () =>
        HttpResponse.json({ code: "conflict", message: "Conflict" }, { status: 412 }),
      ),
      http.get("/api/files/doc-401/content", () =>
        HttpResponse.json({ code: "unauthenticated", message: "Ended" }, { status: 401 }),
      ),
    );
    queue.enqueueSave("doc-401", "edited", '"etag-1"', "start");
    await vi.waitFor(() => {
      const state = queue.getFileState("doc-401");
      expect(state.status).toBe("error");
      if (state.status === "error") {
        expect(state.error).toBeInstanceOf(ApiError);
        expect((state.error as ApiError).status).toBe(401);
      }
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["session"] });

    // Case 2: 412 followed by transient 502 on reconcile GET -> must surface 502 with auto-retry.
    server.use(
      http.put("/api/files/doc-502/content", () =>
        HttpResponse.json({ code: "conflict", message: "Conflict" }, { status: 412 }),
      ),
      http.get("/api/files/doc-502/content", () =>
        HttpResponse.json({ code: "upstream_error", message: "Down" }, { status: 502 }),
      ),
    );
    queue.enqueueSave("doc-502", "edited", '"etag-1"', "start");
    await vi.waitFor(() => {
      const state = queue.getFileState("doc-502");
      expect(state.status).toBe("error");
      if (state.status === "error") {
        expect((state.error as ApiError).status).toBe(502);
        expect(state.retry).toBeDefined();
      }
    });
    queue.dispose();
  });

  it("deleteCachedRemoteFile preserves pending outbox edits while deleting clean files", async () => {
    await writeCachedFile("clean-1", "clean text", '"e-1"');
    expect(await deleteCachedRemoteFile("clean-1")).toBeUndefined();
    expect(await readCachedFile("clean-1")).toBeUndefined();

    await upsertPendingWrite("dirty-1", "unsynced text", '"e-1"', "base");
    const kept = await deleteCachedRemoteFile("dirty-1");
    expect(kept).toMatchObject({ fileId: "dirty-1", text: "unsynced text" });
    expect(await readPendingWrite("dirty-1")).toMatchObject({ text: "unsynced text" });
    expect(await readCachedFile("dirty-1")).toEqual({ text: "unsynced text", revision: '"e-1"' });
  });

  it("deleteCachedSubtree removes nested descendants stored only in IndexedDB", async () => {
    await writeCachedFolder("parent-dir", [node("sub-dir", "Sub", "folder")]);
    await writeCachedFolder("sub-dir", [node("deep-note", "deep.md", "markdown")]);
    await upsertPendingWrite("deep-note", "offline edit", '"e-1"', "base");

    const removed = await deleteCachedSubtree("parent-dir");
    expect(removed.folderIds).toEqual(expect.arrayContaining(["parent-dir", "sub-dir"]));
    expect(removed.fileIds).toEqual(["deep-note"]);
    expect(await readPendingWrite("deep-note")).toBeUndefined();
    expect(await readCachedFile("deep-note")).toBeUndefined();
  });

  it("readTemplates caches fetched templates in IndexedDB so subsequent offline reads succeed", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(["root"], node("root-id", "Notes", "folder"));
    queryClient.setQueryData(childrenKey("root-id"), [node("tpl-dir", "Templates", "folder")]);
    queryClient.setQueryData(childrenKey("tpl-dir"), [node("tpl-1", "Daily.md", "markdown")]);

    let fetches = 0;
    server.use(
      http.get("/api/files/tpl-1/content", () => {
        fetches += 1;
        return contentResponse("# {{date}}\n", '"etag-tpl-1"');
      }),
    );

    const first = await readTemplates(queryClient);
    expect(first).toEqual([{ id: "tpl-1", name: "Daily.md", text: "# {{date}}\n" }]);
    expect(fetches).toBe(1);

    await vi.waitFor(async () => {
      expect(await readCachedFile("tpl-1")).toEqual({
        text: "# {{date}}\n",
        revision: '"etag-tpl-1"',
      });
    });

    // Go offline: second read uses IndexedDB cache without hitting the network.
    setOnline(false);
    const second = await readTemplates(queryClient);
    expect(second).toEqual([{ id: "tpl-1", name: "Daily.md", text: "# {{date}}\n" }]);
    expect(fetches).toBe(1);
  });

  describe("saveAndSettle", () => {
    it("returns synced after a successful PUT and clears the outbox", async () => {
      const { queue } = makeQueue();
      const puts: { ifMatch: string | null; text: string }[] = [];

      server.use(
        http.put("/api/files/settle-ok/content", async ({ request }) => {
          puts.push({ ifMatch: request.headers.get("If-Match"), text: await request.text() });
          return new HttpResponse(null, { status: 204, headers: { ETag: '"etag-2"' } });
        }),
      );

      const state = await queue.saveAndSettle("settle-ok", "updated", '"etag-1"', "original");
      expect(state).toEqual({ status: "synced" });
      expect(puts).toEqual([{ ifMatch: '"etag-1"', text: "updated" }]);
      expect(await readPendingWrite("settle-ok")).toBeUndefined();
      queue.dispose();
    });

    it("returns a conflict error without overwriting when 412 has a changed remote", async () => {
      const { queue } = makeQueue();
      const puts: { ifMatch: string | null; text: string }[] = [];

      server.use(
        http.put("/api/files/settle-conflict/content", async ({ request }) => {
          puts.push({ ifMatch: request.headers.get("If-Match"), text: await request.text() });
          return HttpResponse.json({ code: "conflict", message: "Conflict" }, { status: 412 });
        }),
        http.get("/api/files/settle-conflict/content", () =>
          contentResponse("edited elsewhere", '"etag-2"'),
        ),
      );

      const state = await queue.saveAndSettle(
        "settle-conflict",
        "local rewrite",
        '"etag-1"',
        "original",
      );
      expect(state.status).toBe("error");
      if (state.status === "error") {
        expect(state.error).toBeInstanceOf(ApiError);
        expect((state.error as ApiError).status).toBe(412);
      }
      expect(puts).toEqual([{ ifMatch: '"etag-1"', text: "local rewrite" }]);
      queue.dispose();
    });

    it("rebases and returns synced when 412 remote still matches baseText", async () => {
      const { queue } = makeQueue();
      const puts: { ifMatch: string | null; text: string }[] = [];

      server.use(
        http.put("/api/files/settle-rebase/content", async ({ request }) => {
          puts.push({ ifMatch: request.headers.get("If-Match"), text: await request.text() });
          if (puts.length === 1) {
            return HttpResponse.json({ code: "conflict", message: "Conflict" }, { status: 412 });
          }
          return new HttpResponse(null, { status: 204, headers: { ETag: '"etag-3"' } });
        }),
        http.get("/api/files/settle-rebase/content", () => contentResponse("original", '"etag-2"')),
      );

      const state = await queue.saveAndSettle("settle-rebase", "rewritten", '"etag-1"', "original");
      expect(state).toEqual({ status: "synced" });
      expect(puts).toEqual([
        { ifMatch: '"etag-1"', text: "rewritten" },
        { ifMatch: '"etag-2"', text: "rewritten" },
      ]);
      expect(await readPendingWrite("settle-rebase")).toBeUndefined();
      expect(await readCachedFile("settle-rebase")).toEqual({
        text: "rewritten",
        revision: '"etag-3"',
      });
      queue.dispose();
    });

    it("treats a 412 as done when Drive already holds the edit (an earlier answer was lost)", async () => {
      const { queue } = makeQueue();
      let putCalls = 0;
      server.use(
        http.put("/api/files/settle-lost/content", () => {
          putCalls += 1;
          return HttpResponse.json({ code: "conflict", message: "Conflict" }, { status: 412 });
        }),
        http.get("/api/files/settle-lost/content", () => contentResponse("mine", '"etag-2"')),
      );

      const state = await queue.saveAndSettle("settle-lost", "mine", '"etag-1"', "original");
      expect(state).toEqual({ status: "synced" });
      expect(putCalls).toBe(1);
      expect(await readPendingWrite("settle-lost")).toBeUndefined();
      expect(await readCachedFile("settle-lost")).toEqual({ text: "mine", revision: '"etag-2"' });
      queue.dispose();
    });

    it("sends a strong If-Match even when a proxy weakened Drive's ETag", async () => {
      const { queue } = makeQueue();
      const ifMatches: (string | null)[] = [];
      server.use(
        http.get("/api/files/settle-weak/content", () => contentResponse("start", 'W/"etag-1"')),
        http.put("/api/files/settle-weak/content", ({ request }) => {
          ifMatches.push(request.headers.get("If-Match"));
          return new HttpResponse(null, { status: 204, headers: { ETag: '"etag-2"' } });
        }),
      );

      const { text, revision } = await fetchContent("settle-weak");
      const state = await queue.saveAndSettle("settle-weak", "mine", revision, text);
      expect(state).toEqual({ status: "synced" });
      expect(ifMatches).toEqual(['"etag-1"']);
      queue.dispose();
    });

    it("settles with pending when offline and error (keeping outbox) on server failure", async () => {
      const { queue } = makeQueue();

      setOnline(false);
      const offlineState = await queue.saveAndSettle("settle-off", "next", '"etag-1"', "orig");
      expect(offlineState).toEqual({ status: "pending" });
      expect(queue.hasPendingForFile("settle-off")).toBe(true);

      setOnline(true);
      server.use(
        http.put("/api/files/settle-500/content", () =>
          HttpResponse.json({ code: "upstream", message: "Boom" }, { status: 500 }),
        ),
      );
      const errState = await queue.saveAndSettle("settle-500", "next", '"etag-1"', "orig");
      expect(errState.status).toBe("error");
      expect(queue.hasPendingForFile("settle-500")).toBe(true);
      expect(await readPendingWrite("settle-500")).toMatchObject({ text: "next" });
      queue.dispose();
    });
  });
});
