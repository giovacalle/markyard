import { act, fireEvent, render, screen, within } from "@testing-library/react";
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
  type MockInstance,
  vi,
} from "vite-plus/test";
import type { CloudUserState } from "./api";
import { App } from "./App";
import { CLOUD_STATE_PUSH_DELAY_MS, readLocalCloudState } from "./cloudState";
import { CLOUD_STATE_STAMP_KEY } from "./cloudStateStamp";
import { isNoteLocked } from "./lockedNotes";
import { getSettings, updateSettings } from "./settings";
import { getViewPrefs, setViewPref } from "./viewPrefs";
import { findNoteHeading } from "./test-editor";

const server = setupServer();

const puts: { state: CloudUserState; updatedAt: number }[] = [];
let fetchSpy: MockInstance<typeof fetch>;

/**
 * The method of every `/api/state` request, handled or not. It is recorded when the app calls
 * `fetch`, which a push does synchronously inside its debounce timer, so a "no PUT" check right
 * after advancing the fake clock cannot pass before a wrong PUT is seen.
 */
function stateRequests(): string[] {
  return fetchSpy.mock.calls.flatMap(([input, init]) => {
    const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
    return new URL(url, location.href).pathname === "/api/state" ? [init?.method ?? "GET"] : [];
  });
}

/** Runs the cloud-state push debounce, plus `extraMs`, on the fake clock. */
async function advancePastPushDelay(extraMs = 0) {
  await act(() => vi.advanceTimersByTimeAsync(CLOUD_STATE_PUSH_DELAY_MS + extraMs));
}

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
  fetchSpy = vi.spyOn(globalThis, "fetch");
});

beforeEach(() => {
  // Installed before `render` so the push debounce is always a fake timer; `shouldAdvanceTime`
  // keeps the zero-delay timers TanStack Query and MSW schedule running.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
  server.resetHandlers();
  history.replaceState(null, "", "/");
  fetchSpy.mockClear();
  puts.length = 0;
});

afterAll(() => {
  fetchSpy.mockRestore();
  server.close();
});

const MODIFIED = "2026-11-20T12:00:00.000Z";

function node(id: string, name: string, kind: "folder" | "markdown") {
  return { id, name, kind, modifiedTime: MODIFIED };
}

function markdown(text: string, etag: string) {
  return new HttpResponse(text, {
    headers: { "Content-Type": "application/octet-stream", ETag: `"${etag}"` },
  });
}

function vault(session: { cloudSync?: boolean }) {
  server.use(
    http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com", ...session })),
    http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
    http.get("/api/folders/root-id/children", () =>
      HttpResponse.json({
        nodes: [node("work-id", "Work", "folder"), node("doc-1", "a.md", "markdown")],
      }),
    ),
    http.get("/api/folders/work-id/children", () =>
      HttpResponse.json({ nodes: [node("doc-2", "b.md", "markdown")] }),
    ),
    http.get("/api/files/doc-1/content", () => markdown("# Alpha", "e1")),
    http.get("/api/files/doc-2/content", () => markdown("# Beta", "e2")),
  );
}

function cloud(remote: {
  state: (CloudUserState & { readOnly?: boolean }) | null;
  updatedAt: number | null;
}) {
  server.use(
    http.get("/api/state", () => HttpResponse.json({ enabled: true, ...remote })),
    http.put("/api/state", async ({ request }) => {
      const body = (await request.json()) as { state: CloudUserState; updatedAt: number };
      puts.push(body);
      return HttpResponse.json({ enabled: true, state: body.state, updatedAt: body.updatedAt });
    }),
  );
}

