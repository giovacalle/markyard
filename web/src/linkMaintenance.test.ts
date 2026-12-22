import { QueryClient } from "@tanstack/react-query";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import type { VaultIndex } from "./api";
import { ATTACHMENTS_QUERY_KEY } from "./components/AttachmentDialogs";
import {
  readCachedVaultIndex,
  readPendingWrite,
  writeCachedSession,
  writeCachedVaultIndex,
} from "./localCache";
import {
  formatLinkMaintenanceSummary,
  runConvertLegacyLinks,
  runRepairLinks,
  type LinkMaintenanceProgress,
} from "./linkMaintenance";
import { registerOpenDocument } from "./openDocument";
import { SyncQueue } from "./syncQueue";
import { VAULT_INDEX_KEY } from "./treeCache";

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  server.resetHandlers();
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
});

afterAll(() => {
  server.close();
});

const T = "2026-11-20T10:00:00.000Z";

function contentResponse(body: string, etag: string) {
  return new HttpResponse(body, {
    status: 200,
    headers: { "Content-Type": "application/octet-stream", ETag: etag },
  });
}

function makeHarness() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const syncQueue = new SyncQueue(queryClient);
  return { queryClient, syncQueue };
}

describe("linkMaintenance", () => {
  it("converts legacy links end to end and is idempotent on a second run", async () => {
    const { queryClient, syncQueue } = makeHarness();
    const index: VaultIndex = {
      rootId: "root",
      folders: [
        { id: "f-att", name: "_attachments", parentId: "root", modifiedTime: T },
        { id: "f-notes", name: "Notes", parentId: "root", modifiedTime: T },
      ],
      files: [
        { id: "n-1", name: "Images.md", parentId: "f-notes", modifiedTime: T },
        { id: "n-2", name: "Clean.md", parentId: "root", modifiedTime: T },
      ],
      images: [
        {
          id: "img-1",
          name: "pixel.png",
          parentId: "f-att",
          modifiedTime: T,
          createdTime: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "img-2",
          name: "my shot.png",
          parentId: "f-att",
          modifiedTime: T,
          createdTime: "2026-01-02T00:00:00.000Z",
        },
      ],
      truncated: false,
    };

    const contents = new Map<string, { text: string; etag: string }>([
      [
        "n-1",
        {
          text: "![p](/api/files/img-1/blob)\n![s](/api/files/img-2/thumb?size=400)\n![missing](/api/files/img-gone/blob)\n",
          etag: '"e1"',
        },
      ],
      ["n-2", { text: "# Clean\n\n![p](_attachments/pixel.png)\n", etag: '"e2"' }],
    ]);
    const puts: Array<{ id: string; ifMatch: string | null; text: string }> = [];
    const patches: string[] = [];

    server.use(
      http.get("/api/vault/index", () => HttpResponse.json(index)),
      http.get("/api/files/:id/content", ({ params }) => {
        const entry = contents.get(String(params.id));
        if (!entry) return HttpResponse.json({ code: "not_found" }, { status: 404 });
        return contentResponse(entry.text, entry.etag);
      }),
      http.patch("/api/attachments/:id", ({ params }) => {
        patches.push(String(params.id));
        return HttpResponse.json({ code: "unexpected" }, { status: 500 });
      }),
      http.put("/api/files/:id/content", async ({ params, request }) => {
        const id = String(params.id);
        const text = await request.text();
        puts.push({ id, ifMatch: request.headers.get("If-Match"), text });
        const nextEtag = `"e-saved-${puts.length}"`;
        contents.set(id, { text, etag: nextEtag });
        return new HttpResponse(null, { status: 204, headers: { ETag: nextEtag } });
      }),
    );

    const progress: LinkMaintenanceProgress[] = [];
    const first = await runConvertLegacyLinks({
      queryClient,
      syncQueue,
      attachmentsFolder: "_attachments",
      onProgress: (step) => progress.push(step),
    });

    expect(first.status).toBe("completed");
    expect(first.notesScanned).toBe(2);
    expect(first.notesUpdated).toBe(1);
    expect(first.linksUpdated).toBe(2);
    expect(first.attachmentsRenamed).toBe(0);
    expect(first.unresolvedLinks).toEqual([
      { note: "Notes/Images.md", ref: "/api/files/img-gone/blob" },
    ]);
    expect(patches).toEqual([]);
    expect(puts).toEqual([
      {
        id: "n-1",
        ifMatch: '"e1"',
        text: "![p](../_attachments/pixel.png)\n![s](<../_attachments/my shot.png>)\n![missing](/api/files/img-gone/blob)\n",
      },
    ]);
    expect(progress.some((p) => p.phase === "done")).toBe(true);

    // Second run issues zero PATCH and zero PUT requests.
    const second = await runConvertLegacyLinks({
      queryClient,
      syncQueue,
      attachmentsFolder: "_attachments",
    });
    expect(second.status).toBe("completed");
    expect(second.notesUpdated).toBe(0);
    expect(second.linksUpdated).toBe(0);
    expect(puts).toHaveLength(1);
    expect(patches).toEqual([]);
    expect(formatLinkMaintenanceSummary(second)).toMatch(/no legacy links/i);

    syncQueue.dispose();
  });

  it("renames duplicate attachments before the first PUT and updates cached and persisted indexes", async () => {
    const { queryClient, syncQueue } = makeHarness();
    let serverIndex: VaultIndex = {
      rootId: "root",
      folders: [
        { id: "f-att", name: "_attachments", parentId: "root", modifiedTime: T },
        { id: "f-notes", name: "Notes", parentId: "root", modifiedTime: T },
      ],
      files: [{ id: "n-1", name: "Dupes.md", parentId: "f-notes", modifiedTime: T }],
      images: [
        {
          id: "img-old",
          name: "pic.png",
          parentId: "f-att",
          modifiedTime: T,
          createdTime: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "img-mid",
          name: "pic.png",
          parentId: "f-att",
          modifiedTime: T,
          createdTime: "2026-01-02T00:00:00.000Z",
        },
        {
          id: "img-new",
          name: "pic.png",
          parentId: "f-att",
          modifiedTime: T,
          createdTime: "2026-01-03T00:00:00.000Z",
        },
      ],
      truncated: false,
    };

    queryClient.setQueryData(VAULT_INDEX_KEY, serverIndex);
    queryClient.setQueryData([...ATTACHMENTS_QUERY_KEY, "_attachments"], {
      folderId: "f-att",
      attachments: [],
    });
    await writeCachedSession("owner@example.com");
    await writeCachedVaultIndex(serverIndex);

    const events: string[] = [];
    const renamedNames: Record<string, string> = {
      "img-mid": "pic 1.png",
      "img-new": "pic 2.png",
    };
    let savedText = "";

    server.use(
      http.get("/api/vault/index", () => HttpResponse.json(serverIndex)),
      http.get("/api/files/n-1/content", () =>
        contentResponse(
          "![a](/api/files/img-old/blob)\n![b](/api/files/img-mid/blob)\n![c](/api/files/img-new/blob)\n",
          '"e1"',
        ),
      ),
      http.patch("/api/attachments/:id", async ({ params }) => {
        const id = String(params.id);
        events.push(`PATCH:${id}`);
        const nextName = renamedNames[id] ?? "pic.png";
        serverIndex = {
          ...serverIndex,
          images: (serverIndex.images ?? []).map((img) =>
            img.id === id
              ? { ...img, name: nextName, modifiedTime: "2026-11-21T00:00:00.000Z" }
              : img,
          ),
        };
        return HttpResponse.json({
          id,
          name: nextName,
          mimeType: "image/png",
          modifiedTime: "2026-11-21T00:00:00.000Z",
          url: `/api/files/${id}/blob`,
        });
      }),
      http.put("/api/files/n-1/content", async ({ request }) => {
        events.push("PUT:n-1");
        savedText = await request.text();
        return new HttpResponse(null, { status: 204, headers: { ETag: '"e2"' } });
      }),
    );

    const result = await runConvertLegacyLinks({
      queryClient,
      syncQueue,
      attachmentsFolder: "_attachments",
    });

    expect(result.status).toBe("completed");
    expect(result.attachmentsRenamed).toBe(2);
    expect(result.linksUpdated).toBe(3);
    // Every PATCH happens before the first PUT, and oldest (img-old) is kept.
    expect(events).toEqual(["PATCH:img-mid", "PATCH:img-new", "PUT:n-1"]);
    expect(savedText).toBe(
      "![a](../_attachments/pic.png)\n![b](<../_attachments/pic 1.png>)\n![c](<../_attachments/pic 2.png>)\n",
    );

    // Cached React Query index and persisted IndexedDB index hold the server's final names.
    const cachedIndex = queryClient.getQueryData<VaultIndex>(VAULT_INDEX_KEY);
    expect(cachedIndex?.images?.map((i) => [i.id, i.name])).toEqual([
      ["img-old", "pic.png"],
      ["img-mid", "pic 1.png"],
      ["img-new", "pic 2.png"],
    ]);
    const persisted = await readCachedVaultIndex();
    expect(persisted?.images?.map((i) => [i.id, i.name])).toEqual([
      ["img-old", "pic.png"],
      ["img-mid", "pic 1.png"],
      ["img-new", "pic 2.png"],
    ]);
    expect(
      queryClient.getQueryState([...ATTACHMENTS_QUERY_KEY, "_attachments"])?.isInvalidated,
    ).toBe(true);

    syncQueue.dispose();
  });

  it("skips 412 conflict notes without overwriting and reports open and pending notes", async () => {
    const { queryClient, syncQueue } = makeHarness();
    const index: VaultIndex = {
      rootId: "root",
      folders: [{ id: "f-att", name: "_attachments", parentId: "root", modifiedTime: T }],
      files: [
        { id: "n-conflict", name: "Conflict.md", parentId: "root", modifiedTime: T },
        { id: "n-ok", name: "Ok.md", parentId: "root", modifiedTime: T },
        { id: "n-open", name: "Open.md", parentId: "root", modifiedTime: T },
        { id: "n-pending", name: "Pending.md", parentId: "root", modifiedTime: T },
      ],
      images: [{ id: "img-1", name: "a.png", parentId: "f-att", modifiedTime: T }],
      truncated: false,
    };

    // Put n-pending into pending state offline, then go back online.
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    syncQueue.enqueueSave("n-pending", "unsaved", '"e0"', "orig");
    await new Promise((r) => setTimeout(r, 10));
    Object.defineProperty(navigator, "onLine", { configurable: true, value: true });

    const unregisterOpen = registerOpenDocument("n-open", {
      getText: () => "![a](/api/files/img-1/blob)",
      applyRewrite: () => undefined,
    });

    const puts: string[] = [];
    let conflictGets = 0;

    server.use(
      http.get("/api/vault/index", () => HttpResponse.json(index)),
      http.get("/api/files/n-conflict/content", () => {
        conflictGets += 1;
        return conflictGets === 1
          ? contentResponse("![a](/api/files/img-1/blob)\n", '"e1"')
          : contentResponse("changed elsewhere!\n", '"e2"');
      }),
      http.get("/api/files/n-ok/content", () =>
        contentResponse("![a](/api/files/img-1/blob)\n", '"e1"'),
      ),
      http.put("/api/files/n-conflict/content", () => {
        puts.push("n-conflict");
        return HttpResponse.json({ code: "conflict", message: "Conflict" }, { status: 412 });
      }),
      http.put("/api/files/n-ok/content", () => {
        puts.push("n-ok");
        return new HttpResponse(null, { status: 204, headers: { ETag: '"e2"' } });
      }),
    );

    try {
      const result = await runConvertLegacyLinks({
        queryClient,
        syncQueue,
        attachmentsFolder: "_attachments",
      });

      expect(result.status).toBe("completed");
      expect(result.notesUpdated).toBe(1);
      expect(result.linksUpdated).toBe(1);
      expect(result.skippedConflicts).toEqual(["Conflict.md"]);
      expect(result.skippedOpen).toEqual(["Open.md"]);
      expect(result.skippedPending).toEqual(["Pending.md"]);
      // Conflict note was tried once and never overwritten; its outbox entry was discarded.
      expect(puts).toEqual(["n-conflict", "n-ok"]);
      expect(syncQueue.hasPendingForFile("n-conflict")).toBe(false);
      expect(formatLinkMaintenanceSummary(result)).toContain("Open.md");
      expect(formatLinkMaintenanceSummary(result)).toContain("Conflict.md");
    } finally {
      unregisterOpen();
      syncQueue.dispose();
    }
  });

  it("updates a note saved here and then edited on another device", async () => {
    const { queryClient, syncQueue } = makeHarness();
    const index: VaultIndex = {
      rootId: "root",
      folders: [{ id: "f-att", name: "_attachments", parentId: "root", modifiedTime: T }],
      files: [{ id: "n-1", name: "Note.md", parentId: "root", modifiedTime: T }],
      images: [{ id: "img-1", name: "a.png", parentId: "f-att", modifiedTime: T }],
      truncated: false,
    };
    let remote = { text: "old", etag: '"e1"' };
    server.use(
      http.get("/api/vault/index", () => HttpResponse.json(index)),
      http.get("/api/files/n-1/content", () => contentResponse(remote.text, remote.etag)),
      http.put("/api/files/n-1/content", async ({ request }) => {
        if (request.headers.get("If-Match") !== remote.etag) {
          return HttpResponse.json({ code: "conflict", message: "Conflict" }, { status: 412 });
        }
        remote = { text: await request.text(), etag: `${remote.etag.slice(0, -1)}+"` };
        return new HttpResponse(null, { status: 204, headers: { ETag: remote.etag } });
      }),
    );
    expect((await syncQueue.saveAndSettle("n-1", "mine", '"e1"', "old")).status).toBe("synced");
    remote = { text: "theirs ![a](/api/files/img-1/blob)", etag: '"e9"' };

    const result = await runConvertLegacyLinks({
      queryClient,
      syncQueue,
      attachmentsFolder: "_attachments",
    });

    expect(result).toMatchObject({ status: "completed", notesUpdated: 1, skippedConflicts: [] });
    expect(remote.text).toBe("theirs ![a](_attachments/a.png)");
    syncQueue.dispose();
  });

  it("stops on non-conflict save error, leaves write in outbox, and skips it on rerun", async () => {
    const { queryClient, syncQueue } = makeHarness();
    const index: VaultIndex = {
      rootId: "root",
      folders: [{ id: "f-att", name: "_attachments", parentId: "root", modifiedTime: T }],
      files: [
        { id: "n-fail", name: "Fail.md", parentId: "root", modifiedTime: T },
        { id: "n-later", name: "Later.md", parentId: "root", modifiedTime: T },
      ],
      images: [{ id: "img-1", name: "a.png", parentId: "f-att", modifiedTime: T }],
      truncated: false,
    };

    const puts: string[] = [];
    server.use(
      http.get("/api/vault/index", () => HttpResponse.json(index)),
      http.get("/api/files/n-fail/content", () =>
        contentResponse("![a](/api/files/img-1/blob)\n", '"e1"'),
      ),
      http.get("/api/files/n-later/content", () =>
        contentResponse("![a](/api/files/img-1/blob)\n", '"e1"'),
      ),
      http.put("/api/files/n-fail/content", () => {
        puts.push("n-fail");
        return HttpResponse.json({ code: "upstream", message: "Server down" }, { status: 500 });
      }),
      http.put("/api/files/n-later/content", () => {
        puts.push("n-later");
        return new HttpResponse(null, { status: 204, headers: { ETag: '"e2"' } });
      }),
    );

    const first = await runConvertLegacyLinks({
      queryClient,
      syncQueue,
      attachmentsFolder: "_attachments",
    });

    expect(first.status).toBe("error");
    expect(first.errorMessage).toBeTruthy();
    expect(puts).toEqual(["n-fail"]);
    expect(syncQueue.hasPendingForFile("n-fail")).toBe(true);
    expect(await readPendingWrite("n-fail")).toBeDefined();

    // Rerun skips n-fail via hasPendingForFile and converts n-later.
    const second = await runConvertLegacyLinks({
      queryClient,
      syncQueue,
      attachmentsFolder: "_attachments",
    });
    expect(second.status).toBe("completed");
    expect(second.skippedPending).toEqual(["Fail.md"]);
    expect(second.notesUpdated).toBe(1);
    expect(puts).toEqual(["n-fail", "n-later"]);

    syncQueue.dispose();
  });

  it("aborts when the vault index is truncated", async () => {
    const { queryClient, syncQueue } = makeHarness();
    const puts: string[] = [];

    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root",
          folders: [],
          files: [{ id: "n-1", name: "A.md", parentId: "root", modifiedTime: T }],
          images: [],
          truncated: true,
        }),
      ),
      http.put("/api/files/:id/content", ({ params }) => {
        puts.push(String(params.id));
        return new HttpResponse(null, { status: 204, headers: { ETag: '"e2"' } });
      }),
    );

    const convertRes = await runConvertLegacyLinks({
      queryClient,
      syncQueue,
      attachmentsFolder: "_attachments",
    });
    expect(convertRes.status).toBe("aborted");
    expect(convertRes.errorMessage).toMatch(/truncated/i);

    const repairRes = await runRepairLinks({
      queryClient,
      syncQueue,
      attachmentsFolder: "_attachments",
    });
    expect(repairRes.status).toBe("aborted");
    expect(repairRes.errorMessage).toMatch(/truncated/i);
    expect(puts).toEqual([]);

    syncQueue.dispose();
  });

  it("repairs fallback attachment references and is idempotent on a second run", async () => {
    const { queryClient, syncQueue } = makeHarness();
    const index: VaultIndex = {
      rootId: "root",
      folders: [
        { id: "f-att", name: "_attachments", parentId: "root", modifiedTime: T },
        { id: "f-notes", name: "Notes", parentId: "root", modifiedTime: T },
        { id: "f-other", name: "Other", parentId: "root", modifiedTime: T },
      ],
      files: [{ id: "n-1", name: "Guide.md", parentId: "f-notes", modifiedTime: T }],
      images: [
        { id: "img-x", name: "x.png", parentId: "f-att", modifiedTime: T },
        { id: "img-solo", name: "solo.png", parentId: "f-other", modifiedTime: T },
      ],
      truncated: false,
    };

    const contents = new Map<string, { text: string; etag: string }>([
      [
        "n-1",
        {
          text: [
            "![vr](_attachments/x.png)",
            "![af](x.png)",
            "![un](solo.png)",
            "![rooted-af](/old/x.png)",
            "![rooted-un](/old/solo.png)",
            "![rooted](/_attachments/x.png)",
            "![legacy](/api/files/img-x/blob)",
          ].join("\n"),
          etag: '"e1"',
        },
      ],
    ]);
    const puts: string[] = [];

    server.use(
      http.get("/api/vault/index", () => HttpResponse.json(index)),
      http.get("/api/files/:id/content", ({ params }) => {
        const entry = contents.get(String(params.id));
        if (!entry) return HttpResponse.json({ code: "not_found" }, { status: 404 });
        return contentResponse(entry.text, entry.etag);
      }),
      http.put("/api/files/:id/content", async ({ params, request }) => {
        const id = String(params.id);
        const text = await request.text();
        puts.push(text);
        const nextEtag = `"e-${puts.length + 1}"`;
        contents.set(id, { text, etag: nextEtag });
        return new HttpResponse(null, { status: 204, headers: { ETag: nextEtag } });
      }),
    );

    const first = await runRepairLinks({
      queryClient,
      syncQueue,
      attachmentsFolder: "_attachments",
    });
    expect(first.status).toBe("completed");
    expect(first.notesUpdated).toBe(1);
    expect(first.linksUpdated).toBe(5);
    expect(formatLinkMaintenanceSummary(first)).toBe("Repaired 5 links in 1 note.");
    expect(puts).toEqual([
      [
        "![vr](../_attachments/x.png)",
        "![af](../_attachments/x.png)",
        "![un](../Other/solo.png)",
        "![rooted-af](../_attachments/x.png)",
        "![rooted-un](../Other/solo.png)",
        "![rooted](/_attachments/x.png)",
        "![legacy](/api/files/img-x/blob)",
      ].join("\n"),
    ]);

    // Second run changes nothing and sends zero PUTs.
    const second = await runRepairLinks({
      queryClient,
      syncQueue,
      attachmentsFolder: "_attachments",
    });
    expect(second.status).toBe("completed");
    expect(second.notesUpdated).toBe(0);
    expect(second.linksUpdated).toBe(0);
    expect(puts).toHaveLength(1);

    syncQueue.dispose();
  });
});
