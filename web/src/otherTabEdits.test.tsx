import { QueryClient } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ApiError } from "./api";
import { App } from "./App";
import { preloadEditor } from "./components/DocumentView";
import {
  pendingVersions,
  readCachedFile,
  readPendingWrite,
  upsertPendingWrite,
  writeCachedFile,
  writeCachedFolder,
  writeCachedRoot,
  writeCachedSession,
} from "./localCache";
import { SyncQueue } from "./syncQueue";
import { contentResponse, deferred, node, pressSave, startServer } from "./test-app";
import { enterEditor, waitForNoteView } from "./test-editor";
import { changeConnection, setOnline } from "./test-online";
import { settled } from "./test-settled";

const server = startServer();
const NOTE = "doc-1";
const BASE = { text: "base", revision: '"r1"' };

/** The server's copy of the note, which refuses a save made from another revision. */
let remote = BASE;

beforeAll(async () => {
  await preloadEditor();
});

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  remote = BASE;
  let saves = 1;
  server.use(
    http.get("/api/files/doc-1/content", () => contentResponse(remote.text, remote.revision)),
    http.put("/api/files/doc-1/content", async ({ request }) => {
      if (request.headers.get("If-Match") !== remote.revision) {
        return HttpResponse.json({ code: "conflict", message: "Changed" }, { status: 412 });
      }
      saves += 1;
      remote = { text: await request.text(), revision: `"r${saves}"` };
      return new HttpResponse(null, { status: 204, headers: { ETag: remote.revision } });
    }),
  );
});

/** A tab that shows the note as `shown`. Tabs share the stored edits, and nothing else. */
function openTab(shown = BASE) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const queue = new SyncQueue(queryClient);
  const key = ["files", NOTE, "content"];
  queryClient.setQueryData(key, shown);
  let base = shown;
  return {
    queue,
    type: (text: string) => queue.enqueueSave(NOTE, text, base.revision, base.text),
    /** Reads the server's copy again, as an open note does on focus. */
    refetch: () => {
      base = remote;
      queryClient.setQueryData(key, remote);
      queue.observeRemoteRevision(NOTE, remote.revision, remote.text);
    },
    shownText: () => queryClient.getQueryData<typeof BASE>(key)?.text,
    status: () => queue.getFileState(NOTE).status,
    hasConflict: () => {
      const state = queue.getFileState(NOTE);
      return (
        state.status === "error" && state.error instanceof ApiError && state.error.status === 412
      );
    },
  };
}

async function unsentTexts(): Promise<string[]> {
  const row = await readPendingWrite(NOTE);
  return row === undefined ? [] : pendingVersions(row).map((version) => version.text);
}

