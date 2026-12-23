import type { EditorView } from "@codemirror/view";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { DriveNode } from "./api";
import { readPendingWrite } from "./localCache";
import { type PkmApi, PkmContext } from "./pkm";
import { SyncQueue, SyncQueueContext } from "./syncQueue";
import { QueryBlock } from "./components/QueryBlock";
import { renderNote } from "./test-note";
import { childrenKey } from "./treeCache";

const buildVaultDocumentsSpy = vi.hoisted(() => vi.fn());
vi.mock("./vaultDocuments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./vaultDocuments")>();
  return {
    ...actual,
    buildVaultDocuments: (...args: Parameters<typeof actual.buildVaultDocuments>) => {
      buildVaultDocumentsSpy();
      return actual.buildVaultDocuments(...args);
    },
  };
});

afterEach(() => {
  vi.useRealTimers();
});

interface FixtureNote {
  id: string;
  name: string;
  folderId: string;
  path: string[];
  modifiedTime: string;
  text?: string;
}

function setupVault(
  notes: FixtureNote[],
  folders: { id: string; name: string; parentId: string }[] = [],
) {
  const queryClient = new QueryClient();
  const root: DriveNode = {
    id: "root",
    name: "Vault",
    kind: "folder",
    modifiedTime: "2026-11-27T00:00:00Z",
  };
  queryClient.setQueryData(["root"], root);

  const byParent = new Map<string, DriveNode[]>();
  const addChild = (parentId: string, node: DriveNode) => {
    const list = byParent.get(parentId) ?? [];
    list.push(node);
    byParent.set(parentId, list);
  };

  for (const folder of folders) {
    addChild(folder.parentId, {
      id: folder.id,
      name: folder.name,
      kind: "folder",
      modifiedTime: "2026-11-27T00:00:00Z",
    });
  }

  for (const note of notes) {
    addChild(note.folderId, {
      id: note.id,
      name: note.name,
      kind: "markdown",
      modifiedTime: note.modifiedTime,
    });
    if (note.text !== undefined) {
      queryClient.setQueryData(["files", note.id, "content"], {
        text: note.text,
        revision: `rev-${note.id}`,
      });
    }
  }

  for (const [parentId, children] of byParent) {
    queryClient.setQueryData(childrenKey(parentId), children);
  }

  const openNote = vi.fn();
  const pkm: PkmApi = {
    notes: notes.map((n) => ({
      id: n.id,
      name: n.name,
      path: n.path,
      folderId: n.folderId,
      modifiedTime: n.modifiedTime,
    })),
    currentFileId: null,
    vaultPinned: false,
    openNote,
    createNote: vi.fn(),
    loadTemplates: vi.fn(async () => []),
  };

  const syncQueue = new SyncQueue(queryClient);
  const enqueueSave = vi.spyOn(syncQueue, "enqueueSave").mockImplementation(() => {});

  return { queryClient, pkm, openNote, syncQueue, enqueueSave };
}

const FIXTURE_FOLDERS = [{ id: "f-proj", name: "Projects", parentId: "root" }];

const FIXTURE_NOTES: FixtureNote[] = [
  {
    id: "n-alpha",
    name: "Alpha.md",
    folderId: "f-proj",
    path: ["Projects"],
    modifiedTime: "2026-11-27T10:00:00Z",
    text: [
      "---",
      "status: active",
      "priority: 1",
      "tags: [work, q4]",
      "---",
      "",
      "# Alpha",
      "- [ ] Ship release @2026-12-01",
      "- [x] Draft spec",
    ].join("\n"),
  },
  {
    id: "n-beta",
    name: "Beta.md",
    folderId: "f-proj",
    path: ["Projects"],
    modifiedTime: "2026-11-26T10:00:00Z",
    text: ["---", "status: active", "priority: 2", "---", "", "# Beta", "- [ ] Review PR"].join(
      "\n",
    ),
  },
  {
    id: "n-uncached",
    name: "RemoteOnly.md",
    folderId: "root",
    path: [],
    modifiedTime: "2026-11-20T10:00:00Z",
    // Intentionally not cached locally
  },
];

function renderWithVault(
  markdown: string,
  options?: {
    onRewriteNote?: (nextText: string) => void;
    currentFileId?: string | null;
  },
) {
  const ctx = setupVault(FIXTURE_NOTES, FIXTURE_FOLDERS);
  if (options?.currentFileId !== undefined) {
    ctx.pkm.currentFileId = options.currentFileId;
  }
  return mountNote(ctx, markdown, options?.onRewriteNote);
}

/** Mounts the note editor on `markdown` inside the vault's providers. */
async function mountNote(
  ctx: ReturnType<typeof setupVault>,
  markdown: string,
  onRewriteNote?: (nextText: string) => void,
  syncQueue: SyncQueue | null = ctx.syncQueue,
) {
  const rendered = await renderNote(markdown, {
    onRewriteNote,
    wrapper: ({ children }) => (
      <QueryClientProvider client={ctx.queryClient}>
        <SyncQueueContext.Provider value={syncQueue}>
          <PkmContext.Provider value={ctx.pkm}>{children}</PkmContext.Provider>
        </SyncQueueContext.Provider>
      </QueryClientProvider>
    ),
  });
  outsideFences(rendered.view);
  return { ...ctx, ...rendered };
}

/** Moves the cursor to the note's end, so no fence shows as source or as a live preview. */
function outsideFences(view: EditorView) {
  act(() => view.dispatch({ selection: { anchor: view.state.doc.length } }));
}

/**
 * Elements matching `selector` inside the note's query blocks. CodeMirror styles its own DOM
 * inline, so "no inline styles" is checked on the blocks.
 */
function inBlocks(shadow: ShadowRoot, selector = "[style]"): Element[] {
  return [...shadow.querySelectorAll(".query-block, .query-block-error")].flatMap((block) => [
    ...(block.matches(selector) ? [block] : []),
    ...block.querySelectorAll(selector),
  ]);
}

