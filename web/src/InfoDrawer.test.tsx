import { EditorView } from "@codemirror/view";
import { onlineManager } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { App } from "./App";
import { isNoteLocked, LOCKED_NOTES_STORAGE_KEY, setNoteLocked } from "./lockedNotes";
import { resetSettings, updateSettings } from "./settings";
import { getViewPrefs } from "./viewPrefs";
import { findNoteHeading, parseNote } from "./test-editor";

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  server.resetHandlers();
  resetSettings();
  history.replaceState(null, "", "/");
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, "matchMedia");
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

afterAll(() => {
  server.close();
});

const MODIFIED = "2026-11-01T10:00:00.000Z";

const NOTE = [
  "---",
  "title: Launch plan",
  "tags: [work, q4]",
  "---",
  "# Goals",
  "",
  "Ship the first public release this quarter.",
  "",
  "## Tasks",
  "",
  "- [x] write spec",
  "- [ ] build it",
  "",
  "### Risks",
  "",
].join("\n");

function openNote(text = NOTE, sessionOverride: Record<string, unknown> = {}) {
  history.replaceState(null, "", "/?file=doc-id");
  server.use(
    http.get("/api/session", () =>
      HttpResponse.json({ email: "owner@example.com", ...sessionOverride }),
    ),
    http.get("/api/root", () =>
      HttpResponse.json({ id: "root-id", name: "Notes", kind: "folder", modifiedTime: MODIFIED }),
    ),
    http.get("/api/folders/:id/children", () =>
      HttpResponse.json({
        nodes: [{ id: "doc-id", name: "plan.md", kind: "markdown", modifiedTime: MODIFIED }],
      }),
    ),
    http.get(
      "/api/files/:id/content",
      () =>
        new HttpResponse(text, {
          status: 200,
          headers: { "Content-Type": "application/octet-stream", ETag: '"etag-1"' },
        }),
    ),
  );
  render(<App />);
  return screen.findByRole("region", { name: "Editor" });
}

function mockNarrowViewport(narrow: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: narrow && query === "(max-width: 47.99rem)",
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
  });
}

function mockScrollIntoView() {
  const scrolled: Element[] = [];
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    writable: true,
    value: function (this: Element) {
      scrolled.push(this);
    },
  });
  return scrolled;
}

function pressShortcut(key: string, modifiers: KeyboardEventInit = {}) {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        metaKey: true,
        bubbles: true,
        cancelable: true,
        ...modifiers,
      }),
    );
  });
}

async function runPaletteCommand(name: RegExp, query = ">toggle") {
  pressShortcut("k");
  const dialog = await screen.findByRole("dialog", { name: /command palette/i });
  fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: query } });
  fireEvent.click(within(dialog).getByRole("option", { name }));
}