describe("a note edited in two tabs", () => {
  it.each([
    { firstOnline: "first", other: "second" },
    { firstOnline: "second", other: "first" },
  ])(
    "keeps both offline edits, and reports a conflict to the $other tab when the $firstOnline one syncs before it",
    async ({ firstOnline }) => {
      setOnline(false);
      const first = openTab();
      const second = openTab();
      first.type("first tab");
      await settled();
      second.type("second tab");
      await settled();
      expect(await unsentTexts()).toEqual(["first tab", "second tab"]);

      setOnline(true);
      const [early, late] = firstOnline === "first" ? [first, second] : [second, first];
      const [earlyText, lateText] =
        firstOnline === "first" ? ["first tab", "second tab"] : ["second tab", "first tab"];
      await early.queue.flushAll();
      await settled();
      expect(remote.text).toBe(earlyText);
      expect(early.status()).toBe("synced");
      expect(await unsentTexts()).toEqual([lateText]);

      await late.queue.flushAll();
      await settled();
      expect(late.hasConflict()).toBe(true);
      expect(remote.text).toBe(earlyText);
      expect(await unsentTexts()).toEqual([lateText]);
      first.queue.dispose();
      second.queue.dispose();
    },
  );

  it("keeps the edit of a closed tab for the next time the note is opened", async () => {
    setOnline(false);
    const closed = openTab();
    const open = openTab();
    closed.type("closed tab");
    await settled();
    closed.queue.dispose();
    open.type("open tab");
    await settled();

    setOnline(true);
    await open.queue.flushAll();
    await settled();
    expect(remote.text).toBe("open tab");
    open.queue.dispose();

    const reopened = openTab({ text: "closed tab", revision: BASE.revision });
    await reopened.queue.hydrate(true);
    await settled();
    expect(reopened.hasConflict()).toBe(true);
    expect(await unsentTexts()).toEqual(["closed tab"]);
    expect(remote.text).toBe("open tab");
    reopened.queue.dispose();
  });

  it("goes on editing its own version in each tab", async () => {
    setOnline(false);
    const first = openTab();
    const second = openTab();
    for (const text of ["1", "2", "3"]) {
      first.type(`first ${text}`);
      await settled();
      second.type(`second ${text}`);
      await settled();
    }
    expect(await unsentTexts()).toEqual(["first 3", "second 3"]);
    first.queue.dispose();
    second.queue.dispose();
  });

  it("drops only the version of the tab that discards its edit", async () => {
    setOnline(false);
    const first = openTab();
    const second = openTab();
    first.type("first tab");
    await settled();
    second.type("second tab");
    await settled();

    await first.queue.discardFile(NOTE, BASE.revision, BASE.text);
    expect(await unsentTexts()).toEqual(["second tab"]);
    first.queue.dispose();
    second.queue.dispose();
  });

  it("keeps the edit of another tab when a tab that does not show it discards", async () => {
    setOnline(false);
    const first = openTab();
    const second = openTab();
    first.type("first tab");
    await settled();
    await second.queue.discardFile(NOTE, BASE.revision, BASE.text);
    expect(await unsentTexts()).toEqual(["first tab"]);

    second.type("second tab");
    await settled();
    const merge = { knownText: "first tab", mergedText: "second tab" };
    first.queue.enqueueSave(NOTE, "both tabs", BASE.revision, BASE.text, merge);
    await settled();
    expect(await unsentTexts()).toEqual(["both tabs"]);
    await second.queue.discardFile(NOTE, BASE.revision, BASE.text);
    expect(await unsentTexts()).toEqual(["both tabs"]);
    first.queue.dispose();
    second.queue.dispose();
  });

  it("keeps the edit of another tab when one made apart from it is discarded before it is stored", async () => {
    setOnline(false);
    const first = openTab();
    const second = openTab();
    second.type("second tab");
    await settled();
    first.type("first tab");
    await first.queue.discardFile(NOTE);
    expect(await unsentTexts()).toEqual(["second tab"]);
    first.queue.dispose();
    second.queue.dispose();
  });

  it("keeps an edit another tab made on top of the one that is discarded", async () => {
    setOnline(false);
    const first = openTab();
    first.type("1");
    await settled();
    const second = openTab({ text: "1", revision: BASE.revision });
    second.type("12");
    await settled();

    await first.queue.discardFile(NOTE);
    expect(await unsentTexts()).toEqual(["12"]);
    expect(first.shownText()).toBe("12");
    first.queue.dispose();
    second.queue.dispose();
  });

  it("drops the stored edit too when the one that follows it is discarded before it is stored", async () => {
    setOnline(false);
    const tab = openTab();
    tab.type("1");
    await settled();
    tab.type("12");
    await tab.queue.discardFile(NOTE, BASE.revision, BASE.text);
    expect(await unsentTexts()).toEqual([]);
    tab.queue.dispose();
  });

  it("goes back to the server's text when the last edit is discarded before it is stored", async () => {
    setOnline(false);
    const tab = openTab();
    tab.type("1");
    await settled();
    tab.type("12");
    tab.type("123");
    await tab.queue.discardFile(NOTE);
    expect(await unsentTexts()).toEqual([]);
    expect(tab.shownText()).toBe("base");
    expect(await readCachedFile(NOTE)).toMatchObject(BASE);
    tab.queue.dispose();
  });

  it("keeps the stored edit when the note is renamed before the one that follows it is stored", async () => {
    setOnline(false);
    const tab = openTab();
    tab.type("1");
    await settled();
    tab.type("12");
    tab.queue.transferFileId(NOTE, "doc-2");
    await settled();
    expect(await unsentTexts()).toEqual(["1"]);
    tab.queue.dispose();
  });

  it("reports a conflict for an edit typed while the tab finds another tab's edit uploaded", async () => {
    setOnline(false);
    const first = openTab();
    const second = openTab();
    first.type("first tab");
    await settled();
    setOnline(true);
    const reading = deferred<void>();
    const answer = deferred<void>();
    server.use(
      http.put(
        "/api/files/doc-1/content",
        async () => {
          // The second tab sends the same edit, but the first one's upload ends before.
          await first.queue.flushAll();
          return HttpResponse.json({ code: "conflict", message: "Changed" }, { status: 412 });
        },
        { once: true },
      ),
      http.get(
        "/api/files/doc-1/content",
        async () => {
          reading.resolve();
          await answer.promise;
          return contentResponse(remote.text, remote.revision);
        },
        { once: true },
      ),
    );
    const flushing = second.queue.flushAll();
    await reading.promise;
    second.type("second tab");
    await vi.waitFor(async () => expect(await unsentTexts()).toEqual(["second tab"]));
    answer.resolve();
    await flushing;
    await settled();

    expect(remote.text).toBe("first tab");
    expect(second.hasConflict()).toBe(true);
    expect(await unsentTexts()).toEqual(["second tab"]);
    first.queue.dispose();
    second.queue.dispose();
  });

  it("raises no conflict when the tabs edit one after the other while online", async () => {
    const first = openTab();
    const second = openTab();
    for (const text of ["one", "two", "three"]) {
      for (const [tab, other] of [
        [first, second],
        [second, first],
      ]) {
        const next = `${remote.text} ${text}`;
        tab.type(next);
        await settled();
        expect(tab.status()).toBe("synced");
        expect(remote.text).toBe(next);
        other.refetch();
      }
    }
    expect(await unsentTexts()).toEqual([]);
    first.queue.dispose();
    second.queue.dispose();
  });

  it("sends an edit that was stored before tabs kept their own versions", async () => {
    await upsertPendingWrite(NOTE, "stored edit", BASE.revision, BASE.text);
    const tab = openTab();
    await tab.queue.hydrate(true);
    await settled();
    expect(remote.text).toBe("stored edit");
    expect(await unsentTexts()).toEqual([]);
    tab.queue.dispose();
  });
});