describe("QueryBlock in the note", () => {
  it("renders list view with clickable note links, folder subtitles, quiet cache footer, and zero inline styles", async () => {
    const md = "```query\nfrom: Projects\nwhere: status = active\nsort: priority asc\n```\n";
    const { openNote, shadow, note } = await renderWithVault(md);

    const alphaLink = await note.findByRole("link", { name: "Alpha" });
    expect(note.getByRole("link", { name: "Beta" })).toBeInTheDocument();
    expect(note.getAllByText("Projects")).toHaveLength(2);
    expect(note.getByText("2 results · 2 of 3 notes cached")).toBeInTheDocument();
    expect(note.queryByText(/pin vault offline/i)).toBeNull();
    expect(inBlocks(shadow)).toEqual([]);

    fireEvent.click(alphaLink);
    expect(openNote).toHaveBeenCalledWith("n-alpha");
  });

  it("resolves the query fence language case-insensitively", async () => {
    const { note } = await renderWithVault(
      "```Query\nfrom: Projects\nwhere: status = active\n```\n",
    );
    expect(await note.findByRole("link", { name: "Alpha" })).toBeInTheDocument();
  });

  it("renders table view with clickable title column, tags, formatted modified date, and em-dash for missing values", async () => {
    const md =
      "```query\nfrom: Projects\nsort: priority asc\nview: table(title, status, tags, modified, owner)\n```\n";
    const { openNote, shadow, note } = await renderWithVault(md);

    const table = await note.findByRole("table");
    const rows = within(table).getAllByRole("row");
    expect(rows).toHaveLength(3); // header + 2 rows

    const firstRow = rows[1];
    expect(within(firstRow).getByRole("link", { name: "Alpha" })).toBeInTheDocument();
    expect(within(firstRow).getByText("active")).toBeInTheDocument();
    expect(within(firstRow).getByText("#work")).toBeInTheDocument();
    expect(within(firstRow).getByText("#q4")).toBeInTheDocument();
    expect(within(firstRow).getByText("2026-11-27")).toBeInTheDocument();
    expect(within(firstRow).getByText("—")).toBeInTheDocument();

    fireEvent.click(within(firstRow).getByRole("link", { name: "Alpha" }));
    expect(openNote).toHaveBeenCalledWith("n-alpha");
    expect(inBlocks(shadow)).toEqual([]);
  });

  it("renders aliased table column headers while preserving title links, tag pills, and formatted dates", async () => {
    const md =
      '```query\nfrom: Projects\nsort: priority asc\nview: table(title as "Project", status as Status, tags as \'Labels\', modified as "Updated", owner as "Owner, Lead")\n```\n';
    const { openNote, shadow, note } = await renderWithVault(md);

    const table = await note.findByRole("table");
    const headers = within(table).getAllByRole("columnheader");
    expect(headers.map((th) => th.textContent)).toEqual([
      "Project",
      "Status",
      "Labels",
      "Updated",
      "Owner, Lead",
    ]);

    const rows = within(table).getAllByRole("row");
    expect(rows).toHaveLength(3);

    const firstRow = rows[1];
    const alphaLink = within(firstRow).getByRole("link", { name: "Alpha" });
    expect(alphaLink).toBeInTheDocument();
    expect(within(firstRow).getByText("active")).toBeInTheDocument();
    expect(within(firstRow).getByText("#work")).toBeInTheDocument();
    expect(within(firstRow).getByText("#q4")).toBeInTheDocument();
    expect(within(firstRow).getByText("2026-11-27")).toBeInTheDocument();
    expect(within(firstRow).getByText("—")).toBeInTheDocument();

    fireEvent.click(alphaLink);
    expect(openNote).toHaveBeenCalledWith("n-alpha");
    expect(inBlocks(shadow)).toEqual([]);
  });

  it("renders tasks view with ui-sdk checkboxes and toggles tasks live through SyncQueue", async () => {
    const md = "```query\ntype: tasks\nwhere: NOT done\n```\n";
    const onRewriteNote = vi.fn();
    const { enqueueSave, openNote, shadow, note } = await renderWithVault(md, { onRewriteNote });

    const queryRegion = await note.findByRole("region", { name: "Query results" });
    const checkbox = await within(queryRegion).findByRole("checkbox", {
      name: "Ship release @2026-12-01",
    });
    expect(checkbox).not.toBeChecked();
    expect(checkbox).toHaveAttribute("data-slot", "checkbox");
    expect(within(queryRegion).getByText("@2026-12-01")).toBeInTheDocument();

    fireEvent.click(checkbox);

    expect(enqueueSave).toHaveBeenCalledWith(
      "n-alpha",
      FIXTURE_NOTES[0].text!.replace(
        "- [ ] Ship release @2026-12-01",
        "- [x] Ship release @2026-12-01",
      ),
      "rev-n-alpha",
      undefined,
    );
    expect(onRewriteNote).not.toHaveBeenCalled();

    // Since query filters `NOT done`, optimistic update immediately removes the checked-off task.
    await waitFor(() =>
      expect(
        within(queryRegion).queryByRole("checkbox", { name: "Ship release @2026-12-01" }),
      ).toBeNull(),
    );
    expect(within(queryRegion).getByRole("checkbox", { name: "Review PR" })).toBeInTheDocument();

    fireEvent.click(within(queryRegion).getByRole("link", { name: "Beta" }));
    expect(openNote).toHaveBeenCalledWith("n-beta");
    expect(inBlocks(shadow, '[style]:not([data-slot="checkbox-input"])')).toEqual([]);
  });

  it("routes task toggles for the currently open note through onRewriteNote and disables checkboxes in read-only mode", async () => {
    const md = `${FIXTURE_NOTES[0].text!}\n\n\`\`\`query\ntype: tasks\nwhere: NOT done\n\`\`\`\n`;
    const onRewriteNote = vi.fn();
    const { enqueueSave, unmount, note } = await renderWithVault(md, {
      onRewriteNote,
      currentFileId: "n-alpha",
    });

    const queryRegion = await note.findByRole("region", { name: "Query results" });
    const checkbox = await within(queryRegion).findByRole("checkbox", {
      name: "Ship release @2026-12-01",
    });
    fireEvent.click(checkbox);

    expect(onRewriteNote).toHaveBeenCalledWith(
      md.replace("- [ ] Ship release @2026-12-01", "- [x] Ship release @2026-12-01"),
    );
    expect(enqueueSave).not.toHaveBeenCalled();
    unmount();

    // Read-only mode omits onRewriteNote -> checkboxes must be disabled and not mutate notes.
    const readonly = await renderWithVault(md);
    const readonlyRegion = await readonly.note.findByRole("region", { name: "Query results" });
    const readonlyCheckbox = await within(readonlyRegion).findByRole("checkbox", {
      name: "Ship release @2026-12-01",
    });
    expect(readonlyCheckbox).toBeDisabled();
    fireEvent.click(readonlyCheckbox);
    expect(readonly.enqueueSave).not.toHaveBeenCalled();
  });

  it("renders count view with totalMatched even when limit is set", async () => {
    const md = "```query\ntype: tasks\nlimit: 1\nview: count\n```\n";
    const { note } = await renderWithVault(md);

    expect(await note.findByText("3")).toBeInTheDocument();
    expect(note.getByText("matching tasks")).toBeInTheDocument();
    expect(note.getByText("2 of 3 notes cached")).toBeInTheDocument();
  });

  it("uses the editor's live open-note text instead of stale vault cache so deleted tasks are not resurrected", async () => {
    const cachedText = "- [ ] A\n- [ ] B\n- [ ] C\n\n```query\ntype: tasks\n```\n";
    const liveText = "- [ ] B\n- [ ] C\n\n```query\ntype: tasks\n```\n";
    const ctx = setupVault([
      {
        id: "n-abc",
        name: "ABC.md",
        folderId: "root",
        path: [],
        modifiedTime: "2026-11-27T10:00:00Z",
        text: cachedText,
      },
    ]);
    ctx.pkm.currentFileId = "n-abc";
    const onRewriteNote = vi.fn();

    const { note } = await mountNote(ctx, liveText, onRewriteNote);

    const queryRegion = await note.findByRole("region", { name: "Query results" });
    const bCheckbox = await within(queryRegion).findByRole("checkbox", { name: "B" });
    fireEvent.click(bCheckbox);

    expect(onRewriteNote).toHaveBeenCalledWith("- [x] B\n- [ ] C\n\n```query\ntype: tasks\n```\n");
    expect(ctx.enqueueSave).not.toHaveBeenCalled();
  });

  it("composes sequential toggles across two query blocks via the query cache and preserves focus on accepted toggle", async () => {
    const md =
      "```query\ntype: tasks\nfrom: Projects\n```\n\n```query\ntype: tasks\nfrom: Projects\n```\n";
    const onRewriteNote = vi.fn();
    const { queryClient, enqueueSave, note, shadow } = await renderWithVault(md, { onRewriteNote });
    enqueueSave.mockImplementation((fileId, text, revision) => {
      queryClient.setQueryData(["files", fileId, "content"], { text, revision });
    });

    const regions = await note.findAllByRole("region", { name: "Query results" });
    expect(regions).toHaveLength(2);
    const ship0 = await within(regions[0]).findByRole("checkbox", {
      name: "Ship release @2026-12-01",
    });
    const draft1 = await within(regions[1]).findByRole("checkbox", { name: "Draft spec" });

    // Focus block 0's checkbox before toggling and confirm focus stays on it after accepted toggle.
    ship0.focus();
    expect(shadow.activeElement).toBe(ship0);
    fireEvent.click(ship0);
    expect(shadow.activeElement).toBe(ship0);
    expect(ship0).toBeChecked();

    // Toggle a different task in block 1 before the debounced docs reload.
    fireEvent.click(draft1);

    expect(enqueueSave).toHaveBeenCalledTimes(2);
    const expectedSecondText = FIXTURE_NOTES[0]
      .text!.replace("- [ ] Ship release @2026-12-01", "- [x] Ship release @2026-12-01")
      .replace("- [x] Draft spec", "- [ ] Draft spec");
    expect(enqueueSave).toHaveBeenNthCalledWith(
      2,
      "n-alpha",
      expectedSecondText,
      "rev-n-alpha",
      undefined,
    );
  });

  it("rejects a stale toggle on the same task from a second query block and refreshes it from cache", async () => {
    const md =
      "```query\ntype: tasks\nfrom: Projects\n```\n\n```query\ntype: tasks\nfrom: Projects\n```\n";
    const onRewriteNote = vi.fn();
    const { queryClient, enqueueSave, note } = await renderWithVault(md, { onRewriteNote });
    enqueueSave.mockImplementation((fileId, text, revision) => {
      queryClient.setQueryData(["files", fileId, "content"], { text, revision });
    });

    const regions = await note.findAllByRole("region", { name: "Query results" });
    expect(regions).toHaveLength(2);
    const ship0 = await within(regions[0]).findByRole("checkbox", {
      name: "Ship release @2026-12-01",
    });
    const ship1 = await within(regions[1]).findByRole("checkbox", {
      name: "Ship release @2026-12-01",
    });
    expect(ship1).not.toBeChecked();

    fireEvent.click(ship0);
    expect(enqueueSave).toHaveBeenCalledTimes(1);

    // Block 1 still renders "Ship release" as unchecked; clicking it must be rejected and refreshed.
    fireEvent.click(ship1);
    expect(enqueueSave).toHaveBeenCalledTimes(1);
    expect(
      within(regions[1]).getByRole("checkbox", { name: "Ship release @2026-12-01" }),
    ).toBeChecked();
  });

  it("prunes stale display overrides once docs advance so a remote revert shows the reverted state", async () => {
    buildVaultDocumentsSpy.mockClear();
    const md = "```query\ntype: tasks\nfrom: Projects\n```\n";
    const onRewriteNote = vi.fn();
    const { queryClient, enqueueSave, note } = await renderWithVault(md, { onRewriteNote });
    enqueueSave.mockImplementation((fileId, text, revision) => {
      queryClient.setQueryData(["files", fileId, "content"], { text, revision });
    });

    const queryRegion = await note.findByRole("region", { name: "Query results" });
    const ship = await within(queryRegion).findByRole("checkbox", {
      name: "Ship release @2026-12-01",
    });
    expect(ship).not.toBeChecked();
    expect(buildVaultDocumentsSpy).toHaveBeenCalledTimes(1);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.click(ship);
    expect(enqueueSave).toHaveBeenCalledTimes(1);

    // Wait for the debounced docs reload that picks up the toggled text (evicting the override).
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(buildVaultDocumentsSpy).toHaveBeenCalledTimes(2);
    expect(
      within(note.getByRole("region", { name: "Query results" })).getByRole("checkbox", {
        name: "Ship release @2026-12-01",
      }),
    ).toBeChecked();

    // Simulate a remote revert restoring n-alpha to its exact original text.
    act(() => {
      queryClient.setQueryData(["files", "n-alpha", "content"], {
        text: FIXTURE_NOTES[0].text!,
        revision: "rev-n-alpha-reverted",
      });
    });
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(buildVaultDocumentsSpy).toHaveBeenCalledTimes(3);
    vi.useRealTimers();

    expect(
      within(note.getByRole("region", { name: "Query results" })).getByRole("checkbox", {
        name: "Ship release @2026-12-01",
      }),
    ).not.toBeChecked();
  });

  describe("inline markdown in task text", () => {
    const MARKUP_NOTES: FixtureNote[] = [
      {
        id: "n-todo",
        name: "Todo.md",
        folderId: "root",
        path: [],
        modifiedTime: "2026-11-27T10:00:00Z",
        text: [
          "- [ ] **Close account** with *care*, `rm -rf`, [[Target]] and <b>raw</b>",
          "- [ ] 2. Call Bob",
          "- [ ] > quoted",
          "- [ ] Check ![diagram](x.png)",
          "",
        ].join("\n"),
      },
      {
        id: "n-target",
        name: "Target.md",
        folderId: "root",
        path: [],
        modifiedTime: "2026-11-27T10:00:00Z",
        text: "# Target\n",
      },
    ];
    const PLAIN = "Close account with care, rm -rf, Target and raw";

    function renderMarkup(view: string) {
      const ctx = setupVault(MARKUP_NOTES);
      return mountNote(ctx, `\`\`\`query\ntype: tasks\nview: ${view}\n\`\`\`\n`);
    }

    async function expectInlineMarkup(cell: HTMLElement, openNote: PkmApi["openNote"]) {
      expect(cell).toHaveTextContent(PLAIN);
      expect(cell.textContent).not.toMatch(/[*`<>]|\[\[/);
      expect(cell.querySelector("strong")).toHaveTextContent("Close account");
      expect(cell.querySelector("em")).toHaveTextContent("care");
      expect(cell.querySelector("code")).toHaveTextContent("rm -rf");
      expect(cell.querySelector("b, p, div")).toBeNull();
      fireEvent.click(within(cell).getByRole("link", { name: "Target" }));
      expect(openNote).toHaveBeenCalledWith("n-target", { heading: undefined });
    }

    it("renders bold, italic, code and wikilinks in table text cells", async () => {
      const { openNote, shadow, note } = await renderMarkup("table(text)");
      const table = await note.findByRole("table");
      const cell = within(table).getAllByRole("cell")[0];
      await expectInlineMarkup(cell, openNote);
      expect(inBlocks(shadow)).toEqual([]);
    });

    it("renders inline markdown in the tasks view and keeps a plain-text checkbox name", async () => {
      const { openNote, shadow, note } = await renderMarkup("tasks");
      const region = await note.findByRole("region", { name: "Query results" });
      expect(await within(region).findByRole("checkbox", { name: PLAIN })).toBeInTheDocument();
      const text = shadow.querySelector<HTMLElement>(".query-block-task-text");
      expect(text).not.toBeNull();
      await expectInlineMarkup(text!, openNote);
    });

    it("keeps block markers literal and image alt text, as the note shows them after a checkbox", async () => {
      const { note } = await renderMarkup("tasks");
      const region = await note.findByRole("region", { name: "Query results" });
      for (const name of ["2. Call Bob", "> quoted", "Check diagram"]) {
        expect(await within(region).findByRole("checkbox", { name })).toBeInTheDocument();
      }
      expect(region.querySelector("img, ol, ul ul, blockquote")).toBeNull();
    });

    it("renders inline markdown in the task list view", async () => {
      const { openNote, shadow, note } = await renderMarkup("list");
      await note.findByRole("region", { name: "Query results" });
      const text = await waitFor(() => {
        const el = shadow.querySelector<HTMLElement>(".query-block-task-text");
        expect(el).not.toBeNull();
        return el!;
      });
      await expectInlineMarkup(text, openNote);
    });
  });

  it("exposes a done task's state as text in the task list view, not only by styling", async () => {
    const { note } = await renderWithVault(
      "```query\ntype: tasks\nview: list\nsort: text asc\n```\n",
    );
    const region = await note.findByRole("region", { name: "Query results" });
    const items = await within(region).findAllByRole("listitem");
    const done = items.find((item) => item.textContent?.includes("Draft spec"));
    const open = items.find((item) => item.textContent?.includes("Ship release"));
    expect(done).toHaveTextContent(/^Done: Draft spec/);
    expect(open?.textContent).not.toMatch(/Done:/);
  });

  it("renders a syntax error alert with raw query source without needing vault providers", async () => {
    const raw = "select: *\nwhere: status =";
    const { note, shadow, view } = await renderNote(`\`\`\`query\n${raw}\n\`\`\`\n`);
    outsideFences(view);
    const alert = note.getByRole("alert");
    expect(alert).toHaveTextContent(/Unknown key "select"/);
    expect(within(alert).getByText(/select: \*/)).toBeInTheDocument();
    expect(inBlocks(shadow)).toEqual([]);
  });
});

describe("Query board in the note", () => {
  const BOARD_FOLDERS = [
    { id: "f-work", name: "Work", parentId: "root" },
    { id: "f-sub", name: "Sub", parentId: "f-work" },
  ];
  const card = (
    id: string,
    folder: { id: string; path: string[] },
    status: string | null,
    day: number,
  ) => ({
    id,
    name: `${id}.md`,
    folderId: folder.id,
    path: folder.path,
    modifiedTime: `2026-11-${String(day).padStart(2, "0")}T10:00:00Z`,
    text: status === null ? `# ${id}\n` : `---\nstatus: ${status}\n---\n\n# ${id}\n`,
  });
  const WORK = { id: "f-work", path: ["Work"] };
  const SUB = { id: "f-sub", path: ["Work", "Sub"] };
  const ROOT = { id: "root", path: [] };
  const BOARD_NOTES: FixtureNote[] = [
    card("Ship", WORK, "Doing", 20),
    card("Plan", SUB, "todo", 21),
    card("Draft", WORK, "Todo", 22),
    card("Loose", WORK, null, 19),
    card("Both", WORK, "[todo, doing]", 18),
    card("Elsewhere", ROOT, "todo", 23),
  ];

  function renderBoard(
    markdown: string,
    options: {
      onRewriteNote?: (nextText: string) => void;
      currentFileId?: string;
      notes?: FixtureNote[];
      withSyncQueue?: boolean;
    } = {},
  ) {
    const ctx = setupVault(options.notes ?? BOARD_NOTES, BOARD_FOLDERS);
    ctx.pkm.currentFileId = options.currentFileId ?? null;
    return mountNote(
      ctx,
      markdown,
      options.onRewriteNote,
      options.withSyncQueue === false ? null : ctx.syncQueue,
    );
  }

  const columnsOf = (board: HTMLElement) =>
    within(board)
      .getAllByRole("region")
      .map((column) => ({
        title: column.getAttribute("aria-label"),
        cards: within(column)
          .queryAllByRole("link")
          .map((link) => link.textContent),
      }));

  it("groups matching notes into columns: No field first, declared values, others, Multiple values last", async () => {
    const md = "```query\nfrom: Work\nview: board(status: todo, review, doing)\n```\n";
    const { shadow, note } = await renderBoard(md);

    const board = await note.findByRole("region", { name: "Query board" });
    expect(columnsOf(board)).toEqual([
      { title: "No status", cards: ["Loose"] },
      // Default sort: modified desc. Grouped case-insensitively under the declared spelling.
      { title: "todo", cards: ["Draft", "Plan"] },
      { title: "review", cards: [] },
      { title: "doing", cards: ["Ship"] },
      { title: "Multiple values", cards: ["Both"] },
    ]);
    expect(within(board).getByRole("region", { name: "review" })).toHaveTextContent("No cards");
    expect(note.getByText("5 results · 6 cached notes")).toBeInTheDocument();
    expect(inBlocks(shadow)).toEqual([]);
  });

  it("shows each note's title as a link that opens it and its folder as a subtitle", async () => {
    const { openNote, note } = await renderBoard(
      "```query\nview: board(status)\nwhere: status\n```\n",
    );
    const board = await note.findByRole("region", { name: "Query board" });
    const link = within(board).getByRole("link", { name: "Plan" });
    const item = link.closest("li");
    if (item === null) throw new Error("no card");
    expect(within(item).getByText("Work/Sub")).toHaveClass("kanban-card-subtitle");
    // A root note has no folder to show.
    const rootCard = within(board).getByRole("link", { name: "Elsewhere" }).closest("li");
    expect(rootCard?.querySelector(".kanban-card-subtitle")).toBeNull();

    fireEvent.click(link);
    expect(openNote).toHaveBeenCalledWith("Plan");
  });

  describe("card fields", () => {
    const withFrontmatter = (id: string, frontmatter: string[], day: number) => ({
      ...card(id, WORK, null, day),
      text: ["---", ...frontmatter, "---", "", `# ${id}`, ""].join("\n"),
    });
    const NOTES: FixtureNote[] = [
      withFrontmatter(
        "Full",
        ["status: todo", "priority: high", "owner: [Ann, Bob]", "tags: [ui, mobile]"],
        20,
      ),
      withFrontmatter("Sparse", ["status: todo", "priority: ~", "owner: []", "tags: [null]"], 19),
      withFrontmatter("Absent", ["status: todo", "owner: null", "due:"], 18),
    ];
    const fieldsOf = (board: HTMLElement, title: string) => {
      const item = within(board).getByRole("link", { name: title }).closest("li");
      const list = item?.querySelector("dl.kanban-card-fields");
      if (list === null || list === undefined) return null;
      const terms = Array.from(list.querySelectorAll("dt"), (term) => term.textContent);
      const values = Array.from(list.querySelectorAll("dd"));
      return { terms, values };
    };

    it("lists each declared field the note has, in order, formatted like table cells", async () => {
      const { shadow, note } = await renderBoard(
        "```query\nview: board(status; priority, owner as Owner, tags, modified as Updated)\n```\n",
        { notes: NOTES },
      );
      const board = await note.findByRole("region", { name: "Query board" });

      const full = fieldsOf(board, "Full");
      expect(full?.terms).toEqual(["priority", "Owner", "tags", "Updated"]);
      expect(full?.values.map((value) => value.textContent)).toEqual([
        "high",
        "Ann, Bob",
        "#ui#mobile",
        "2026-11-20",
      ]);
      expect(full?.values[2].querySelectorAll(".query-block-tag")).toHaveLength(2);
      // The actions button stays named by the note title alone.
      expect(within(board).getByRole("button", { name: "Actions for Full" })).toBeInTheDocument();

      // Missing, empty, null and ~ values (lists of them included) are left out, not shown as "—".
      expect(fieldsOf(board, "Sparse")?.terms).toEqual(["Updated"]);
      expect(inBlocks(shadow)).toEqual([]);
    });

    it("shows no field list on a card that has none of the fields", async () => {
      const { note } = await renderBoard(
        "```query\nview: board(status; priority, owner, due)\n```\n",
        { notes: NOTES },
      );
      const board = await note.findByRole("region", { name: "Query board" });
      expect(fieldsOf(board, "Full")?.terms).toEqual(["priority", "owner"]);
      expect(fieldsOf(board, "Sparse")).toBeNull();
      // An absent key, a plain null and an empty value are left out too.
      expect(fieldsOf(board, "Absent")).toBeNull();
    });
  });

  it("has no Add card, and in read-only mode its card menus are disabled and a drag writes nothing", async () => {
    const { enqueueSave, note } = await renderBoard("```query\nview: board(status)\n```\n");
    const board = await note.findByRole("region", { name: "Query board" });

    expect(within(board).queryByRole("button", { name: /Add card/ })).toBeNull();
    for (const actions of within(board).getAllByRole("button", { name: /^Actions for/ })) {
      expect(actions).toHaveAttribute("aria-disabled", "true");
    }
    const from = within(board).getByRole("link", { name: "Ship" });
    const to = within(board).getByRole("region", { name: "todo" });
    const mouse = { pointerId: 1, pointerType: "mouse", button: 0, isPrimary: true };
    fireEvent.pointerDown(from, { ...mouse, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(to, { ...mouse, clientX: 60, clientY: 90 });
    fireEvent.pointerUp(to, { ...mouse, clientX: 60, clientY: 90 });
    expect(board).not.toHaveClass("kanban-board-dragging");
    expect(enqueueSave).not.toHaveBeenCalled();
  });

  it("follows the query sort within a column and caps the total with limit before grouping", async () => {
    const { note } = await renderBoard(
      "```query\nview: board(status)\nsort: title asc\nlimit: 3\n```\n",
    );
    const board = await note.findByRole("region", { name: "Query board" });
    // Sorted by title: Both, Draft, Elsewhere | Loose, Plan, Ship cut by limit.
    expect(columnsOf(board)).toEqual([
      { title: "Todo", cards: ["Draft", "Elsewhere"] },
      { title: "Multiple values", cards: ["Both"] },
    ]);
    expect(note.getByText("3 of 6 results · 6 cached notes")).toBeInTheDocument();
  });

  it("names several boards in one note uniquely", async () => {
    const { note } = await renderBoard(
      "```query\nview: board(status)\n```\n\n```query\nview: board(status: todo)\n```\n",
    );
    expect(await note.findByRole("region", { name: "Query board" })).toBeInTheDocument();
    expect(await note.findByRole("region", { name: "Query board 2" })).toBeInTheDocument();
  });

  it("shows empty declared columns when nothing matches, and the empty state without declared ones", async () => {
    const { note } = await renderBoard(
      "```query\nwhere: status = nope\nview: board(status: todo, done)\n```\n\n```query\nwhere: status = nope\nview: board(status)\n```\n",
    );
    const board = await note.findByRole("region", { name: "Query board" });
    expect(columnsOf(board)).toEqual([
      { title: "todo", cards: [] },
      { title: "done", cards: [] },
    ]);
    expect(note.queryByRole("region", { name: "Query board 2" })).toBeNull();
    expect(note.getByText("No matching notes.")).toBeInTheDocument();
  });

  it("shows a parse error like any other query error", async () => {
    const { note } = await renderBoard("```query\nview: board(tags)\n```\n");
    expect(await note.findByRole("alert")).toHaveTextContent(
      'cannot group by the built-in field "tags"',
    );
  });

  describe("moving cards", () => {
    const MOUSE = { pointerId: 1, pointerType: "mouse", button: 0, isPrimary: true };

    /**
     * Renders the note's query fence as the board component itself: only there can cards be
     * dragged, while the editor's widget moves them through their menu (EditorQueryPreviews).
     */
    function renderBoard(
      markdown: string,
      options: {
        onRewriteNote?: (nextText: string) => void;
        currentFileId?: string;
        notes?: FixtureNote[];
        withSyncQueue?: boolean;
      } = {},
    ) {
      const ctx = setupVault(options.notes ?? BOARD_NOTES, BOARD_FOLDERS);
      ctx.pkm.currentFileId = options.currentFileId ?? null;
      const source = /```query\r?\n([\s\S]*?)\r?\n```/.exec(markdown)?.[1];
      if (source === undefined) throw new Error("no query fence");
      // The note's latest text, as the editor hands it to its query widgets.
      let latest = markdown;
      const onToggleTask =
        options.onRewriteNote === undefined
          ? undefined
          : (next: string) => {
              latest = next;
              options.onRewriteNote?.(next);
            };
      const rendered = render(
        <QueryClientProvider client={ctx.queryClient}>
          <SyncQueueContext.Provider value={options.withSyncQueue === false ? null : ctx.syncQueue}>
            <PkmContext.Provider value={ctx.pkm}>
              <QueryBlock
                source={source}
                currentNoteText={markdown}
                getCurrentNoteText={() => latest}
                onToggleTask={onToggleTask}
              />
            </PkmContext.Provider>
          </SyncQueueContext.Provider>
        </QueryClientProvider>,
      );
      return Promise.resolve({ ...ctx, ...rendered, note: screen });
    }
    const QUERY = "```query\nfrom: Work\nview: board(status: todo, review, doing)\n```\n";
    const RICH_TEXT =
      "\uFEFF---\r\ntitle: Rich\r\nstatus:   Doing\r\n# keep me\r\ntags: [a, b]\r\n---\r\nBody [[Link]]  \r\n";
    const RICH_NOTES: FixtureNote[] = [
      ...BOARD_NOTES,
      { ...card("Rich", WORK, null, 17), text: RICH_TEXT },
    ];

    async function moveVia(board: HTMLElement, cardTitle: string, column: string) {
      fireEvent.click(within(board).getByRole("button", { name: `Actions for ${cardTitle}` }));
      fireEvent.click(await screen.findByRole("menuitem", { name: column }));
    }

    async function menuTargets(board: HTMLElement, cardTitle: string) {
      fireEvent.click(within(board).getByRole("button", { name: `Actions for ${cardTitle}` }));
      const menu = await screen.findByRole("menu", { name: `Actions for ${cardTitle}` });
      const targets = within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent);
      fireEvent.keyDown(menu, { key: "Escape" });
      return targets;
    }

    function dragTo(board: HTMLElement, cardTitle: string, column: string) {
      const from = within(board).getByRole("link", { name: cardTitle });
      const to = within(board).getByRole("region", { name: column });
      fireEvent.pointerDown(from, { ...MOUSE, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(to, { ...MOUSE, clientX: 60, clientY: 90 });
      const dragging = board.classList.contains("kanban-board-dragging");
      fireEvent.pointerUp(to, { ...MOUSE, clientX: 60, clientY: 90 });
      // The browser clicks where the pointer was released, as it does after a drag.
      fireEvent.click(to);
      return dragging;
    }

    it("moves another note's card through its menu, writing only the field value and saving through the sync queue", async () => {
      const onRewriteNote = vi.fn();
      const { enqueueSave, note } = await renderBoard(QUERY, { onRewriteNote, notes: RICH_NOTES });
      const board = await note.findByRole("region", { name: "Query board" });

      // No status is a source only; Multiple values is neither source nor target.
      expect(await menuTargets(board, "Rich")).toEqual(["todo", "review"]);
      await moveVia(board, "Rich", "review");

      expect(enqueueSave).toHaveBeenCalledTimes(1);
      expect(enqueueSave).toHaveBeenCalledWith(
        "Rich",
        "\uFEFF---\r\ntitle: Rich\r\nstatus:   review\r\n# keep me\r\ntags: [a, b]\r\n---\r\nBody [[Link]]  \r\n",
        "rev-Rich",
        undefined,
      );
      expect(onRewriteNote).not.toHaveBeenCalled();
      // Optimistic: the card shows in its new column at once.
      expect(
        columnsOf(note.getByRole("region", { name: "Query board" })).find(
          (column) => column.title === "review",
        ),
      ).toEqual({ title: "review", cards: ["Rich"] });
      expect(within(board).getByRole("status")).toBeEmptyDOMElement();
    });

    it("reads a value past its inline comment, and a move keeps the comment and lands in the chosen column", async () => {
      const notes: FixtureNote[] = [card("Commented", WORK, "todo # c", 24)];
      const filtered = await renderBoard(
        "```query\nwhere: status = todo\nview: board(status)\n```\n",
        {
          notes,
        },
      );
      expect(columnsOf(await filtered.note.findByRole("region", { name: "Query board" }))).toEqual([
        { title: "todo", cards: ["Commented"] },
      ]);
      filtered.unmount();

      const { enqueueSave, note } = await renderBoard(
        "```query\nview: board(status: todo, review)\n```\n",
        {
          onRewriteNote: vi.fn(),
          notes,
        },
      );
      const board = await note.findByRole("region", { name: "Query board" });
      expect(columnsOf(board)).toEqual([
        { title: "todo", cards: ["Commented"] },
        { title: "review", cards: [] },
      ]);

      await moveVia(board, "Commented", "review");
      expect(enqueueSave).toHaveBeenCalledWith(
        "Commented",
        "---\nstatus: review # c\n---\n\n# Commented\n",
        "rev-Commented",
        undefined,
      );
      expect(columnsOf(board)).toEqual([
        { title: "todo", cards: [] },
        { title: "review", cards: ["Commented"] },
      ]);
    });

    it("moves a card that shows fields, dragged by a field value or through its menu", async () => {
      const withPriority = (id: string, priority: string, day: number) => ({
        ...card(id, WORK, null, day),
        text: `---\nstatus: todo\npriority: ${priority}\n---\n\n# ${id}\n`,
      });
      const { enqueueSave, note } = await renderBoard(
        "```query\nfrom: Work\nview: board(status: todo, review, doing; priority)\n```\n",
        {
          onRewriteNote: vi.fn(),
          notes: [withPriority("High", "high", 21), withPriority("Low", "low", 20)],
        },
      );
      const board = await note.findByRole("region", { name: "Query board" });

      const from = within(board).getByText("high");
      expect(from.tagName).toBe("DD");
      const to = within(board).getByRole("region", { name: "review" });
      fireEvent.pointerDown(from, { ...MOUSE, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(to, { ...MOUSE, clientX: 60, clientY: 90 });
      expect(board).toHaveClass("kanban-board-dragging");
      fireEvent.pointerUp(to, { ...MOUSE, clientX: 60, clientY: 90 });
      fireEvent.click(to);
      expect(enqueueSave).toHaveBeenLastCalledWith(
        "High",
        "---\nstatus: review\npriority: high\n---\n\n# High\n",
        "rev-High",
        undefined,
      );

      await moveVia(board, "Low", "doing");
      expect(enqueueSave).toHaveBeenLastCalledWith(
        "Low",
        "---\nstatus: doing\npriority: low\n---\n\n# Low\n",
        "rev-Low",
        undefined,
      );
      expect(enqueueSave).toHaveBeenCalledTimes(2);
      expect(columnsOf(board)).toEqual([
        { title: "todo", cards: [] },
        { title: "review", cards: ["High"] },
        { title: "doing", cards: ["Low"] },
      ]);
    });

    it("moves another note's card by dragging it to a column", async () => {
      const { enqueueSave, note } = await renderBoard(QUERY, { onRewriteNote: vi.fn() });
      const board = await note.findByRole("region", { name: "Query board" });

      expect(dragTo(board, "Ship", "todo")).toBe(true);
      expect(enqueueSave).toHaveBeenCalledTimes(1);
      expect(enqueueSave).toHaveBeenCalledWith(
        "Ship",
        "---\nstatus: todo\n---\n\n# Ship\n",
        "rev-Ship",
        undefined,
      );
      expect(columnsOf(board)).toEqual([
        { title: "No status", cards: ["Loose"] },
        { title: "todo", cards: ["Draft", "Plan", "Ship"] },
        { title: "review", cards: [] },
        { title: "doing", cards: [] },
        { title: "Multiple values", cards: ["Both"] },
      ]);
    });

    it("writes the open note through onRewriteNote, by menu and by drag", async () => {
      const md = `${RICH_TEXT}\r\n${QUERY}`;
      const onRewriteNote = vi.fn();
      const first = await renderBoard(md, {
        onRewriteNote,
        currentFileId: "Rich",
        notes: RICH_NOTES,
      });
      let board = await first.note.findByRole("region", { name: "Query board" });
      await moveVia(board, "Rich", "todo");
      expect(onRewriteNote).toHaveBeenCalledTimes(1);
      expect(onRewriteNote).toHaveBeenCalledWith(
        "\uFEFF---\r\ntitle: Rich\r\nstatus:   todo\r\n# keep me\r\ntags: [a, b]\r\n---\r\nBody [[Link]]  \r\n\r\n" +
          QUERY,
      );
      expect(first.enqueueSave).not.toHaveBeenCalled();
      expect(
        within(within(board).getByRole("region", { name: "todo" })).getByRole("link", {
          name: "Rich",
        }),
      ).toBeInTheDocument();
      first.unmount();

      const second = await renderBoard(md, {
        onRewriteNote,
        currentFileId: "Rich",
        notes: RICH_NOTES,
      });
      board = await second.note.findByRole("region", { name: "Query board" });
      expect(dragTo(board, "Rich", "review")).toBe(true);
      expect(onRewriteNote).toHaveBeenCalledTimes(2);
      expect(onRewriteNote).toHaveBeenLastCalledWith(
        "\uFEFF---\r\ntitle: Rich\r\nstatus:   review\r\n# keep me\r\ntags: [a, b]\r\n---\r\nBody [[Link]]  \r\n\r\n" +
          QUERY,
      );
      expect(second.enqueueSave).not.toHaveBeenCalled();
    });

    it("adds the property when a card moves out of No <field>, and moves nothing into No <field> or into or out of Multiple values", async () => {
      const { enqueueSave, note } = await renderBoard(QUERY, { onRewriteNote: vi.fn() });
      const board = await note.findByRole("region", { name: "Query board" });

      const both = within(board).getByRole("button", { name: "Actions for Both" });
      expect(both).toHaveAttribute("aria-disabled", "true");
      expect(both).toHaveAccessibleDescription('This note has more than one "status" value');
      expect(dragTo(board, "Both", "todo")).toBe(false);
      expect(await menuTargets(board, "Ship")).toEqual(["todo", "review"]);
      dragTo(board, "Ship", "No status");
      dragTo(board, "Ship", "Multiple values");
      expect(enqueueSave).not.toHaveBeenCalled();
      expect(board.querySelector(".kanban-drop-end")).toBeNull();

      expect(await menuTargets(board, "Loose")).toEqual(["todo", "review", "doing"]);
      await moveVia(board, "Loose", "doing");
      expect(enqueueSave).toHaveBeenCalledTimes(1);
      expect(enqueueSave).toHaveBeenCalledWith(
        "Loose",
        "---\nstatus: doing\n---\n\n# Loose\n",
        "rev-Loose",
        undefined,
      );
      // The emptied No status column goes away.
      expect(within(board).queryByRole("region", { name: "No status" })).toBeNull();
    });

    it("refuses a drop when the note changed column during the drag", async () => {
      const { enqueueSave, queryClient, note } = await renderBoard(QUERY, {
        onRewriteNote: vi.fn(),
      });
      const board = await note.findByRole("region", { name: "Query board" });
      const column = (name: string) => within(board).getByRole("region", { name });
      const card = within(column("doing")).getByRole("link", { name: "Ship" });
      fireEvent.pointerDown(card, { ...MOUSE, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(column("todo"), { ...MOUSE, clientX: 60, clientY: 90 });

      act(() => {
        queryClient.setQueryData(["files", "Ship", "content"], {
          text: "---\nstatus: review\n---\n\n# Ship\n",
          revision: "rev-Ship-2",
        });
      });
      await within(column("review")).findByRole("link", { name: "Ship" });
      fireEvent.pointerUp(column("todo"), { ...MOUSE, clientX: 60, clientY: 90 });

      expect(enqueueSave).not.toHaveBeenCalled();
      expect(within(board).getByRole("status")).toHaveTextContent(
        "This note changed before your edit. Try again.",
      );
    });

    it("writes nothing for a card whose field changed since render, refreshes the board and says so", async () => {
      const { enqueueSave, queryClient, note } = await renderBoard(QUERY, {
        onRewriteNote: vi.fn(),
      });
      const board = await note.findByRole("region", { name: "Query board" });
      const reloads = buildVaultDocumentsSpy.mock.calls.length;

      // Another device moved Ship before the debounced vault reload reached the board.
      act(() => {
        queryClient.setQueryData(["files", "Ship", "content"], {
          text: "---\nstatus: Review\n---\n\n# Ship\n",
          revision: "rev-Ship-2",
        });
      });
      await moveVia(board, "Ship", "todo");

      expect(enqueueSave).not.toHaveBeenCalled();
      expect(within(board).getByRole("status")).toHaveTextContent(
        "This note changed before your edit. Try again.",
      );
      expect(
        within(within(board).getByRole("region", { name: "review" })).getByRole("link", {
          name: "Ship",
        }),
      ).toBeInTheDocument();
      expect(within(board).getByRole("region", { name: "doing" })).toHaveTextContent("No cards");

      // Once the vault reload brings the new revision, the move goes through and clears the notice.
      await waitFor(() => expect(buildVaultDocumentsSpy.mock.calls.length).toBe(reloads + 1));
      expect(within(board).getByRole("status")).toHaveTextContent(
        "This note changed before your edit. Try again.",
      );
      await moveVia(board, "Ship", "todo");
      expect(enqueueSave).toHaveBeenCalledWith(
        "Ship",
        "---\nstatus: todo\n---\n\n# Ship\n",
        "rev-Ship-2",
        undefined,
      );
      expect(within(board).getByRole("status")).toBeEmptyDOMElement();
    });

    it("groups an indentless block list under its item and moves it as a list", async () => {
      const notes: FixtureNote[] = [
        { ...card("Py", WORK, null, 20), text: "---\nstatus:\n- todo\n---\n\n# Py\n" },
      ];
      const { enqueueSave, note } = await renderBoard(QUERY, { onRewriteNote: vi.fn(), notes });
      const board = await note.findByRole("region", { name: "Query board" });

      expect(columnsOf(board)).toEqual([
        { title: "todo", cards: ["Py"] },
        { title: "review", cards: [] },
        { title: "doing", cards: [] },
      ]);
      await moveVia(board, "Py", "doing");
      expect(enqueueSave).toHaveBeenCalledTimes(1);
      expect(enqueueSave).toHaveBeenCalledWith(
        "Py",
        "---\nstatus:\n- doing\n---\n\n# Py\n",
        "rev-Py",
        undefined,
      );
    });

    it("writes nothing and says why when the field became YAML the board cannot write", async () => {
      const { enqueueSave, queryClient, note } = await renderBoard(QUERY, {
        onRewriteNote: vi.fn(),
      });
      const board = await note.findByRole("region", { name: "Query board" });
      act(() => {
        queryClient.setQueryData(["files", "Ship", "content"], {
          text: "---\nstatus: !!str Doing\n---\n\n# Ship\n",
          revision: "rev-Ship-2",
        });
      });
      await moveVia(board, "Ship", "todo");

      expect(enqueueSave).not.toHaveBeenCalled();
      expect(within(board).getByRole("status")).toHaveTextContent(
        "This note's \"status\" property can't be changed from the board.",
      );
      // The board shows the fresh text: the card's actions are now disabled, and say why.
      const ship = within(board).getByRole("button", { name: "Actions for Ship" });
      expect(ship).toHaveAttribute("aria-disabled", "true");
      expect(ship).toHaveAccessibleDescription(
        "This note's \"status\" property can't be changed from the board",
      );
    });

    it("writes nothing and says nothing when the move would leave the note as it is", async () => {
      // A tag key drops the leading `#`: moving to the "#x" column writes the same `x` back.
      const notes: FixtureNote[] = [
        { ...card("Tagged", WORK, null, 20), text: "---\ntag: x\n---\n\n# Tagged\n" },
      ];
      const { enqueueSave, note } = await renderBoard(
        '```query\nfrom: Work\nview: board(tag: x, "#x")\n```\n',
        { onRewriteNote: vi.fn(), notes },
      );
      const board = await note.findByRole("region", { name: "Query board" });
      await moveVia(board, "Tagged", "#x");

      expect(enqueueSave).not.toHaveBeenCalled();
      expect(within(board).getByRole("status")).toBeEmptyDOMElement();
      expect(columnsOf(board)).toEqual([
        { title: "x", cards: ["Tagged"] },
        { title: "#x", cards: [] },
      ]);
    });

    it("disables moves for a complex property and for keys differing only by case", async () => {
      const notes: FixtureNote[] = [
        card("Ship", WORK, "doing", 20),
        { ...card("Tagged", WORK, null, 19), text: "---\nstatus: !!str todo\n---\n" },
        { ...card("Twice", WORK, null, 18), text: "---\nStatus: todo\nstatus: todo\n---\n" },
      ];
      const { enqueueSave, note } = await renderBoard(
        "```query\nfrom: Work\nview: board(status: todo, doing)\n```\n",
        { onRewriteNote: vi.fn(), notes },
      );
      const board = await note.findByRole("region", { name: "Query board" });

      expect(within(board).getByRole("button", { name: "Actions for Ship" })).not.toHaveAttribute(
        "aria-disabled",
      );
      for (const title of ["Tagged", "Twice"]) {
        expect(within(board).getByRole("button", { name: `Actions for ${title}` })).toHaveAttribute(
          "aria-disabled",
          "true",
        );
        expect(dragTo(board, title, "doing")).toBe(false);
      }
      expect(enqueueSave).not.toHaveBeenCalled();
    });

    it("disables moves without a sync queue", async () => {
      const { note } = await renderBoard(QUERY, { onRewriteNote: vi.fn(), withSyncQueue: false });
      const board = await note.findByRole("region", { name: "Query board" });
      for (const actions of within(board).getAllByRole("button", { name: /^Actions for/ })) {
        expect(actions).toHaveAttribute("aria-disabled", "true");
      }
      expect(dragTo(board, "Ship", "todo")).toBe(false);
    });

    it("queues the move offline and shows it on the board at once", async () => {
      const { enqueueSave, syncQueue, note } = await renderBoard(QUERY, { onRewriteNote: vi.fn() });
      enqueueSave.mockRestore();
      Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
      try {
        const board = await note.findByRole("region", { name: "Query board" });
        await moveVia(board, "Ship", "review");

        expect(
          within(within(board).getByRole("region", { name: "review" })).getByRole("link", {
            name: "Ship",
          }),
        ).toBeInTheDocument();
        expect(syncQueue.getFileState("Ship").status).toBe("pending");
        await waitFor(async () =>
          expect(await readPendingWrite("Ship")).toMatchObject({
            text: "---\nstatus: review\n---\n\n# Ship\n",
            baseRevision: "rev-Ship",
          }),
        );
      } finally {
        Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
        syncQueue.dispose();
      }
    });
  });
});
