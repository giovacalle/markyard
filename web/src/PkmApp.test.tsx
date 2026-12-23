import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import { App } from "./App";
import { formatLocalDate, todayNoteName } from "./commandSearch";
import { writeCachedFile } from "./localCache";
import { resetSettings, updateSettings } from "./settings";
import { findNoteHeading, findNoteText, parseNote } from "./test-editor";
import { setViewPref } from "./viewPrefs";

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  server.resetHandlers();
  resetSettings();
  history.replaceState(null, "", "/");
});

afterAll(() => {
  server.close();
});

const MODIFIED = "2026-11-01T10:00:00.000Z";
const node = (id: string, name: string, kind: "markdown" | "folder" = "markdown") => ({
  id,
  name,
  kind,
  modifiedTime: MODIFIED,
});

const PLAN = "# Plan\n\n## Risks\n";
const ALPHA = "Intro\r\n- see [[plan|the plan]] here\r\n";

function serve(texts: Record<string, string>, withTemplates = false) {
  const puts: { id: string; body: string; ifMatch: string | null }[] = [];
  const created: { folderId: string; name: string; content?: string }[] = [];
  server.use(
    http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
    http.get("/api/changes/start-token", () => HttpResponse.json({ startPageToken: "t1" })),
    http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
    http.get("/api/folders/:id/children", ({ params }) =>
      HttpResponse.json({
        nodes:
          params.id === "root-id"
            ? [
                node("work-id", "Work", "folder"),
                ...(withTemplates ? [node("tpl-id", "templates", "folder")] : []),
                node("a-id", "alpha.md"),
              ]
            : params.id === "work-id"
              ? [node("doc-id", "plan.md")]
              : params.id === "tpl-id"
                ? [node("daily-id", "Daily.md")]
                : [],
      }),
    ),
    http.get(
      "/api/files/:id/content",
      ({ params }) =>
        new HttpResponse(texts[String(params.id)] ?? "", {
          status: 200,
          headers: {
            "Content-Type": "application/octet-stream",
            ETag: `"etag-${String(params.id)}"`,
          },
        }),
    ),
    http.put("/api/files/:id/content", async ({ params, request }) => {
      puts.push({
        id: String(params.id),
        body: await request.text(),
        ifMatch: request.headers.get("If-Match"),
      });
      return new HttpResponse(null, { status: 204, headers: { ETag: '"etag-next"' } });
    }),
    http.patch("/api/files/:id", async ({ params, request }) => {
      const body = (await request.json()) as { name: string };
      return HttpResponse.json(node(String(params.id), body.name));
    }),
    http.post("/api/folders/:id/files", async ({ params, request }) => {
      const body = (await request.json()) as { name: string; content: string };
      created.push({ folderId: String(params.id), name: body.name, content: body.content });
      return HttpResponse.json(node("new-id", body.name), {
        status: 201,
        headers: { ETag: '"etag-new"' },
      });
    }),
  );
  return { puts, created };
}

/** Expands `Work/` so the tree cache lists the open note and its folder. */
async function expandWork() {
  fireEvent.click(await screen.findByRole("treeitem", { name: /Work/ }));
  await screen.findByRole("treeitem", { name: /plan\.md/ });
}