/** Opens the note in the app. */
async function openNote() {
  await writeCachedSession("owner@example.com");
  await writeCachedRoot(node("root-id", "Notes", "folder"));
  await writeCachedFolder("root-id", [node(NOTE, "a.md")]);
  await writeCachedFile(NOTE, BASE.text, BASE.revision);
  history.replaceState(null, "", "/?file=doc-1");
  server.use(
    http.get("/api/changes/start-token", () => HttpResponse.json({ startPageToken: "1" })),
    http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
    http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
    http.get("/api/folders/root-id/children", () =>
      HttpResponse.json({ nodes: [node(NOTE, "a.md")] }),
    ),
  );
  render(<App />);
  const editor = await enterEditor();
  // The first read of the server's copy is over, so it cannot bring in the other tab's edit.
  await settled();
  const view = await waitForNoteView(editor);
  expect(view.state.doc.toString()).toBe("base");
  return view;
}

/** Opens the note in the app, goes offline, and stores the edit "other tab" of another tab. */
async function openNoteWithOtherEdit() {
  const view = await openNote();
  changeConnection(false);
  const other = openTab();
  other.type("other tab");
  await settled();
  other.queue.dispose();
  return view;
}

const OTHER_TAB_NOTICE = "This note was also edited in another tab";

it("merges the edit of another tab into this one while offline, and sends the result", async () => {
  const view = await openNoteWithOtherEdit();
  act(() => view.dispatch({ changes: { from: 0, to: 4, insert: "this tab" } }));
  pressSave();

  expect(await screen.findByText(OTHER_TAB_NOTICE)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Compare & merge" }));
  fireEvent.click(await screen.findByRole("button", { name: "Save merged" }));
  await settled();

  expect(screen.queryByText(OTHER_TAB_NOTICE)).toBeNull();
  expect(await unsentTexts()).toEqual(["this tab"]);
  expect((await readCachedFile(NOTE))?.text).toBe("this tab");
  changeConnection(true);
  await vi.waitFor(() => expect(remote.text).toBe("this tab"));
  await settled();
  expect(await unsentTexts()).toEqual([]);
});

it("keeps the edit of another tab when a change is undone while that edit fails to upload", async () => {
  const view = await openNoteWithOtherEdit();
  let uploads = 0;
  server.use(
    http.put("/api/files/doc-1/content", () => {
      uploads += 1;
      return HttpResponse.json({ code: "upstream_error", message: "Down" }, { status: 503 });
    }),
  );
  changeConnection(true);
  await vi.waitFor(() => expect(uploads).toBeGreaterThan(0));
  await settled();
  expect(view.state.doc.toString()).toBe("base");
  act(() => view.dispatch({ changes: { from: 4, insert: "!" } }));
  act(() => view.dispatch({ changes: { from: 4, to: 5 } }));
  await settled();

  expect(await unsentTexts()).toEqual(["other tab"]);
  expect(await screen.findByText(OTHER_TAB_NOTICE)).toBeInTheDocument();
});

it.each([
  { button: "Reload the remote version", confirm: undefined },
  { button: "Compare & merge", confirm: "Save merged" },
])(
  "keeps the edit of another tab, and offers to merge it, after a conflict solved with $button",
  async ({ button, confirm }) => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const view = await openNoteWithOtherEdit();
    remote = { text: "server", revision: '"r9"' };
    changeConnection(true);
    const solve = await screen.findByRole("button", { name: button });
    expect(view.state.doc.toString()).toBe("base");
    fireEvent.click(solve);
    if (confirm !== undefined) {
      fireEvent.click(await screen.findByRole("button", { name: confirm }));
    }

    await settled();
    expect(await screen.findByText(OTHER_TAB_NOTICE)).toBeInTheDocument();
    expect(await unsentTexts()).toEqual(["other tab"]);
  },
);

