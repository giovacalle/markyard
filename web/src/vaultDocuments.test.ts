import { QueryClient } from "@tanstack/react-query";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vite-plus/test";
import type { DriveNode } from "./api";
import { writeCachedFile, writeCachedSession } from "./localCache";
import { SyncQueue } from "./syncQueue";
import { childrenKey } from "./treeCache";
import { freshNote, readVaultDocuments, saveVaultDocument } from "./vaultDocuments";

const server = setupServer();

beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
beforeEach(() => writeCachedSession("owner@example.com"));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

it("reports a conflict when the text in memory is older than the stored copy", async () => {
  let driveText = "theirs";
  server.use(
    http.get("/api/files/n/content", () => {
      return new HttpResponse(driveText, { headers: { ETag: '"r2"' } });
    }),
    http.put("/api/files/n/content", async ({ request }) => {
      if (request.headers.get("If-Match") !== '"r2"') {
        return HttpResponse.json({ code: "conflict", message: "Changed" }, { status: 412 });
      }
      driveText = await request.text();
      return new HttpResponse(null, { status: 204, headers: { ETag: '"r3"' } });
    }),
  );
  const queryClient = new QueryClient();
  const syncQueue = new SyncQueue(queryClient);
  queryClient.setQueryData<DriveNode[]>(childrenKey("root"), [
    { id: "n", name: "n.md", kind: "markdown", modifiedTime: "2020-01-01T00:00:00.000Z" },
  ]);
  queryClient.setQueryData(["files", "n", "content"], { text: "old", revision: '"r1"' });
  await writeCachedFile("n", "theirs", '"r2"');

  const [doc] = await readVaultDocuments(queryClient);
  saveVaultDocument(syncQueue, doc, "old, checked off");
  await expect.poll(() => syncQueue.getFileState("n").status).toBe("error");
  expect(driveText).toBe("theirs");
  syncQueue.dispose();
});

it("syncs a change made right after a rename, even when Drive's revision moved again", async () => {
  let driveText = "text";
  server.use(
    http.get("/api/files/n/content", () => {
      return new HttpResponse(driveText, { headers: { ETag: '"r3"' } });
    }),
    http.put("/api/files/n/content", async ({ request }) => {
      if (request.headers.get("If-Match") !== '"r3"') {
        return HttpResponse.json({ code: "conflict", message: "Changed" }, { status: 412 });
      }
      driveText = await request.text();
      return new HttpResponse(null, { status: 204, headers: { ETag: '"r4"' } });
    }),
  );
  const queryClient = new QueryClient();
  const syncQueue = new SyncQueue(queryClient);
  queryClient.setQueryData<DriveNode[]>(childrenKey("root"), [
    { id: "n", name: "n.md", kind: "markdown", modifiedTime: "2020-01-01T00:00:00.000Z" },
  ]);
  await writeCachedFile("n", "text", '"r1"');
  const [scanned] = await readVaultDocuments(queryClient);
  // The rename gave the note a new revision after the scan.
  queryClient.setQueryData(["files", "n", "content"], { text: "text", revision: '"r2"' });

  saveVaultDocument(syncQueue, freshNote(queryClient, scanned), "text, checked off");
  await expect.poll(() => syncQueue.getFileState("n").status).toBe("synced");
  expect(driveText).toBe("text, checked off");
  syncQueue.dispose();
});