describe("PKM in the app", () => {
  it("lists backlinks with their context line and opens the linking note", async () => {
    await writeCachedFile("a-id", ALPHA, '"etag-a-id"');
    setViewPref("infoDrawerOpen", true);
    history.replaceState(null, "", "/?file=doc-id");
    serve({ "doc-id": PLAN, "a-id": ALPHA });
    render(<App />);
    await expandWork();

    const section = await screen.findByRole("region", { name: "Backlinks" });
    const link = await within(section).findByRole("button", { name: /alpha/ });
    expect(link).toHaveTextContent("- see [[plan|the plan]] here");
    expect(within(section).getByText("Pin vault offline for full-vault backlinks.")).toBeVisible();
    fireEvent.click(link);
    await waitFor(() => expect(new URL(location.href).searchParams.get("file")).toBe("a-id"));
  });

  it("rewrites links to a renamed note and says how many notes changed", async () => {
    await writeCachedFile("a-id", ALPHA, '"etag-a-id"');
    history.replaceState(null, "", "/?file=doc-id");
    const { puts } = serve({ "doc-id": PLAN, "a-id": ALPHA });
    render(<App />);
    const preview = await screen.findByRole("region", { name: "Editor" });
    await expandWork();

    fireEvent.click(await within(preview).findByRole("button", { name: "plan.md" }));
    const input = within(preview).getByLabelText("File name");
    fireEvent.change(input, { target: { value: "roadmap" } });
    fireEvent.keyDown(input, { key: "Enter" });

    const notice = await screen.findByText("Updated links in 1 note");
    expect(notice.closest('[role="status"]')).not.toBeNull();
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({
      id: "a-id",
      body: "Intro\r\n- see [[roadmap|the plan]] here\r\n",
      ifMatch: '"etag-a-id"',
    });
  });

  it("says that links were left alone when they cannot hold the note's new name", async () => {
    await writeCachedFile("a-id", ALPHA, '"etag-a-id"');
    history.replaceState(null, "", "/?file=doc-id");
    const { puts } = serve({ "doc-id": PLAN, "a-id": ALPHA });
    render(<App />);
    const preview = await screen.findByRole("region", { name: "Editor" });
    await expandWork();

    fireEvent.click(await within(preview).findByRole("button", { name: "plan.md" }));
    const input = within(preview).getByLabelText("File name");
    fireEvent.change(input, { target: { value: "C# plan" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await screen.findByText(
      "[[Links]] cannot contain #, |, [ or ]: wikilinks in 1 note keep the old name",
    );
    expect(puts).toEqual([]);
  });

  it("creates an unresolved link's note in the open note's folder", async () => {
    history.replaceState(null, "", "/?file=doc-id");
    const { created } = serve({ "doc-id": "Next: [[Ideas]]" });
    render(<App />);
    const editor = await screen.findByRole("region", { name: "Editor" });
    await expandWork();
    const view = await findNoteText(editor, "[[Ideas]]");
    parseNote(view);
    fireEvent.click(await within(view.dom).findByRole("button", { name: "Ideas" }));
    await waitFor(() =>
      expect(created).toEqual([{ folderId: "work-id", name: "Ideas.md", content: "" }]),
    );
  });

  it("opens the Tasks dashboard from the sidebar", async () => {
    await writeCachedFile("a-id", "- [ ] call #home\n", '"etag-a-id"');
    serve({});
    render(<App />);
    await screen.findByRole("treeitem", { name: /alpha\.md/ });
    const panels = screen.getByRole("group", { name: "Workspace panels" });
    const tasksToggle = within(panels).getByRole("button", { name: "Tasks" });
    fireEvent.click(tasksToggle);
    const tasks = await screen.findByRole("region", { name: "Tasks" });
    expect(tasksToggle).toHaveAttribute("aria-pressed", "true");
    expect(await within(tasks).findByRole("checkbox", { name: "call #home" })).not.toBeChecked();

    fireEvent.click(tasksToggle);
    expect(tasksToggle).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("region", { name: "Tasks" })).toBeNull();
  });

  it("leaves a workspace panel for the note it names even when that note is already open", async () => {
    await writeCachedFile("a-id", "- [ ] call #home\n", '"etag-a-id"');
    history.replaceState(null, "", "/?file=a-id");
    serve({ "a-id": "- [ ] call #home\n" });
    render(<App />);
    await screen.findByRole("region", { name: "Editor" });
    fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
    const tasks = await screen.findByRole("region", { name: "Tasks" });
    const group = await within(tasks).findByRole("group", { name: "alpha" });
    fireEvent.click(within(group).getByRole("button", { name: /alpha/ }));
    expect(await screen.findByRole("region", { name: "Editor" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Tasks" })).toBeNull();
  });
});

describe("heading links", () => {
  it("moves the editor to the heading a [[#Heading]] link names", async () => {
    history.replaceState(null, "", "/?file=doc-id");
    serve({ "doc-id": "# Plan\n\nSee [[#Risks]]\n\n## Goals\n\n## Risks\n" });
    render(<App />);
    const editor = await screen.findByRole("region", { name: "Editor" });
    await expandWork();
    const view = await findNoteHeading(editor, "Risks");
    parseNote(view);
    fireEvent.click(await within(view.dom).findByRole("link", { name: "Risks" }));
    await waitFor(() =>
      expect(view.state.doc.lineAt(view.state.selection.main.head).text).toBe("## Risks"),
    );
  });
});

describe("Today's note", () => {
  it("starts from the vault's Templates/Daily.md, even when the folder was never expanded", async () => {
    const { created } = serve(
      { "daily-id": "# {{title}}\n\n- [ ] plan {{date}}{{cursor}}\n" },
      true,
    );
    render(<App />);
    await screen.findByRole("treeitem", { name: /alpha\.md/ });
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    const dialog = await screen.findByRole("dialog", { name: /command palette/i });
    fireEvent.click(await within(dialog).findByRole("option", { name: /Today's note/ }));

    const name = todayNoteName();
    const date = formatLocalDate();
    await waitFor(() =>
      expect(created).toEqual([
        {
          folderId: "root-id",
          name,
          content: `# ${name.replace(/\.md$/, "")}\n\n- [ ] plan ${date}\n`,
        },
      ]),
    );
  });

  it("uses Daily.md from a nested Templates folder and feeds '/' slash commands from it", async () => {
    updateSettings({
      templatesFolder: "Meta/Templates",
      dailyNotesFolder: "Journal/Daily",
      defaultMode: "edit",
    });
    const createdFolders: { parentId: string; name: string }[] = [];
    const createdFiles: { folderId: string; name: string; content: string }[] = [];
    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/changes/start-token", () => HttpResponse.json({ startPageToken: "t1" })),
      http.get("/api/attachments", () => HttpResponse.json({ attachments: [] })),
      http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
      http.get("/api/folders/:id/children", ({ params }) => {
        if (params.id === "root-id") {
          return HttpResponse.json({
            nodes: [node("meta-id", "Meta", "folder"), node("a-id", "alpha.md")],
          });
        }
        if (params.id === "meta-id") {
          return HttpResponse.json({
            nodes: [node("nested-tpl-id", "Templates", "folder")],
          });
        }
        if (params.id === "nested-tpl-id") {
          return HttpResponse.json({
            nodes: [node("daily-tpl-id", "Daily.md"), node("meet-tpl-id", "Standup.md")],
          });
        }
        return HttpResponse.json({ nodes: [] });
      }),
      http.get("/api/files/:id/content", ({ params }) => {
        const texts: Record<string, string> = {
          "a-id": "",
          "daily-tpl-id": "# {{title}} ({{folder}})\n\n{{cursor}}",
          "meet-tpl-id": "## Standup {{date}}\n- ",
        };
        return new HttpResponse(texts[String(params.id)] ?? "", {
          status: 200,
          headers: { ETag: `"etag-${String(params.id)}"` },
        });
      }),
      http.post("/api/folders/:id/folders", async ({ params, request }) => {
        const body = (await request.json()) as { name: string };
        createdFolders.push({ parentId: String(params.id), name: body.name });
        const id = body.name === "Journal" ? "journal-id" : "daily-dir-id";
        return HttpResponse.json(node(id, body.name, "folder"), { status: 201 });
      }),
      http.post("/api/folders/:id/files", async ({ params, request }) => {
        const body = (await request.json()) as { name: string; content: string };
        createdFiles.push({
          folderId: String(params.id),
          name: body.name,
          content: body.content,
        });
        return HttpResponse.json(node("today-note-id", body.name), {
          status: 201,
          headers: { ETag: '"etag-today"' },
        });
      }),
    );

    render(<App />);
    await screen.findByRole("treeitem", { name: /alpha\.md/ });

    // 1. Open Today's note -> creates Journal + Journal/Daily and uses Meta/Templates/Daily.md
    //    with {{folder}} equal to the daily folder's own name ("Daily").
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    const dialog = await screen.findByRole("dialog", { name: /command palette/i });
    fireEvent.click(await within(dialog).findByRole("option", { name: /Today's note/ }));

    const name = todayNoteName();
    const stem = name.replace(/\.md$/, "");
    await waitFor(() =>
      expect(createdFiles).toEqual([
        {
          folderId: "daily-dir-id",
          name,
          content: `# ${stem} (Daily)\n\n`,
        },
      ]),
    );
    expect(createdFolders).toEqual([
      { parentId: "root-id", name: "Journal" },
      { parentId: "journal-id", name: "Daily" },
    ]);

    // 2. Typing `/sta` in the editor lists Standup from Meta/Templates and inserts it.
    const editorHost = await screen.findByTestId("editor-host");
    const shadow = editorHost.shadowRoot;
    const textbox = shadow?.querySelector<HTMLElement>('[role="textbox"]');
    const view = textbox ? EditorView.findFromDOM(textbox) : null;
    if (!shadow || !view) {
      throw new Error("EditorView not found");
    }
    act(() => {
      const at = view.state.selection.main.head;
      view.dispatch({
        changes: { from: at, insert: "/sta" },
        selection: { anchor: at + 4 },
        userEvent: "input.type",
      });
    });
    await waitFor(() => {
      const listbox = shadow.querySelector<HTMLElement>('[role="listbox"]:not([hidden])');
      const labels = Array.from(listbox?.querySelectorAll('[role="option"]') ?? []).map(
        (o) => o.textContent,
      );
      expect(labels).toContain("/StandupTemplate");
    });
    act(() => {
      fireEvent.keyDown(view.contentDOM, { key: "Enter" });
    });
    expect(view.state.doc.toString()).toContain(`## Standup ${formatLocalDate()}\n- `);
  });
});