describe("Info Drawer", () => {
  it("opens from the header and shows the outline, stats and frontmatter properties", async () => {
    mockScrollIntoView();
    const preview = await openNote();
    const toggle = await within(preview).findByRole("button", { name: "Document info" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("complementary", { name: "Document info" })).toBeNull();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const drawer = screen.getByRole("complementary", { name: "Document info" });

    const outline = within(drawer).getByRole("navigation", { name: "Outline" });
    const items = within(outline).getAllByRole("button");
    expect(items.map((item) => item.textContent)).toEqual(["Goals", "Tasks", "Risks"]);
    expect(items.map((item) => item.dataset.level)).toEqual(["1", "2", "3"]);

    const stat = (label: string) =>
      within(drawer).getByText(label, { selector: "dt" }).nextElementSibling?.textContent;
    expect(stat("Words")).toBe("14");
    expect(stat("Lines")).toBe("15");
    expect(stat("Tasks")).toBe("1 / 2");
    expect(stat("Reading time")).toBe("1 min");
    expect(stat("Characters")).not.toBe("");

    const properties = within(drawer).getByRole("group", { name: "Properties" });
    expect(within(properties).getByText("title").nextElementSibling).toHaveTextContent(
      "Launch plan",
    );
    expect(within(properties).getByText("tags").nextElementSibling).toHaveTextContent("work, q4");

    // The jump moves the editor cursor to the heading's line (frontmatter lines excluded).
    const view = await findNoteHeading(preview, "Tasks");
    fireEvent.click(within(outline).getByRole("button", { name: "Tasks" }));
    expect(view.state.doc.lineAt(view.state.selection.main.head).text).toBe("## Tasks");
    expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(5);
    // Docked on desktop: the drawer stays open after a jump.
    expect(screen.getByRole("complementary", { name: "Document info" })).toBeInTheDocument();
  });

  it("toggles with Cmd+Shift+I and the command palette, and closes after a jump on mobile", async () => {
    mockScrollIntoView();
    mockNarrowViewport(true);
    await openNote();

    await screen.findByRole("button", { name: "Document info" });
    pressShortcut("I", { shiftKey: true });
    const drawer = screen.getByRole("complementary", { name: "Document info" });
    pressShortcut("i", { shiftKey: true });
    expect(drawer).not.toBeInTheDocument();

    await runPaletteCommand(/Toggle Info Drawer/);
    const reopened = await screen.findByRole("complementary", { name: "Document info" });
    fireEvent.click(within(reopened).getByRole("button", { name: "Goals" }));
    expect(screen.queryByRole("complementary", { name: "Document info" })).toBeNull();
  });

  it("hides stats it cannot compute and says when there is no outline", async () => {
    await openNote("just words\n");
    fireEvent.click(await screen.findByRole("button", { name: "Document info" }));
    const drawer = screen.getByRole("complementary", { name: "Document info" });
    expect(within(drawer).getByText("No headings yet.")).toBeInTheDocument();
    expect(within(drawer).queryByText("Tasks", { selector: "dt" })).toBeNull();
    expect(within(drawer).queryByRole("group", { name: "Properties" })).toBeNull();
  });

  it("renders as a full-height mirror right sidebar while keeping the toggle in the header", async () => {
    const preview = await openNote();
    const toggle = await within(preview).findByRole("button", { name: "Document info" });
    expect(toggle.className).not.toContain("md:hidden");

    fireEvent.click(toggle);
    const drawer = screen.getByRole("complementary", { name: "Document info" });
    const header = within(preview).getByRole("banner");

    // Sits as a sibling column beside the column holding the document header + canvas.
    expect(drawer.parentElement).toBe(header.parentElement?.parentElement);
    expect(drawer.className).toContain("bg-neutral-50");
    expect(drawer.className).toContain("border-l");
    expect(drawer.className).toContain("md:w-72");
    // The header toggle stays visible on desktop rather than moving inside the sidebar.
    expect(toggle.className).not.toContain("md:hidden");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(within(drawer).getByRole("button", { name: "Close document info" }).className).toContain(
      "md:hidden",
    );

    fireEvent.click(toggle);
    expect(screen.queryByRole("complementary", { name: "Document info" })).toBeNull();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });
});

describe("Version history entry", () => {
  function setOnline(value: boolean) {
    Object.defineProperty(navigator, "onLine", { configurable: true, value });
    act(() => {
      onlineManager.setOnline(value);
      window.dispatchEvent(new Event(value ? "online" : "offline"));
    });
  }

  afterEach(() => {
    setOnline(true);
  });

  function revisionHandlers() {
    server.use(
      http.get("/api/files/:id/revisions", () =>
        HttpResponse.json({
          revisions: [
            { id: "r1", modifiedTime: "2026-11-17T09:00:00.000Z", size: 1_024, keepForever: false },
          ],
        }),
      ),
    );
  }

  async function openDrawer(sessionOverride: Record<string, unknown> = {}) {
    const preview = await openNote(NOTE, sessionOverride);
    fireEvent.click(await within(preview).findByRole("button", { name: "Document info" }));
    return { preview, drawer: screen.getByRole("complementary", { name: "Document info" }) };
  }

  it("shows a mobile-only entry in the drawer while the header button hides below md", async () => {
    const { preview, drawer } = await openDrawer();
    const entry = within(drawer).getByRole("button", { name: "Open version history" });
    expect(entry).toHaveTextContent("Version history");
    expect(entry.closest(".md\\:hidden")).not.toBeNull();

    const header = within(preview).getByRole("banner");
    const headerButton = within(header).getByRole("button", { name: "Version history" });
    expect(headerButton).toHaveClass("hidden", "md:inline-flex");
    expect(headerButton).not.toHaveClass("inline-flex");
    // The entry's distinct name keeps the header button the only "Version history" match.
    expect(screen.getAllByRole("button", { name: "Version history" })).toEqual([headerButton]);
  });

  it("closes the drawer and opens the single Version history dialog", async () => {
    revisionHandlers();
    const { drawer } = await openDrawer();
    fireEvent.click(within(drawer).getByRole("button", { name: "Open version history" }));

    expect(await screen.findByRole("dialog", { name: "Version history" })).toBeInTheDocument();
    expect(screen.getAllByRole("dialog", { name: "Version history" })).toHaveLength(1);
    expect(screen.queryByRole("complementary", { name: "Document info" })).toBeNull();
    expect(getViewPrefs().infoDrawerOpen).toBe(false);
  });

  it("is absent without the revisions capability", async () => {
    const { drawer } = await openDrawer({
      backend: "drive",
      capabilities: {
        revisions: false,
        thumbnails: true,
        fullTextSearch: true,
        tags: true,
        trash: true,
        changes: "delta",
      },
    });
    expect(within(drawer).getByRole("navigation", { name: "Outline" })).toBeInTheDocument();
    expect(within(drawer).queryByRole("button", { name: "Open version history" })).toBeNull();
  });

  it("is aria-disabled offline and does nothing when activated", async () => {
    const { drawer } = await openDrawer();
    setOnline(false);
    const entry = within(drawer).getByRole("button", { name: "Open version history" });
    await waitFor(() => expect(entry).toHaveAttribute("aria-disabled", "true"));

    fireEvent.click(entry);
    expect(screen.getByRole("complementary", { name: "Document info" })).toBe(drawer);
    expect(screen.queryByRole("dialog", { name: "Version history" })).toBeNull();
  });
});

function editorViewIn(region: HTMLElement): EditorView {
  const textbox = region
    .querySelector('[data-testid="editor-host"]')
    ?.shadowRoot?.querySelector<HTMLElement>('[role="textbox"][aria-label="Note text"]');
  const view = textbox ? EditorView.findFromDOM(textbox) : null;
  if (!view) throw new Error("editor not mounted");
  return view;
}

describe("Read-only lock", () => {
  it("has no header lock button, locks via palette, blocks task toggles, and unlocks via the pill", async () => {
    const puts: string[] = [];
    const editor = await openNote();
    server.use(
      http.put("/api/files/:id/content", async ({ request }) => {
        puts.push(await request.text());
        return new HttpResponse(null, { status: 204, headers: { ETag: '"etag-2"' } });
      }),
    );
    const view = await vi.waitFor(() => editorViewIn(editor));
    parseNote(view);
    expect(within(editor).queryByRole("button", { name: "Read-only mode" })).toBeNull();
    expect(within(editor).queryByRole("button", { name: "Read-only: Unlock note" })).toBeNull();
    const tasks = () => view.contentDOM.querySelectorAll<HTMLInputElement>("input.cm-md-task");
    await vi.waitFor(() => expect(tasks()).toHaveLength(2));
    expect(tasks()[1].disabled).toBe(false);

    await runPaletteCommand(/^Lock note$/, ">lock");
    const pill = within(editor).getByRole("button", { name: "Read-only: Unlock note" });
    expect(pill).toHaveTextContent("Read-only");
    expect(JSON.parse(localStorage.getItem(LOCKED_NOTES_STORAGE_KEY) ?? "[]")).toEqual(["doc-id"]);
    expect(screen.getByRole("region", { name: "Editor" })).toBe(editor);
    expect(editorViewIn(editor)).toBe(view);
    expect(view.state.readOnly).toBe(true);
    expect(tasks()[1].disabled).toBe(true);
    fireEvent.click(tasks()[1]);
    expect(view.state.doc.toString()).toContain("- [ ] build it");

    // Pointer click on the pill unlocks without moving focus into the editor.
    fireEvent.click(pill, { detail: 1 });
    expect(within(editor).queryByRole("button", { name: "Read-only: Unlock note" })).toBeNull();
    expect(view.state.readOnly).toBe(false);
    expect(view.hasFocus).toBe(false);

    // Re-lock and unlock via keyboard activation: moves focus into the editor.
    await runPaletteCommand(/^Lock note$/, ">lock");
    const lockedPill = within(editor).getByRole("button", { name: "Read-only: Unlock note" });
    lockedPill.focus();
    expect(document.activeElement).toBe(lockedPill);
    fireEvent.click(lockedPill, { detail: 0 });
    expect(within(editor).queryByRole("button", { name: "Read-only: Unlock note" })).toBeNull();
    expect(view.state.readOnly).toBe(false);
    expect(view.hasFocus).toBe(true);
    expect(view.contentDOM.querySelector<HTMLInputElement>("input.cm-md-task")?.disabled).toBe(
      false,
    );
    expect(puts).toEqual([]);
  });

  it("switches the palette command label between Lock note and Unlock note", async () => {
    const editor = await openNote();
    const view = await vi.waitFor(() => editorViewIn(editor));

    await runPaletteCommand(/^Lock note$/, ">lock");
    expect(isNoteLocked("doc-id")).toBe(true);
    expect(screen.getByRole("region", { name: "Editor" })).toBe(editor);
    expect(editorViewIn(editor)).toBe(view);
    expect(view.state.readOnly).toBe(true);

    await runPaletteCommand(/^Unlock note$/, ">unlock");
    expect(isNoteLocked("doc-id")).toBe(false);
    expect(view.state.readOnly).toBe(false);
  });

  it("hides Lock note and Unlock note in the command palette when no note is open", async () => {
    history.replaceState(null, "", "/");
    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/root", () =>
        HttpResponse.json({ id: "root-id", name: "Notes", kind: "folder", modifiedTime: MODIFIED }),
      ),
      http.get("/api/folders/:id/children", () =>
        HttpResponse.json({
          nodes: [{ id: "doc-id", name: "plan.md", kind: "markdown", modifiedTime: MODIFIED }],
        }),
      ),
    );
    render(<App />);
    await screen.findByRole("treeitem", { name: /plan\.md/ });

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const palette = await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.change(within(palette).getByRole("combobox"), { target: { value: ">Lock" } });
    expect(within(palette).queryByRole("option", { name: /Lock note/i })).toBeNull();
    expect(within(palette).queryByRole("option", { name: /Unlock note/i })).toBeNull();
  });

  it("opens notes in a read-only editor when the note was left locked", async () => {
    setNoteLocked("doc-id", true);
    const editor = await openNote();
    expect(
      await within(editor).findByRole("button", { name: "Read-only: Unlock note" }),
    ).toBeInTheDocument();
    expect((await vi.waitFor(() => editorViewIn(editor))).state.readOnly).toBe(true);
  });
});

