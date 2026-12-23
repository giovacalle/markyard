import { act, fireEvent, render, screen } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import { App } from "./App";
import { VAULT_PIN_STORAGE_KEY } from "./vaultSync";

const server = setupServer();

beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  server.resetHandlers();
  localStorage.removeItem(VAULT_PIN_STORAGE_KEY);
  history.replaceState(null, "", "/");
});
afterAll(() => server.close());

const MODIFIED = "2020-01-01T00:00:00.000Z";

function node(id: string, name: string, kind: "folder" | "markdown") {
  return { id, name, kind, modifiedTime: MODIFIED };
}

/** A vault with a "Work" folder. Records every request that lists something, by path. */
function vault(options: { snapshot?: boolean; truncated?: boolean } = {}) {
  const listed: string[] = [];
  const polls = { count: 0 };
  server.events.removeAllListeners();
  server.events.on("request:start", ({ request }) => {
    const { pathname } = new URL(request.url);
    if (/^\/api\/(root|folders|vault\/index)/.test(pathname)) {
      listed.push(pathname);
    }
    if (pathname === (options.snapshot ? "/api/vault/index" : "/api/changes")) {
      polls.count += 1;
    }
  });
  server.use(
    http.get("/api/session", () =>
      HttpResponse.json({
        email: "owner@example.com",
        ...(options.snapshot && {
          backend: "s3",
          capabilities: { changes: "snapshot" },
        }),
      }),
    ),
    http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
    http.get("/api/folders/root-id/children", () =>
      HttpResponse.json({ nodes: [node("work-id", "Work", "folder")] }),
    ),
    http.get("/api/folders/work-id/children", () =>
      HttpResponse.json({ nodes: [node("doc-1", "a.md", "markdown")] }),
    ),
    http.get("/api/files/doc-1/content", () => new HttpResponse("a", { headers: { ETag: '"1"' } })),
    http.get("/api/changes/start-token", () => HttpResponse.json({ startPageToken: "t1" })),
    http.get("/api/changes", () =>
      HttpResponse.json({ nextPageToken: "t1", hasMore: false, changes: [] }),
    ),
    http.get("/api/vault/index", () =>
      HttpResponse.json({
        rootId: "root-id",
        folders: [{ id: "work-id", name: "Work", parentId: "root-id", modifiedTime: MODIFIED }],
        files: [{ id: "doc-1", name: "a.md", parentId: "work-id", modifiedTime: MODIFIED }],
        truncated: options.truncated ?? false,
      }),
    ),
  );
  return { listed, polls };
}

async function settle() {
  await act(() => new Promise((resolve) => setTimeout(resolve, 150)));
}

async function openWithWorkExpanded(polls: { count: number }) {
  render(<App />);
  fireEvent.click(await screen.findByRole("treeitem", { name: /Work/ }));
  await screen.findByRole("treeitem", { name: /a\.md/ });
  await settle();
  return polls.count;
}

async function returnToApp() {
  act(() => {
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    window.dispatchEvent(new Event("focus"));
  });
  await settle();
}

describe("returning to the app (#228)", () => {
  it("lists no folder again when the changes feed has nothing new", async () => {
    const { listed, polls } = vault();
    const before = await openWithWorkExpanded(polls);
    listed.length = 0;
    await returnToApp();
    expect(polls.count).toBe(before + 1);
    // The root folder alone: another device may have switched the vault to another one.
    expect(listed).toEqual(["/api/root"]);
  });

  it("shows the new vault folder when another device switched to it", async () => {
    const { polls } = vault();
    await openWithWorkExpanded(polls);
    server.use(
      http.get("/api/root", () => HttpResponse.json(node("root-2", "Other notes", "folder"))),
      http.get("/api/folders/root-2/children", () =>
        HttpResponse.json({ nodes: [node("doc-2", "second.md", "markdown")] }),
      ),
    );
    await returnToApp();
    expect(await screen.findByRole("treeitem", { name: /second\.md/ })).toBeInTheDocument();
  });

  it("lists the folders again while the changes feed fails", async () => {
    const { listed, polls } = vault();
    await openWithWorkExpanded(polls);
    server.use(
      http.get("/api/changes", () =>
        HttpResponse.json({ code: "internal", message: "Failed" }, { status: 500 }),
      ),
    );
    await returnToApp();
    listed.length = 0;
    await returnToApp();
    expect(listed).toContain("/api/folders/work-id/children");
  });

  it("tries again to list a changed folder when that failed", async () => {
    const { polls } = vault();
    await openWithWorkExpanded(polls);
    let changed = true;
    let requests = 0;
    server.use(
      http.get("/api/changes", () => {
        const changes = changed
          ? [
              {
                fileId: "doc-2",
                removed: false,
                time: "2026-11-02T10:00:00.000Z",
                node: node("doc-2", "second.md", "markdown"),
                parentIds: ["work-id"],
              },
            ]
          : [];
        changed = false;
        return HttpResponse.json({ nextPageToken: "t2", hasMore: false, changes });
      }),
      http.get("/api/folders/work-id/children", () => {
        requests += 1;
        return requests === 1
          ? HttpResponse.json({ code: "bad_request", message: "Failed" }, { status: 400 })
          : HttpResponse.json({
              nodes: [node("doc-1", "a.md", "markdown"), node("doc-2", "second.md", "markdown")],
            });
      }),
    );
    await returnToApp();
    expect(requests).toBe(1);
    await returnToApp();
    expect(await screen.findByRole("treeitem", { name: /second\.md/ })).toBeInTheDocument();
  });

  it("lists the folders again when a truncated index can hide deletions", async () => {
    const { listed, polls } = vault({ snapshot: true, truncated: true });
    await openWithWorkExpanded(polls);
    listed.length = 0;
    await returnToApp();
    expect(listed.toSorted()).toEqual([
      "/api/folders/root-id/children",
      "/api/folders/work-id/children",
      "/api/root",
      "/api/vault/index",
    ]);
  });

  it("lists a pinned vault once, not on every return", async () => {
    localStorage.setItem(VAULT_PIN_STORAGE_KEY, "1");
    const { listed, polls } = vault();
    await openWithWorkExpanded(polls);
    await returnToApp();
    await returnToApp();
    expect(listed.filter((path) => path === "/api/vault/index")).toHaveLength(1);
  });
});