describe("cloud state sync", () => {
  it("never calls /api/state when the session has no cloud sync", async () => {
    vault({});
    render(<App />);

    const work = await screen.findByRole("treeitem", { name: /Work/ });
    fireEvent.click(work);
    await within(work).findByRole("treeitem", { name: /b\.md/ });
    act(() => setViewPref("focusMode", true));
    fireEvent.click(screen.getByRole("button", { name: /Account:/ }));
    fireEvent.click(await screen.findByRole("radio", { name: "Dark" }));
    await advancePastPushDelay(300);

    expect(stateRequests()).toEqual([]);
    expect(localStorage.getItem(CLOUD_STATE_STAMP_KEY)).toBeNull();
  });

  it("also stays off when the session says cloudSync: false", async () => {
    vault({ cloudSync: false });
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(stateRequests()).toEqual([]);
  });

  it("hydrates theme, folders, the last note and view modes from a newer cloud state", async () => {
    vault({ cloudSync: true });
    cloud({
      state: {
        theme: "dark",
        lastOpenFileId: "doc-2",
        expandedFolders: ["work-id"],
        readOnly: true,
        focusMode: false,
        typewriterMode: true,
        infoDrawerOpen: false,
      },
      updatedAt: 5000,
    });
    render(<App />);

    const preview = await screen.findByRole("region", { name: "Editor" });
    const view = await findNoteHeading(preview, "Beta");
    expect(new URLSearchParams(location.search).get("file")).toBe("doc-2");
    const work = screen.getByRole("treeitem", { name: /Work/ });
    expect(work).toHaveAttribute("aria-expanded", "true");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(localStorage.getItem("markyard-theme")).toBe("dark");
    expect(getViewPrefs()).toMatchObject({ typewriterMode: true });
    expect(getViewPrefs()).not.toHaveProperty("readOnly");
    // Legacy global `readOnly: true` from cloud state is ignored: the note stays editable.
    expect(isNoteLocked("doc-2")).toBe(false);
    expect(view.state.readOnly).toBe(false);
    expect(localStorage.getItem(CLOUD_STATE_STAMP_KEY)).toBe("5000");

    // Applying the cloud's state is not a local change: no PUT echoes it back.
    await advancePastPushDelay(300);
    expect(stateRequests()).toEqual(["GET"]);
  });

  it("does not replace a note the user opened explicitly", async () => {
    vault({ cloudSync: true });
    cloud({ state: { lastOpenFileId: "doc-2" }, updatedAt: 5000 });
    history.replaceState(null, "", "/?file=doc-1");
    render(<App />);

    const preview = await screen.findByRole("region", { name: "Editor" });
    await findNoteHeading(preview, "Alpha");
    // The cloud state applied but kept doc-1, so this device is newer and schedules a push.
    await vi.waitFor(() =>
      expect(Number(localStorage.getItem(CLOUD_STATE_STAMP_KEY))).toBeGreaterThan(5000),
    );
    await advancePastPushDelay();
    await vi.waitFor(() => expect(puts.length).toBe(1));
    expect(new URLSearchParams(location.search).get("file")).toBe("doc-1");
    expect(puts[0].state.lastOpenFileId).toBe("doc-1");
    expect(puts[0].updatedAt).toBeGreaterThan(5000);
  });

  it("pushes local changes in one debounced PUT", async () => {
    vault({ cloudSync: true });
    cloud({ state: { theme: "light" }, updatedAt: 5000 });
    render(<App />);

    const work = await screen.findByRole("treeitem", { name: /Work/ });
    await vi.waitFor(() => expect(localStorage.getItem(CLOUD_STATE_STAMP_KEY)).toBe("5000"));

    fireEvent.click(screen.getByRole("button", { name: /Account:/ }));
    const dark = await screen.findByRole("radio", { name: "Dark" });
    // Three local changes back to back: nothing awaits until the debounce is advanced on purpose.
    fireEvent.click(dark);
    act(() => setViewPref("focusMode", true));
    fireEvent.click(work);
    expect(Number(localStorage.getItem(CLOUD_STATE_STAMP_KEY))).toBeGreaterThan(5000);
    expect(stateRequests()).toEqual(["GET"]);
    expect(puts).toEqual([]);

    await advancePastPushDelay();
    await within(work).findByRole("treeitem", { name: /b\.md/ });
    await vi.waitFor(() => expect(puts.length).toBe(1));
    expect(puts[0].state).toMatchObject({
      theme: "dark",
      expandedFolders: ["work-id"],
      focusMode: true,
    });
    expect(puts[0].state).not.toHaveProperty("readOnly");
    expect(puts[0].updatedAt).toBe(Number(localStorage.getItem(CLOUD_STATE_STAMP_KEY)));
    await advancePastPushDelay(300);
    expect(stateRequests()).toEqual(["GET", "PUT"]);
    expect(puts.length).toBe(1);
  });

  it("seeds an empty cloud with this device's state", async () => {
    localStorage.setItem("markyard-theme", "dark");
    vault({ cloudSync: true });
    cloud({ state: null, updatedAt: null });
    render(<App />);

    // Hydration pushes at once (no debounce) when the cloud is empty.
    await vi.waitFor(() => expect(puts.length).toBe(1));
    expect(puts[0].state).toMatchObject({ theme: "dark", expandedFolders: [] });
    expect(puts[0].updatedAt).toBeGreaterThan(0);
  });

  it("keeps newer local state over a stale cloud state and pushes it up", async () => {
    localStorage.setItem("markyard-theme", "light");
    localStorage.setItem(CLOUD_STATE_STAMP_KEY, "9000");
    vault({ cloudSync: true });
    cloud({ state: { theme: "dark", readOnly: true }, updatedAt: 5000 });
    render(<App />);

    // Hydration pushes at once (no debounce) when local state is newer.
    await vi.waitFor(() => expect(puts.length).toBe(1));
    expect(puts[0]).toMatchObject({ state: { theme: "light" }, updatedAt: 9000 });
    expect(puts[0].state).not.toHaveProperty("readOnly");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("adopts a newer winner returned by PUT without pushing again", async () => {
    vault({ cloudSync: true });
    server.use(
      http.get("/api/state", () =>
        HttpResponse.json({ enabled: true, state: { theme: "light" }, updatedAt: 5000 }),
      ),
      http.put("/api/state", async ({ request }) => {
        puts.push((await request.json()) as { state: CloudUserState; updatedAt: number });
        return HttpResponse.json({
          enabled: true,
          state: { theme: "system", focusMode: true },
          updatedAt: Date.now() + 60_000,
        });
      }),
    );
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });
    await vi.waitFor(() => expect(localStorage.getItem(CLOUD_STATE_STAMP_KEY)).toBe("5000"));

    fireEvent.click(screen.getByRole("button", { name: /Account:/ }));
    fireEvent.click(await screen.findByRole("radio", { name: "Dark" }));

    await advancePastPushDelay();
    await vi.waitFor(() => expect(getViewPrefs().focusMode).toBe(true));
    expect(localStorage.getItem("markyard-theme")).toBe("system");
    await advancePastPushDelay(300);
    expect(stateRequests()).toEqual(["GET", "PUT"]);
    expect(puts.length).toBe(1);
  });

  it("hydrates the Settings fields from a newer cloud state without echoing them", async () => {
    vault({ cloudSync: true });
    cloud({
      state: {
        theme: "light",
        rootFolderId: "root-id",
        attachmentsFolder: "Media",
        showAttachmentsFolder: false,
        dailyNotesFolder: "Daily",
        templatesFolder: "Snippets",
        defaultMode: "edit",
        linkPreviewsEnabled: false,
      },
      updatedAt: 5000,
    });
    render(<App />);

    await screen.findByRole("treeitem", { name: /a\.md/ });
    await vi.waitFor(() =>
      expect(getSettings()).toEqual({
        attachmentsFolder: "Media",
        showAttachmentsFolder: false,
        dailyNotesFolder: "Daily",
        templatesFolder: "Snippets",
        stylesFolder: "_styles",
        customCss: true,
        pluginsFolder: "_plugins",
        userPlugins: true,
        approvedPlugins: [],
        layout: "default",
        defaultMode: "edit",
        linkPreviewsEnabled: false,
      }),
    );
    expect(JSON.parse(localStorage.getItem("markyard:settings") ?? "{}")).toMatchObject({
      dailyNotesFolder: "Daily",
    });
    await advancePastPushDelay(300);
    expect(stateRequests()).toEqual(["GET"]);
  });

  it("pushes Settings changes, echoing the server's vault folder", async () => {
    vault({ cloudSync: true });
    cloud({ state: { theme: "light", rootFolderId: "root-id" }, updatedAt: 5000 });
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });
    await vi.waitFor(() => expect(localStorage.getItem(CLOUD_STATE_STAMP_KEY)).toBe("5000"));

    act(() =>
      updateSettings({
        attachmentsFolder: "Media",
        showAttachmentsFolder: false,
        dailyNotesFolder: "Daily",
        templatesFolder: "Snippets",
        defaultMode: "edit",
        linkPreviewsEnabled: false,
      }),
    );
    expect(Number(localStorage.getItem(CLOUD_STATE_STAMP_KEY))).toBeGreaterThan(5000);

    await advancePastPushDelay();
    await vi.waitFor(() => expect(puts.length).toBe(1));
    expect(puts[0].state).toMatchObject({
      theme: "light",
      rootFolderId: "root-id",
      attachmentsFolder: "Media",
      showAttachmentsFolder: false,
      dailyNotesFolder: "Daily",
      templatesFolder: "Snippets",
      defaultMode: "edit",
      linkPreviewsEnabled: false,
    });
  });

  it("includes stylesFolder, customCss and layout in readLocalCloudState", () => {
    updateSettings({ stylesFolder: "theme", customCss: false, layout: "borderless" });
    expect(readLocalCloudState("root-id")).toMatchObject({
      attachmentsFolder: "_attachments",
      templatesFolder: "Templates",
      stylesFolder: "theme",
      customCss: false,
      layout: "borderless",
    });
  });

  it("adopts stylesFolder (including nested paths), customCss and layout from /api/state and applies data-layout", async () => {
    vault({ cloudSync: true });
    cloud({
      state: {
        theme: "light",
        rootFolderId: "root-id",
        stylesFolder: "/Meta/Styles/",
        customCss: false,
        layout: "borderless",
      },
      updatedAt: 5000,
    });
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });
    await vi.waitFor(() =>
      expect(getSettings()).toMatchObject({
        stylesFolder: "Meta/Styles",
        customCss: false,
        layout: "borderless",
      }),
    );
    expect(document.documentElement.dataset.layout).toBe("borderless");
    await advancePastPushDelay(300);
    expect(stateRequests()).toEqual(["GET"]);
  });

  it("ignores an empty or invalid remote stylesFolder, non-boolean customCss and invalid layout", async () => {
    updateSettings({ stylesFolder: "mine", customCss: false, layout: "borderless" });
    localStorage.setItem(CLOUD_STATE_STAMP_KEY, "1");
    vault({ cloudSync: true });
    cloud({
      state: {
        theme: "light",
        rootFolderId: "root-id",
        templatesFolder: "Tpl",
        ...({
          stylesFolder: "Meta//Styles",
          customCss: "nope",
          layout: "floating",
        } as unknown as Partial<CloudUserState>),
      },
      updatedAt: 5000,
    });
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });
    await vi.waitFor(() => expect(getSettings().templatesFolder).toBe("Tpl"));
    expect(getSettings()).toMatchObject({
      stylesFolder: "mine",
      customCss: false,
      layout: "borderless",
    });

    act(() => updateSettings({ stylesFolder: "   " }));
    expect(getSettings().stylesFolder).toBe("mine");
  });

  it("pushes stylesFolder, customCss and layout changes over /api/state", async () => {
    vault({ cloudSync: true });
    cloud({ state: { theme: "light", rootFolderId: "root-id" }, updatedAt: 5000 });
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });
    await vi.waitFor(() => expect(localStorage.getItem(CLOUD_STATE_STAMP_KEY)).toBe("5000"));

    act(() => updateSettings({ customCss: false }));
    expect(Number(localStorage.getItem(CLOUD_STATE_STAMP_KEY))).toBeGreaterThan(5000);
    await advancePastPushDelay();
    await vi.waitFor(() => expect(puts.length).toBe(1));
    expect(puts[0].state).toMatchObject({ customCss: false, stylesFolder: "_styles" });

    act(() => updateSettings({ stylesFolder: "theme", layout: "borderless" }));
    await advancePastPushDelay();
    await vi.waitFor(() => expect(puts.length).toBe(2));
    expect(puts[1].state).toMatchObject({
      customCss: false,
      stylesFolder: "theme",
      layout: "borderless",
    });
  });

  it("does not bump the cloud stamp or send a PUT on a settings edit that changes nothing", async () => {
    vault({ cloudSync: true });
    cloud({ state: { theme: "light", rootFolderId: "root-id" }, updatedAt: 5000 });
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });
    await vi.waitFor(() => expect(localStorage.getItem(CLOUD_STATE_STAMP_KEY)).toBe("5000"));

    act(() => updateSettings({ stylesFolder: " _styles ", customCss: true }));
    await advancePastPushDelay(300);

    expect(localStorage.getItem(CLOUD_STATE_STAMP_KEY)).toBe("5000");
    expect(stateRequests()).toEqual(["GET"]);
    expect(puts).toEqual([]);
  });

  it("hydrates pluginsFolder, userPlugins and approvedPlugins from /api/state without echoing a no-op reorder", async () => {
    const hashA = "a".repeat(64);
    const hashB = "b".repeat(64);
    vault({ cloudSync: true });
    cloud({
      state: {
        theme: "light",
        rootFolderId: "root-id",
        pluginsFolder: " / Meta / Plugins / ",
        userPlugins: false,
        approvedPlugins: [hashB, hashA],
      },
      updatedAt: 5000,
    });
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });
    await vi.waitFor(() =>
      expect(getSettings()).toMatchObject({
        pluginsFolder: "Meta/Plugins",
        userPlugins: false,
        approvedPlugins: [hashA, hashB],
      }),
    );

    // Neither hydration nor a no-op update with the same approved hashes in another order pushes.
    act(() => updateSettings({ approvedPlugins: [hashB, hashA] }));
    await advancePastPushDelay(300);
    expect(localStorage.getItem(CLOUD_STATE_STAMP_KEY)).toBe("5000");
    expect(stateRequests()).toEqual(["GET"]);
    expect(puts).toEqual([]);
  });

  it("pushes pluginsFolder, userPlugins and approvedPlugins changes over /api/state", async () => {
    const hashA = "a".repeat(64);
    const hashB = "b".repeat(64);
    const hashC = "c".repeat(64);
    vault({ cloudSync: true });
    cloud({
      state: {
        theme: "light",
        rootFolderId: "root-id",
        pluginsFolder: " / Meta / Plugins / ",
        userPlugins: false,
        approvedPlugins: [hashB, hashA],
      },
      updatedAt: 5000,
    });
    render(<App />);
    await screen.findByRole("treeitem", { name: /a\.md/ });
    await vi.waitFor(() => expect(localStorage.getItem(CLOUD_STATE_STAMP_KEY)).toBe("5000"));

    act(() => updateSettings({ userPlugins: true, approvedPlugins: [hashA, hashC] }));
    await advancePastPushDelay();
    await vi.waitFor(() => expect(puts.length).toBe(1));
    expect(puts[0].state).toMatchObject({
      pluginsFolder: "Meta/Plugins",
      userPlugins: true,
      approvedPlugins: [hashA, hashC],
    });
  });

  it("degrades silently when /api/state fails", async () => {
    vault({ cloudSync: true });
    server.use(
      http.get("/api/state", () => HttpResponse.error()),
      http.put("/api/state", () => HttpResponse.error()),
    );
    render(<App />);

    const work = await screen.findByRole("treeitem", { name: /Work/ });
    fireEvent.click(work);
    await within(work).findByRole("treeitem", { name: /b\.md/ });
    fireEvent.click(screen.getByRole("button", { name: /Account:/ }));
    fireEvent.click(await screen.findByRole("radio", { name: "Dark" }));
    await advancePastPushDelay(300);

    expect(stateRequests()).toEqual(["GET"]);
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