/** Types in the open note and leaves the page before autosave: that stores the edit too. */
function typeAndLeave(view: Awaited<ReturnType<typeof openNote>>) {
  act(() => view.dispatch({ changes: { from: 4, insert: "!" } }));
  act(() => {
    window.dispatchEvent(new Event("pagehide"));
  });
}

it.each([
  { button: "Reload the remote version", confirm: undefined, sent: "server" },
  { button: "Compare & merge", confirm: "Save merged", sent: "base!" },
])(
  "leaves no edit behind after a conflict, met on leaving the page, is solved with $button",
  async ({ button, confirm, sent }) => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const view = await openNote();
    remote = { text: "server", revision: '"r9"' };
    typeAndLeave(view);
    fireEvent.click(await screen.findByRole("button", { name: button }));
    if (confirm !== undefined) {
      fireEvent.click(await screen.findByRole("button", { name: confirm }));
    }

    await vi.waitFor(async () => expect(await unsentTexts()).toEqual([]));
    await settled();
    expect(remote.text).toBe(sent);
    expect(await unsentTexts()).toEqual([]);
    expect(screen.queryByText(OTHER_TAB_NOTICE)).toBeNull();
    expect(screen.queryByRole("button", { name: button })).toBeNull();
  },
);

it("stores what was typed under an open conflict when the page is left", async () => {
  const view = await openNote();
  remote = { text: "server", revision: '"r9"' };
  typeAndLeave(view);
  await screen.findByRole("button", { name: "Reload the remote version" });
  typeAndLeave(view);
  await settled();
  expect(await unsentTexts()).toEqual(["base!!"]);
  expect(remote.text).toBe("server");
  expect(screen.getByRole("button", { name: "Reload the remote version" })).toBeInTheDocument();
});

it("leaves no edit behind when one stored on leaving the page is undone after its upload failed", async () => {
  const view = await openNote();
  let uploads = 0;
  server.use(
    http.put("/api/files/doc-1/content", () => {
      uploads += 1;
      return HttpResponse.json({ code: "upstream_error", message: "Down" }, { status: 503 });
    }),
  );
  typeAndLeave(view);
  await vi.waitFor(() => expect(uploads).toBeGreaterThan(0));
  await settled();
  act(() => view.dispatch({ changes: { from: 4, to: 5 } }));
  await settled();
  expect(await unsentTexts()).toEqual([]);
  expect(screen.queryByText(OTHER_TAB_NOTICE)).toBeNull();
});