describe("writing mode commands", () => {
  it("toggles Focus and Typewriter modes from the command palette", async () => {
    await openNote();
    await runPaletteCommand(/Toggle Focus Mode/);
    expect(getViewPrefs().focusMode).toBe(true);
    await runPaletteCommand(/Toggle Typewriter Mode/);
    expect(getViewPrefs().typewriterMode).toBe(true);
  });
});

describe("Info Drawer attachments", () => {
  const IMAGE_NOTE = [
    "# Trip",
    "",
    "![Beach](/api/files/img-1/blob)",
    "",
    "Text ![Beach](/api/files/img-1/blob) again.",
    "",
    "![](/api/files/img-2/blob)",
    "",
  ].join("\n");

  function trackWrites() {
    const puts: string[] = [];
    const deletes: string[] = [];
    server.use(
      http.put("/api/files/:id/content", async ({ request }) => {
        puts.push(await request.text());
        return new HttpResponse(null, { status: 204, headers: { ETag: '"etag-2"' } });
      }),
      http.delete("/api/files/:id", ({ params }) => {
        deletes.push(String(params.id));
        return new HttpResponse(null, { status: 204 });
      }),
    );
    return { puts, deletes };
  }

  async function openAttachments() {
    const preview = await openNote(IMAGE_NOTE);
    const writes = trackWrites();
    fireEvent.click(await within(preview).findByRole("button", { name: "Document info" }));
    const drawer = screen.getByRole("complementary", { name: "Document info" });
    return {
      drawer,
      section: within(drawer).getByRole("region", { name: "Attachments" }),
      ...writes,
    };
  }

  it("lists the note's images and removes one from the note and Drive", async () => {
    const { section, puts, deletes } = await openAttachments();
    const rows = within(section).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual(["Beach×2", "img-2"]);
    expect(within(rows[0]).getByRole("img", { name: "Beach" })).toHaveAttribute(
      "src",
      "/api/files/img-1/thumb?size=96",
    );

    fireEvent.click(within(section).getByRole("button", { name: "Remove Beach" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove image" });
    expect(dialog).toHaveTextContent("(2 places)");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Remove from note & delete from Drive" }),
    );
    await waitFor(() => expect(deletes).toEqual(["img-1"]));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).not.toContain("img-1");
    expect(puts[0]).toContain("![](/api/files/img-2/blob)");
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() =>
      expect(
        within(section)
          .getAllByRole("listitem")
          .map((row) => row.textContent),
      ).toEqual(["img-2"]),
    );
  });

  it("removes an image from the note only, without touching Drive", async () => {
    const { section, puts, deletes } = await openAttachments();
    fireEvent.click(within(section).getByRole("button", { name: "Remove img-2" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove image" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from note only" }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).not.toContain("img-2");
    expect(puts[0]).toContain("![Beach](/api/files/img-1/blob)");
    expect(deletes).toEqual([]);
  });

  it("lists and removes images the note references by relative path or embed", async () => {
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root-id",
          folders: [
            { id: "f-att", name: "_attachments", parentId: "root-id", modifiedTime: MODIFIED },
          ],
          files: [{ id: "doc-id", name: "plan.md", parentId: "root-id", modifiedTime: MODIFIED }],
          images: [
            { id: "img-1", name: "beach.png", parentId: "f-att", modifiedTime: MODIFIED },
            { id: "img-2", name: "dune.png", parentId: "f-att", modifiedTime: MODIFIED },
          ],
          truncated: false,
        }),
      ),
    );
    const preview = await openNote(
      [
        "# Trip",
        "",
        "![Beach](_attachments/beach.png)",
        "",
        "Text ![[beach.png]] again.",
        "",
        "![[dune.png]]",
        "",
      ].join("\n"),
    );
    const { puts } = trackWrites();
    fireEvent.click(await within(preview).findByRole("button", { name: "Document info" }));
    const drawer = screen.getByRole("complementary", { name: "Document info" });
    const section = await within(drawer).findByRole("region", { name: "Attachments" });
    expect(
      within(section)
        .getAllByRole("listitem")
        .map((row) => row.textContent),
    ).toEqual(["Beach×2", "dune.png"]);

    fireEvent.click(within(section).getByRole("button", { name: "Remove Beach" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove image" });
    expect(dialog).toHaveTextContent("(2 places)");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from note only" }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).not.toContain("beach.png");
    expect(puts[0]).toContain("Text again.");
    expect(puts[0]).toContain("![[dune.png]]");
  });

  it("disables removal in read-only mode", async () => {
    setNoteLocked("doc-id", true);
    const { section } = await openAttachments();
    const remove = within(section).getByRole("button", { name: "Remove Beach" });
    expect(remove).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(remove);
    expect(screen.queryByRole("dialog", { name: "Remove image" })).not.toBeInTheDocument();
  });

  it("opens an attachment modal on click and lets the user edit tags with note suggestions", async () => {
    const TAGGED_NOTE = [
      "---",
      "tags: [Summer, Travel]",
      "---",
      "",
      "# Trip",
      "",
      "![Beach](/api/files/img-1/blob)",
      "",
    ].join("\n");
    const patched: { id: string; tags: string[] }[] = [];
    let currentTags = ["Coastal"];
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root-id",
          folders: [
            { id: "att-folder", name: "_attachments", parentId: "root-id", modifiedTime: MODIFIED },
          ],
          files: [],
          images: [
            { id: "img-1", name: "beach.png", parentId: "att-folder", modifiedTime: MODIFIED },
          ],
          truncated: false,
        }),
      ),
      http.get("/api/attachments/img-1", () =>
        HttpResponse.json({
          id: "img-1",
          name: "beach.png",
          mimeType: "image/png",
          size: 2048,
          modifiedTime: "2026-11-20T10:00:00.000Z",
          createdTime: "2026-11-19T10:00:00.000Z",
          url: "/api/files/img-1/blob",
          tags: currentTags,
        }),
      ),
      http.patch("/api/attachments/img-1/tags", async ({ request }) => {
        const body = (await request.json()) as { tags: string[] };
        currentTags = body.tags;
        patched.push({ id: "img-1", tags: body.tags });
        return HttpResponse.json({
          id: "img-1",
          name: "beach.png",
          mimeType: "image/png",
          size: 2048,
          modifiedTime: "2026-11-20T10:00:00.000Z",
          createdTime: "2026-11-19T10:00:00.000Z",
          url: "/api/files/img-1/blob",
          tags: currentTags,
        });
      }),
    );

    const preview = await openNote(TAGGED_NOTE);
    fireEvent.click(await within(preview).findByRole("button", { name: "Document info" }));
    const drawer = screen.getByRole("complementary", { name: "Document info" });
    const section = within(drawer).getByRole("region", { name: "Attachments" });

    fireEvent.click(within(section).getByRole("button", { name: "Details for Beach" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("#Coastal")).toBeInTheDocument();
    expect(within(dialog).getByText("From this note")).toBeInTheDocument();

    // One-click assign a tag from the current note's frontmatter.
    fireEvent.click(within(dialog).getByRole("button", { name: "+ #Summer" }));
    await waitFor(() => expect(patched).toEqual([{ id: "img-1", tags: ["Coastal", "Summer"] }]));
    expect(within(dialog).getByText("#Summer")).toBeInTheDocument();

    // Add another tag directly via the inline input.
    const input = within(dialog).getByRole("textbox", { name: "Add image tag" });
    fireEvent.change(input, { target: { value: "Sunset" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(patched.at(-1)).toEqual({
        id: "img-1",
        tags: ["Coastal", "Summer", "Sunset"],
      }),
    );

    fireEvent.click(within(dialog).getByRole("button", { name: "Copy Markdown" }));
    expect(await within(dialog).findByText("Copied Markdown.")).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith("![beach.png](/_attachments/beach.png)");
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("shows attachment filenames from a configured nested Attachments folder path", async () => {
    updateSettings({ attachmentsFolder: "Assets/Images" });
    const requestedFolders: (string | null)[] = [];
    server.use(
      http.get("/api/attachments", ({ request }) => {
        requestedFolders.push(new URL(request.url).searchParams.get("folder"));
        return HttpResponse.json({
          folderId: "images-id",
          attachments: [
            {
              id: "img-2",
              name: "nested-shot.png",
              mimeType: "image/png",
              size: 1024,
              modifiedTime: MODIFIED,
              url: "/api/files/img-2/blob",
            },
          ],
        });
      }),
    );

    await openNote(IMAGE_NOTE);
    // Load the Attachments panel once so the shared nested-folder attachments query is cached.
    fireEvent.click(screen.getByRole("button", { name: "Attachments" }));
    const list = await screen.findByRole("list", { name: "Attachment list" });
    expect(within(list).getByRole("listitem", { name: "nested-shot.png" })).toBeInTheDocument();
    expect(requestedFolders).toEqual(["Assets/Images"]);

    // Return to the note and open the Document info sidebar.
    fireEvent.click(screen.getByRole("treeitem", { name: /plan\.md/ }));
    const preview = await screen.findByRole("region", { name: "Editor" });
    fireEvent.click(await within(preview).findByRole("button", { name: "Document info" }));
    const drawer = screen.getByRole("complementary", { name: "Document info" });
    const section = within(drawer).getByRole("region", { name: "Attachments" });
    expect(
      within(section)
        .getAllByRole("listitem")
        .map((row) => row.textContent),
    ).toEqual(["Beach×2", "nested-shot.png"]);
  });

  it("hides attachment tags and uses full blob thumbs in InfoDrawer and AttachmentInfoDialog when tags and thumbnails are false", async () => {
    server.use(
      http.get("/api/attachments", () =>
        HttpResponse.json({
          folderId: "att-folder",
          attachments: [
            {
              id: "img-1",
              name: "beach.png",
              mimeType: "image/png",
              size: 1024,
              modifiedTime: MODIFIED,
              createdTime: MODIFIED,
              url: "/api/files/img-1/blob",
              tags: ["Coastal"],
            },
          ],
        }),
      ),
      http.get("/api/attachments/img-1", () =>
        HttpResponse.json({
          id: "img-1",
          name: "beach.png",
          mimeType: "image/png",
          size: 1024,
          modifiedTime: MODIFIED,
          createdTime: MODIFIED,
          url: "/api/files/img-1/blob",
          tags: ["Coastal"],
        }),
      ),
    );

    await openNote("---\ntags: [Summer]\n---\n\n![Beach](/api/files/img-1/blob)\n", {
      backend: "drive",
      capabilities: {
        revisions: true,
        thumbnails: false,
        fullTextSearch: true,
        tags: false,
        trash: true,
        changes: "delta",
      },
    });
    // Populate cached attachments list so InfoDrawer has cached tags available.
    fireEvent.click(screen.getByRole("button", { name: "Attachments" }));
    await screen.findByRole("list", { name: "Attachment list" });

    fireEvent.click(screen.getByRole("treeitem", { name: /plan\.md/ }));
    const preview = await screen.findByRole("region", { name: "Editor" });
    fireEvent.click(await within(preview).findByRole("button", { name: "Document info" }));
    const drawer = screen.getByRole("complementary", { name: "Document info" });
    const section = within(drawer).getByRole("region", { name: "Attachments" });

    expect(within(section).queryByText("#Coastal")).toBeNull();
    const drawerImg = section.querySelector<HTMLImageElement>("img")!;
    expect(drawerImg.getAttribute("src")).toBe("/api/files/img-1/blob");

    fireEvent.click(within(section).getByRole("button", { name: "Details for Beach" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("region", { name: "Tags" })).toBeNull();
    expect(within(dialog).queryByRole("textbox", { name: "Add image tag" })).toBeNull();
    const modalImg = dialog.querySelector<HTMLImageElement>("img")!;
    expect(modalImg.getAttribute("src")).toBe("/api/files/img-1/blob");
  });
});
