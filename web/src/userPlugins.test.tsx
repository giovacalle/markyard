import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { DriveNode } from "./api";
import { Editor } from "./components/Editor";
import { DriveChanges, DriveChangesContext } from "./driveChanges";
import {
  hydrateQueryClient,
  updateChangesState,
  writeCachedFile,
  writeCachedFolder,
  writeCachedRoot,
  writeCachedSession,
} from "./localCache";
import { hashPlugin, parsePluginNote } from "./pluginCatalog";
import { clearSelfWrites } from "./selfWrites";
import { getSettings, subscribeSettings, updateSettings } from "./settings";
import { waitForNoteView } from "./test-editor";
import { childrenKey } from "./treeCache";
import {
  PLUGIN_APPROVAL_SEEN_KEY,
  approveUserPlugin,
  getUserPluginCatalog,
  pluginsDisabledByQuery,
  resetUserPluginsForTests,
  revokeUserPlugin,
  useUserPluginCatalog,
  useUserPluginsSync,
} from "./userPlugins";

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  server.resetHandlers();
  clearSelfWrites();
  resetUserPluginsForTests();
  history.replaceState(null, "", "/");
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  vi.restoreAllMocks();
});

afterAll(() => {
  server.close();
});

const MODIFIED = "2026-11-20T12:00:00.000Z";

function node(
  id: string,
  name: string,
  kind: "folder" | "markdown",
  modifiedTime = MODIFIED,
): DriveNode {
  return { id, name, kind, modifiedTime };
}

function markdown(text: string, etag: string) {
  return new HttpResponse(text, {
    headers: { "Content-Type": "application/octet-stream", ETag: `"${etag}"` },
  });
}

function pluginSource(name: string, language: string, body: string): string {
  return [
    "---",
    `name: ${name}`,
    "kind: fence",
    `language: ${language}`,
    "surfaces: [preview]",
    "capabilities: [source]",
    "---",
    "",
    "```js",
    body,
    "```",
    "",
  ].join("\n");
}

async function computeHash(text: string): Promise<string> {
  const parsed = parsePluginNote(text);
  if (!parsed.ok) throw new Error(`Expected valid plugin: ${parsed.reason}`);
  return hashPlugin(parsed.manifest, parsed.code);
}

function Harness({
  accountEmail = "owner@example.com",
  signedOut = false,
}: {
  accountEmail?: string;
  signedOut?: boolean;
}) {
  useUserPluginsSync({ accountEmail, signedOut });
  useUserPluginCatalog();
  return null;
}

function makeWrapper(client: QueryClient, driveChanges?: DriveChanges) {
  return function Wrapper({ children }: { children: ReactNode }) {
    const inner =
      driveChanges !== undefined ? (
        <DriveChangesContext.Provider value={driveChanges}>{children}</DriveChangesContext.Provider>
      ) : (
        children
      );
    return <QueryClientProvider client={client}>{inner}</QueryClientProvider>;
  };
}

