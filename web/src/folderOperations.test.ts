import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import { ApiError, deleteFolder, moveFolder, renameFolder, type DriveNode } from "./api";
import { getFolderProgressSnapshot, resetFolderProgress } from "./folderProgress";
import { moveErrorMessage } from "./moveItem";

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  server.resetHandlers();
  resetFolderProgress();
});

afterAll(() => {
  server.close();
});

describe("batched folder operations in api.ts", () => {
  it("loops on 202 responses echoing cursor until 200 and reports progress", async () => {
    const seenCursors: Array<string | null> = [];
    const observedProgress: Array<{ kind: string; processed: number } | null> = [];
    const finalNode: DriveNode = {
      id: "new-folder-id",
      name: "Moved",
      kind: "folder",
      modifiedTime: "2026-12-20T10:00:00.000Z",
    };

    server.use(
      http.patch("/api/folders/old-folder-id", async ({ request }) => {
        const url = new URL(request.url);
        const cursor = url.searchParams.get("cursor");
        seenCursors.push(cursor);
        const snap = getFolderProgressSnapshot();
        observedProgress.push(
          snap === null ? null : { kind: snap.kind, processed: snap.processed },
        );
        const body = (await request.json()) as { parentId?: string };
        expect(body).toEqual({ parentId: "dest-parent" });

        if (cursor === null) {
          return HttpResponse.json({ cursor: "c1", processed: 0 }, { status: 202 });
        }
        if (cursor === "c1") {
          return HttpResponse.json({ cursor: "c2", processed: 10 }, { status: 202 });
        }
        expect(cursor).toBe("c2");
        return HttpResponse.json(finalNode, { status: 200 });
      }),
    );

    const cursorsFromCallback: Array<{ cursor: string; processed: number }> = [];
    const result = await moveFolder("old-folder-id", "dest-parent", {
      retryDelayMs: 0,
      onCursor: (cursor, processed) => cursorsFromCallback.push({ cursor, processed }),
    });

    expect(result).toEqual(finalNode);
    expect(seenCursors).toEqual([null, "c1", "c2"]);
    expect(cursorsFromCallback).toEqual([
      { cursor: "c1", processed: 0 },
      { cursor: "c2", processed: 10 },
    ]);
    // Progress starts once the first 202 arrives and clears after completion.
    expect(observedProgress).toEqual([
      null,
      { kind: "move", processed: 0 },
      { kind: "move", processed: 10 },
    ]);
    expect(getFolderProgressSnapshot()).toBeNull();
  });

  it("retries the same cursor up to 3 times on transient errors and succeeds", async () => {
    const seenCursors: Array<string | null> = [];
    let c1Attempts = 0;

    server.use(
      http.patch("/api/folders/folder-1", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        seenCursors.push(cursor);
        if (cursor === null) {
          return HttpResponse.json({ cursor: "c1", processed: 0 }, { status: 202 });
        }
        c1Attempts += 1;
        if (c1Attempts <= 2) {
          return HttpResponse.json(
            { code: "upstream_error", message: "transient" },
            { status: 502 },
          );
        }
        return HttpResponse.json(
          {
            id: "folder-1-renamed",
            name: "Renamed",
            kind: "folder",
            modifiedTime: "2026-12-20T10:00:00.000Z",
          },
          { status: 200 },
        );
      }),
    );

    const node = await renameFolder("folder-1", "Renamed", { retryDelayMs: 0 });
    expect(node.name).toBe("Renamed");
    expect(seenCursors).toEqual([null, "c1", "c1", "c1"]);
    expect(getFolderProgressSnapshot()).toBeNull();
  });

  it("stops after 3 retries on the same cursor and exposes the last cursor via onCursor", async () => {
    let c1Attempts = 0;
    let lastCursor: string | undefined;

    server.use(
      http.delete("/api/folders/folder-del", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        if (cursor === null) {
          return HttpResponse.json({ cursor: "c1", processed: 0 }, { status: 202 });
        }
        c1Attempts += 1;
        return HttpResponse.json(
          { code: "upstream_error", message: "still down" },
          { status: 502 },
        );
      }),
    );

    await expect(
      deleteFolder("folder-del", {
        retryDelayMs: 0,
        onCursor: (cursor) => {
          lastCursor = cursor;
        },
      }),
    ).rejects.toBeInstanceOf(ApiError);

    // 1 initial attempt + 3 retries = 4 total attempts on c1.
    expect(c1Attempts).toBe(4);
    expect(lastCursor).toBe("c1");
    expect(getFolderProgressSnapshot()).toBeNull();
  });

  it("resumes directly from a supplied starting cursor", async () => {
    const seenCursors: Array<string | null> = [];

    server.use(
      http.delete("/api/folders/folder-resume", ({ request }) => {
        seenCursors.push(new URL(request.url).searchParams.get("cursor"));
        return new HttpResponse(null, { status: 204 });
      }),
    );

    await deleteFolder("folder-resume", { cursor: "saved-c2", retryDelayMs: 0 });
    expect(seenCursors).toEqual(["saved-c2"]);
  });

  it("does not activate progress for single-step Drive 200/204 responses", async () => {
    let progressDuringRequest: unknown = "unset";
    server.use(
      http.delete("/api/folders/drive-folder", () => {
        progressDuringRequest = getFolderProgressSnapshot();
        return new HttpResponse(null, { status: 204 });
      }),
    );

    await deleteFolder("drive-folder");
    expect(progressDuringRequest).toBeNull();
    expect(getFolderProgressSnapshot()).toBeNull();
  });

  it("does not retry transient errors on the initial request when no cursor exists", async () => {
    let patchCalls = 0;
    let deleteCalls = 0;

    server.use(
      http.patch("/api/folders/drive-folder", () => {
        patchCalls += 1;
        return HttpResponse.json(
          { code: "rate_limited", message: "Too many requests" },
          { status: 429 },
        );
      }),
      http.delete("/api/folders/drive-folder", () => {
        deleteCalls += 1;
        return HttpResponse.json(
          { code: "upstream_error", message: "Backend down" },
          { status: 502 },
        );
      }),
    );

    await expect(
      moveFolder("drive-folder", "dest-parent", { retryDelayMs: 0 }),
    ).rejects.toBeInstanceOf(ApiError);
    expect(patchCalls).toBe(1);

    await expect(
      renameFolder("drive-folder", "Renamed", { retryDelayMs: 0 }),
    ).rejects.toBeInstanceOf(ApiError);
    expect(patchCalls).toBe(2);

    await expect(deleteFolder("drive-folder", { retryDelayMs: 0 })).rejects.toBeInstanceOf(
      ApiError,
    );
    expect(deleteCalls).toBe(1);
  });

  it("uses neutral storage wording in moveErrorMessage for rate-limited S3 moves", () => {
    const rateLimited = new ApiError(429, "rate_limited", "Too many requests");
    expect(moveErrorMessage(rateLimited)).toBe("Google Drive is busy. Try again shortly.");
    expect(moveErrorMessage(rateLimited, true)).toBe("Google Drive is busy. Try again shortly.");
    expect(moveErrorMessage(rateLimited, false)).toBe("Storage is busy. Try again shortly.");
  });

  it("sends the same Idempotency-Key header on the plan and every batch and retries transient plan errors", async () => {
    const seen: Array<{ cursor: string | null; key: string | null }> = [];
    let planAttempts = 0;

    server.use(
      http.patch("/api/folders/s3-folder", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        const key = request.headers.get("Idempotency-Key");
        seen.push({ cursor, key });
        if (cursor === null) {
          planAttempts += 1;
          if (planAttempts <= 2) {
            return HttpResponse.json(
              { code: "upstream_error", message: "lost 202" },
              { status: 502 },
            );
          }
          return HttpResponse.json({ cursor: "c0", processed: 0 }, { status: 202 });
        }
        if (cursor === "c0") {
          return HttpResponse.json({ cursor: "c1", processed: 10 }, { status: 202 });
        }
        return HttpResponse.json(
          {
            id: "s3-folder-renamed",
            name: "Renamed",
            kind: "folder",
            modifiedTime: "2026-12-20T10:00:00.000Z",
          },
          { status: 200 },
        );
      }),
    );

    const node = await renameFolder("s3-folder", "Renamed", {
      idempotencyKey: "key-plan-retry-1234",
      retryDelayMs: 0,
    });
    expect(node.id).toBe("s3-folder-renamed");
    expect(seen).toEqual([
      { cursor: null, key: "key-plan-retry-1234" },
      { cursor: null, key: "key-plan-retry-1234" },
      { cursor: null, key: "key-plan-retry-1234" },
      { cursor: "c0", key: "key-plan-retry-1234" },
      { cursor: "c1", key: "key-plan-retry-1234" },
    ]);
  });
});