describe("userPlugins sync and pruning", () => {
  it("loads direct .md plugin notes, updates live on local save, marks changed, and prunes old hash non-silently", async () => {
    const v1 = pluginSource(
      "Chart",
      "chart",
      "export default (root) => { root.textContent = 'v1'; };",
    );
    const v2 = pluginSource(
      "Chart",
      "chart",
      "export default (root) => { root.textContent = 'v2'; };",
    );
    const hashV1 = await computeHash(v1);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["root"], node("root-1", "Notes", "folder"));
    client.setQueryData(childrenKey("root-1"), [node("plugins-dir", "_plugins", "folder")]);
    client.setQueryData(childrenKey("plugins-dir"), [
      node("p1", "chart.md", "markdown"),
      node("sub", "nested", "folder"),
      node("img", "icon.png", "other" as "markdown"),
    ]);
    client.setQueryData(["files", "p1", "content"], { text: v1, revision: "e1" });

    updateSettings({ approvedPlugins: [hashV1] }, { silent: true });

    const settingsEvents: boolean[] = [];
    const unsubscribe = subscribeSettings(({ silent }) => settingsEvents.push(silent));

    render(<Harness />, { wrapper: makeWrapper(client) });

    await vi.waitFor(() => {
      const snap = getUserPluginCatalog();
      expect(snap.entries).toHaveLength(1);
      expect(snap.entries[0]).toMatchObject({
        id: "p1",
        fileName: "chart.md",
        status: "enabled",
        hash: hashV1,
      });
    });
    expect(localStorage.getItem(PLUGIN_APPROVAL_SEEN_KEY)).toContain(hashV1);

    // Local save edits p1 -> catalog updates live without reload, status becomes changed, old hash pruned non-silently.
    act(() => {
      client.setQueryData(["files", "p1", "content"], { text: v2, revision: "e2" });
    });

    await vi.waitFor(() => {
      expect(getUserPluginCatalog().entries[0]).toMatchObject({
        id: "p1",
        status: "changed",
        approved: false,
      });
    });
    await vi.waitFor(() => {
      expect(getSettings().approvedPlugins).toEqual([]);
    });
    expect(settingsEvents).toContain(false);
    unsubscribe();
  });

  it("updates live when a Drive change arrives for a plugin note", async () => {
    const v1 = pluginSource("Chart", "chart", "export default () => 'v1';");
    const v2 = pluginSource("Chart", "chart", "export default () => 'v2';");
    const hashV1 = await computeHash(v1);
    let remoteText = v1;

    server.use(
      http.get("/api/folders/plugins-dir/children", () =>
        HttpResponse.json({
          nodes: [node("p1", "chart.md", "markdown", "2026-11-21T12:00:00.000Z")],
        }),
      ),
      http.get("/api/files/p1/content", () => markdown(remoteText, "e2")),
      http.get("/api/changes", () =>
        HttpResponse.json({
          nextPageToken: "tok-2",
          hasMore: false,
          changes: [
            {
              fileId: "p1",
              removed: false,
              time: "2026-11-21T12:00:00.000Z",
              node: node("p1", "chart.md", "markdown", "2026-11-21T12:00:00.000Z"),
              parentIds: ["plugins-dir"],
            },
          ],
        }),
      ),
    );

    await writeCachedSession("owner@example.com");
    await writeCachedRoot(node("root-1", "Notes", "folder"));
    await updateChangesState({ startPageToken: "tok-1", recent: [] });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const driveChanges = new DriveChanges(client);
    client.setQueryData(["root"], node("root-1", "Notes", "folder"));
    client.setQueryData(childrenKey("root-1"), [node("plugins-dir", "_plugins", "folder")]);
    client.setQueryData(childrenKey("plugins-dir"), [node("p1", "chart.md", "markdown")]);
    client.setQueryData(["files", "p1", "content"], { text: v1, revision: "e1" });

    updateSettings({ approvedPlugins: [hashV1] }, { silent: true });

    render(<Harness />, { wrapper: makeWrapper(client, driveChanges) });
    await vi.waitFor(() => {
      expect(getUserPluginCatalog().entries[0]?.status).toBe("enabled");
    });

    // Remote device edits chart.md and Drive changes poll picks it up.
    remoteText = v2;
    await act(async () => {
      await driveChanges.poll();
    });

    await vi.waitFor(() => {
      expect(getUserPluginCatalog().entries[0]).toMatchObject({
        id: "p1",
        status: "changed",
        approved: false,
      });
    });
    expect(getSettings().approvedPlugins).toEqual([]);
  });

  it("never prunes approvals on an unknown (offline / uncached) folder read", async () => {
    const v1 = pluginSource("Chart", "chart", "export default () => 'v1';");
    const hashV1 = await computeHash(v1);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["root"], node("root-1", "Notes", "folder"));
    client.setQueryData(childrenKey("root-1"), [node("plugins-dir", "_plugins", "folder")]);
    client.setQueryData(childrenKey("plugins-dir"), [node("p1", "chart.md", "markdown")]);
    client.setQueryData(["files", "p1", "content"], { text: v1, revision: "e1" });
    updateSettings({ approvedPlugins: [hashV1] }, { silent: true });

    render(<Harness />, { wrapper: makeWrapper(client) });
    await vi.waitFor(() => {
      expect(getUserPluginCatalog().entries[0]?.status).toBe("enabled");
    });

    // Go offline with an uncached second plugin note -> readFolderNotes returns state: "unknown".
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    act(() => {
      client.setQueryData(childrenKey("plugins-dir"), [node("p-uncached", "other.md", "markdown")]);
    });

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(getSettings().approvedPlugins).toEqual([hashV1]);
  });

  it("never prunes a hash this device has never seen match (stale-device Cloud State race)", async () => {
    const oldNote = pluginSource("Chart", "chart", "export default () => 'old';");
    const newNote = pluginSource("Chart", "chart", "export default () => 'new-on-device-a';");
    const hashNew = await computeHash(newNote);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["root"], node("root-1", "Notes", "folder"));
    client.setQueryData(childrenKey("root-1"), [node("plugins-dir", "_plugins", "folder")]);
    client.setQueryData(childrenKey("plugins-dir"), [node("p1", "chart.md", "markdown")]);
    client.setQueryData(["files", "p1", "content"], { text: oldNote, revision: "e1" });

    // Device B received hashNew via Cloud State before Drive synced the edited file.
    updateSettings({ approvedPlugins: [hashNew] }, { silent: true });

    render(<Harness />, { wrapper: makeWrapper(client) });
    await vi.waitFor(() => {
      expect(getUserPluginCatalog().loaded).toBe(true);
      expect(getUserPluginCatalog().entries[0]?.status).toBe("needs-approval");
    });

    // Device B has a "known" read of oldNote, yet must NOT prune hashNew because it never saw hashNew match.
    expect(getSettings().approvedPlugins).toEqual([hashNew]);
  });

  it("never prunes approvals when the plugins folder is missing", async () => {
    const v1 = pluginSource("Chart", "chart", "export default () => 'v1';");
    const hashV1 = await computeHash(v1);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["root"], node("root-1", "Notes", "folder"));
    client.setQueryData(childrenKey("root-1"), [node("plugins-dir", "_plugins", "folder")]);
    client.setQueryData(childrenKey("plugins-dir"), [node("p1", "chart.md", "markdown")]);
    client.setQueryData(["files", "p1", "content"], { text: v1, revision: "e1" });
    updateSettings({ approvedPlugins: [hashV1] }, { silent: true });

    render(<Harness />, { wrapper: makeWrapper(client) });
    await vi.waitFor(() => {
      expect(getUserPluginCatalog().entries[0]?.status).toBe("enabled");
    });

    // Now the _plugins folder disappears from the root listing (or user types a missing folder path).
    act(() => {
      client.setQueryData(childrenKey("root-1"), []);
    });

    await vi.waitFor(() => {
      expect(getUserPluginCatalog().missingFolder).toBe("_plugins");
      expect(getUserPluginCatalog().entries).toEqual([]);
    });
    expect(getSettings().approvedPlugins).toEqual([hashV1]);
  });

  it("never prunes approvals across a vault switch or pluginsFolder change", async () => {
    const v1 = pluginSource("Chart", "chart", "export default () => 'v1';");
    const hashV1 = await computeHash(v1);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["root"], node("root-1", "Vault 1", "folder"));
    client.setQueryData(childrenKey("root-1"), [
      node("plugins-1", "_plugins", "folder"),
      node("alt-1", "AltPlugins", "folder"),
    ]);
    client.setQueryData(childrenKey("plugins-1"), [node("p1", "chart.md", "markdown")]);
    client.setQueryData(childrenKey("alt-1"), []);
    client.setQueryData(["files", "p1", "content"], { text: v1, revision: "e1" });
    updateSettings({ approvedPlugins: [hashV1] }, { silent: true });

    render(<Harness />, { wrapper: makeWrapper(client) });
    await vi.waitFor(() => {
      expect(getUserPluginCatalog().entries[0]?.status).toBe("enabled");
    });

    // Change pluginsFolder to an existing empty folder -> must NOT prune hashV1.
    act(() => {
      updateSettings({ pluginsFolder: "AltPlugins" });
    });
    await vi.waitFor(() => {
      expect(getUserPluginCatalog().entries).toEqual([]);
    });
    expect(getSettings().approvedPlugins).toEqual([hashV1]);

    // Switch back to _plugins, then switch to Vault 2 (which has its own empty _plugins folder).
    act(() => {
      updateSettings({ pluginsFolder: "_plugins" });
    });
    await vi.waitFor(() => {
      expect(getUserPluginCatalog().entries[0]?.status).toBe("enabled");
    });

    act(() => {
      client.setQueryData(childrenKey("root-2"), [node("plugins-2", "_plugins", "folder")]);
      client.setQueryData(childrenKey("plugins-2"), []);
      client.setQueryData(["root"], node("root-2", "Vault 2", "folder"));
    });
    await vi.waitFor(() => {
      expect(getUserPluginCatalog().entries).toEqual([]);
    });
    expect(getSettings().approvedPlugins).toEqual([hashV1]);
  });

  it("prunes approvals when a seen plugin note is deleted from the active plugins folder", async () => {
    const v1 = pluginSource("Chart", "chart", "export default () => 'v1';");
    const hashV1 = await computeHash(v1);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["root"], node("root-1", "Notes", "folder"));
    client.setQueryData(childrenKey("root-1"), [node("plugins-dir", "_plugins", "folder")]);
    client.setQueryData(childrenKey("plugins-dir"), [node("p1", "chart.md", "markdown")]);
    client.setQueryData(["files", "p1", "content"], { text: v1, revision: "e1" });
    updateSettings({ approvedPlugins: [hashV1] }, { silent: true });

    render(<Harness />, { wrapper: makeWrapper(client) });
    await vi.waitFor(() => {
      expect(getUserPluginCatalog().entries[0]?.status).toBe("enabled");
    });

    // Delete p1 from _plugins (folder still exists, now empty).
    act(() => {
      client.setQueryData(childrenKey("plugins-dir"), []);
    });

    await vi.waitFor(() => {
      expect(getSettings().approvedPlugins).toEqual([]);
    });
  });

  it("clears the device-local seen map on sign-out and account switch", async () => {
    const v1 = pluginSource("Chart", "chart", "export default () => 'v1';");
    const hashV1 = await computeHash(v1);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["root"], node("root-1", "Notes", "folder"));
    client.setQueryData(childrenKey("root-1"), [node("plugins-dir", "_plugins", "folder")]);
    client.setQueryData(childrenKey("plugins-dir"), [node("p1", "chart.md", "markdown")]);
    client.setQueryData(["files", "p1", "content"], { text: v1, revision: "e1" });
    updateSettings({ approvedPlugins: [hashV1] }, { silent: true });

    const { rerender } = render(<Harness accountEmail="a@example.com" signedOut={false} />, {
      wrapper: makeWrapper(client),
    });
    await vi.waitFor(() => {
      expect(localStorage.getItem(PLUGIN_APPROVAL_SEEN_KEY)).toContain(hashV1);
    });

    // Sign-out clears the map and catalog.
    rerender(<Harness accountEmail="a@example.com" signedOut={true} />);
    await vi.waitFor(() => {
      expect(localStorage.getItem(PLUGIN_APPROVAL_SEEN_KEY)).toBeNull();
      expect(getUserPluginCatalog().entries).toEqual([]);
    });

    // Account switch in localCache also clears the map.
    await writeCachedSession("a@example.com");
    await writeCachedFolder("root-1", []);
    await writeCachedFile("p1", v1, "e1");
    approveUserPlugin({ id: "p1", hash: hashV1 });
    expect(localStorage.getItem(PLUGIN_APPROVAL_SEEN_KEY)).toContain(hashV1);
    await writeCachedSession("b@example.com");
    expect(localStorage.getItem(PLUGIN_APPROVAL_SEEN_KEY)).toBeNull();
  });

  it("supports ?noplugins=1, approveUserPlugin cap, and revokeUserPlugin", () => {
    history.replaceState(null, "", "/?noplugins=1");
    resetUserPluginsForTests();
    expect(pluginsDisabledByQuery()).toBe(true);

    const hashes = Array.from({ length: 64 }, (_, i) => i.toString(16).padStart(64, "0"));
    updateSettings({ approvedPlugins: hashes });

    const sixtyFifth = "f".repeat(64);
    const refused = approveUserPlugin({ id: "p-65", hash: sixtyFifth });
    expect(refused.ok).toBe(false);
    expect(getSettings().approvedPlugins).toHaveLength(64);

    revokeUserPlugin({ id: "p-0", hash: hashes[0] });
    expect(getSettings().approvedPlugins).toHaveLength(63);

    const allowed = approveUserPlugin({ id: "p-65", hash: sixtyFifth });
    expect(allowed).toEqual({ ok: true });
    expect(getSettings().approvedPlugins).toContain(sixtyFifth);
  });

  it("recomputes catalog reactively when userPlugins or approvedPlugins changes", async () => {
    const v1 = pluginSource("Chart", "chart", "export default () => 'v1';");
    const hashV1 = await computeHash(v1);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["root"], node("root-1", "Notes", "folder"));
    client.setQueryData(childrenKey("root-1"), [node("plugins-dir", "_plugins", "folder")]);
    client.setQueryData(childrenKey("plugins-dir"), [node("p1", "chart.md", "markdown")]);
    client.setQueryData(["files", "p1", "content"], { text: v1, revision: "e1" });

    const { result } = renderHook(
      () => {
        useUserPluginsSync({ accountEmail: "owner@example.com", signedOut: false });
        return useUserPluginCatalog();
      },
      { wrapper: makeWrapper(client) },
    );

    await vi.waitFor(() => {
      expect(result.current.entries[0]?.status).toBe("needs-approval");
    });

    act(() => {
      approveUserPlugin({ id: "p1", hash: hashV1 });
    });
    await vi.waitFor(() => {
      expect(result.current.entries[0]?.status).toBe("enabled");
    });

    act(() => {
      updateSettings({ userPlugins: false });
    });
    await vi.waitFor(() => {
      expect(result.current.entries[0]?.status).toBe("off");
    });

    act(() => {
      revokeUserPlugin({ id: "p1", hash: hashV1 });
    });
    await vi.waitFor(() => {
      expect(result.current.entries[0]?.status).toBe("needs-approval");
    });
  });

  it("loads cached approved plugins and renders them when catalog fetches reject while navigator.onLine is true (#176)", async () => {
    const v1 = pluginSource(
      "Chart",
      "chart",
      "export default (root) => { root.textContent = 'cached-chart'; };",
    );
    const hashV1 = await computeHash(v1);
    const otherHash = "a".repeat(64);

    await writeCachedSession("owner@example.com");
    await writeCachedRoot(node("root-1", "Notes", "folder"));
    await writeCachedFolder("root-1", [node("plugins-dir", "_plugins", "folder")]);
    await writeCachedFolder("plugins-dir", [
      node("p1", "chart.md", "markdown"),
      node("p2", "uncached.md", "markdown"),
    ]);
    await writeCachedFile("p1", v1, '"e1"');

    // Device previously saw both p1 and p2 approved; p2 is uncached locally and must not be pruned
    // while the server is unreachable.
    localStorage.setItem(
      PLUGIN_APPROVAL_SEEN_KEY,
      JSON.stringify({
        p1: { hash: hashV1, rootId: "root-1", folderPath: "_plugins" },
        p2: { hash: otherHash, rootId: "root-1", folderPath: "_plugins" },
      }),
    );
    updateSettings({ approvedPlugins: [hashV1, otherHash] }, { silent: true });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await hydrateQueryClient(client, null);

    expect(navigator.onLine).toBe(true);
    server.use(
      http.get("/api/folders/root-1/children", () => HttpResponse.error()),
      http.get("/api/folders/plugins-dir/children", () => HttpResponse.error()),
      http.get("/api/files/p1/content", () => HttpResponse.error()),
      http.get("/api/files/p2/content", () => HttpResponse.error()),
    );

    // A leading line keeps the initial cursor off the fence, so it renders as a widget.
    const { container } = render(
      <>
        <Harness />
        <Editor initialText={"Intro\n\n```chart\n42\n```\n"} onChange={() => {}} />
      </>,
      { wrapper: makeWrapper(client) },
    );
    const shadow = (await waitForNoteView(container)).root as ShadowRoot;

    await vi.waitFor(() => {
      const snap = getUserPluginCatalog();
      expect(snap.loaded).toBe(true);
      expect(snap.entries).toHaveLength(1);
      expect(snap.entries[0]).toMatchObject({
        id: "p1",
        fileName: "chart.md",
        status: "enabled",
        hash: hashV1,
      });
    });

    await vi.waitFor(() => {
      expect(shadow.querySelector("iframe.user-plugin-frame")).not.toBeNull();
    });
    expect(getSettings().approvedPlugins).toEqual([hashV1, otherHash].sort());
  });

  it("keeps catalog unloaded when an unknown read yields zero cached notes (#176)", async () => {
    await writeCachedSession("owner@example.com");
    await writeCachedRoot(node("root-1", "Notes", "folder"));
    await writeCachedFolder("root-1", [node("plugins-dir", "_plugins", "folder")]);
    await writeCachedFolder("plugins-dir", [node("p-uncached", "chart.md", "markdown")]);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await hydrateQueryClient(client, null);

    let contentAttempts = 0;
    server.use(
      http.get("/api/folders/root-1/children", () => HttpResponse.error()),
      http.get("/api/folders/plugins-dir/children", () => HttpResponse.error()),
      http.get("/api/files/p-uncached/content", () => {
        contentAttempts += 1;
        return HttpResponse.error();
      }),
    );

    render(<Harness />, { wrapper: makeWrapper(client) });

    await vi.waitFor(() => {
      expect(contentAttempts).toBeGreaterThan(0);
    });
    expect(getUserPluginCatalog().loaded).toBe(false);
    expect(getUserPluginCatalog().entries).toEqual([]);
  });

  it("keeps epoch-transition no-prune protection when the first read after a root switch is unknown (#176)", async () => {
    const v1 = pluginSource("Chart", "chart", "export default () => 'v1';");
    const v2 = pluginSource("Table", "table", "export default () => 'v2';");
    const v3 = pluginSource("Badge", "badge", "export default () => 'v3';");
    const hashV1 = await computeHash(v1);
    const hashV2 = await computeHash(v2);
    const hashV3 = await computeHash(v3);

    localStorage.setItem(
      PLUGIN_APPROVAL_SEEN_KEY,
      JSON.stringify({
        p1: { hash: hashV1, rootId: "root-1", folderPath: "_plugins" },
        p2: { hash: hashV2, rootId: "root-2", folderPath: "_plugins" },
      }),
    );
    updateSettings({ approvedPlugins: [hashV1, hashV2, hashV3] }, { silent: true });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["root"], node("root-1", "Vault 1", "folder"));
    client.setQueryData(childrenKey("root-1"), [node("plugins-1", "_plugins", "folder")]);
    client.setQueryData(childrenKey("plugins-1"), [node("p1", "chart.md", "markdown")]);
    client.setQueryData(["files", "p1", "content"], { text: v1, revision: "e1" });

    server.use(http.get("/api/files/p2/content", () => HttpResponse.error()));

    render(<Harness />, { wrapper: makeWrapper(client) });
    await vi.waitFor(() => {
      expect(getUserPluginCatalog().entries[0]?.id).toBe("p1");
    });

    // Switch to root-2 where p3 is cached but p2's fetch fails -> first read is state: "unknown".
    act(() => {
      client.setQueryData(childrenKey("root-2"), [node("plugins-2", "_plugins", "folder")]);
      client.setQueryData(childrenKey("plugins-2"), [
        node("p2", "table.md", "markdown"),
        node("p3", "badge.md", "markdown"),
      ]);
      client.setQueryData(["files", "p3", "content"], { text: v3, revision: "e3" });
      client.setQueryData(["root"], node("root-2", "Vault 2", "folder"));
    });
    await vi.waitFor(() => {
      expect(getUserPluginCatalog().entries.map((entry) => entry.id)).toEqual(["p3"]);
    });

    // Next read is the first "known" read on root-2 (now empty): epochTransition must still guard
    // against pruning hashV2 from that first known read.
    act(() => {
      client.setQueryData(childrenKey("plugins-2"), []);
    });
    await vi.waitFor(() => {
      expect(getUserPluginCatalog().entries).toEqual([]);
    });
    expect(getSettings().approvedPlugins).toEqual([hashV1, hashV2, hashV3].sort());
  });
});
