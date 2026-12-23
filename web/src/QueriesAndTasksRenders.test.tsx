import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { MoreHorizontalIcon } from "./components/icons";
import { InlineMarkdown } from "./components/InlineMarkdown";
import { QueryBlock } from "./components/QueryBlock";
import { TasksPanel } from "./components/TasksView";
import { type PkmApi, PkmContext } from "./pkm";
import { canMoveBoardCard } from "./queryBoardMove";
import { SyncQueue, SyncQueueContext } from "./syncQueue";
import type { VaultDocument } from "./vaultDocuments";
import { sourceLines } from "./wikilinks";

const vault = vi.hoisted(() => ({ docs: [] as unknown[] }));
vi.mock("./useVaultDocuments", () => ({ useVaultDocuments: () => vault.docs }));
vi.mock("./wikilinks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./wikilinks")>();
  return { ...actual, sourceLines: vi.fn(actual.sourceLines) };
});
vi.mock("./queryBoardMove", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./queryBoardMove")>();
  return { ...actual, canMoveBoardCard: vi.fn(actual.canMoveBoardCard) };
});
// Not memoized, unlike the real one: one call per rendered task row.
vi.mock("./components/InlineMarkdown", () => ({
  InlineMarkdown: vi.fn(({ text }: { text: string }) => text),
}));
// One call per rendered board card.
vi.mock("./components/icons", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./components/icons")>()),
  MoreHorizontalIcon: vi.fn(() => null),
}));

const doc = (id: string, text: string): VaultDocument => ({
  id,
  name: `${id}.md`,
  path: ["Work"],
  folderId: "f-work",
  text,
  revision: `rev-${id}`,
});

const renderedTasks = () => vi.mocked(InlineMarkdown).mock.calls.map(([props]) => props.text);

beforeEach(() => {
  vi.clearAllMocks();
});

function renderTasks(docs: VaultDocument[]) {
  const queryClient = new QueryClient();
  const panel = (shown: VaultDocument[]) => (
    <QueryClientProvider client={queryClient}>
      <TasksPanel docs={shown} vaultPinned onToggle={() => {}} onOpenNote={() => {}} />
    </QueryClientProvider>
  );
  const { rerender } = render(panel(docs));
  return (next: VaultDocument[]) => rerender(panel(next));
}

const TASK_NOTES = [
  "- [ ] alpha one\n- [ ] alpha two\n",
  "- [ ] beta one\n",
  "- [ ] gamma one\n",
].map((text, index) => doc(`t${index}`, text));

it("parses only the note whose task is checked off, and renders only its tasks", () => {
  renderTasks(TASK_NOTES.map((note) => ({ ...note })));
  fireEvent.click(screen.getByRole("radio", { name: "All" }));
  vi.clearAllMocks();

  fireEvent.click(screen.getByRole("checkbox", { name: "beta one" }));

  expect(screen.getByRole("checkbox", { name: "beta one" })).toBeChecked();
  expect(new Set(vi.mocked(sourceLines).mock.calls.map(([text]) => text))).toEqual(
    new Set(["- [ ] beta one\n", "- [x] beta one\n"]),
  );
  expect(new Set(renderedTasks())).toEqual(new Set(["beta one"]));

  // The note checked off before is not read again either.
  vi.clearAllMocks();
  fireEvent.click(screen.getByRole("checkbox", { name: "gamma one" }));
  expect(new Set(renderedTasks())).toEqual(new Set(["gamma one"]));
  expect(vi.mocked(sourceLines).mock.calls.map(([text]) => text)).not.toContain("- [x] beta one\n");
});

it("renders only the notes whose visible tasks a search changes", () => {
  renderTasks(TASK_NOTES.map((note) => ({ ...note })));
  vi.clearAllMocks();

  // Every note has a match; only the first loses a task.
  fireEvent.change(screen.getByRole("searchbox", { name: "Search tasks" }), {
    target: { value: "one" },
  });

  expect(screen.queryByRole("checkbox", { name: "alpha two" })).toBeNull();
  expect(screen.getAllByRole("checkbox")).toHaveLength(3);
  expect(new Set(renderedTasks())).toEqual(new Set(["alpha one"]));

  fireEvent.change(screen.getByRole("searchbox", { name: "Search tasks" }), {
    target: { value: "" },
  });
  expect(screen.getByRole("checkbox", { name: "alpha two" })).toBeInTheDocument();
});

it("shows a note's new name although its tasks are the same", () => {
  const show = renderTasks(TASK_NOTES);
  show(TASK_NOTES.map((note) => (note.id === "t1" ? { ...note, name: "Renamed.md" } : note)));
  expect(screen.getByRole("group", { name: "Renamed" })).toBeInTheDocument();
  expect(screen.queryByRole("group", { name: "t1" })).toBeNull();
});

it("reads no board note and renders no card again when only the callbacks change", () => {
  vault.docs = ["todo", "doing"].map((status) =>
    doc(status, `---\nstatus: ${status}\n---\n\n# ${status}\n`),
  );
  const queryClient = new QueryClient();
  const syncQueue = new SyncQueue(queryClient);
  const board = () => (
    <QueryClientProvider client={queryClient}>
      <SyncQueueContext.Provider value={syncQueue}>
        <QueryBlock source="view: board(status)" onToggleTask={() => {}} />
      </SyncQueueContext.Provider>
    </QueryClientProvider>
  );
  const { rerender } = render(board());
  expect(canMoveBoardCard).toHaveBeenCalledTimes(2);
  // One menu icon per card: proves the count below watches the cards.
  expect(MoreHorizontalIcon).toHaveBeenCalledTimes(2);
  vi.clearAllMocks();

  rerender(board());

  expect(canMoveBoardCard).not.toHaveBeenCalled();
  expect(MoreHorizontalIcon).not.toHaveBeenCalled();
});

it("opens a board card's note with the app's current handler", () => {
  vault.docs = [doc("todo", "---\nstatus: todo\n---\n")];
  const queryClient = new QueryClient();
  const board = (openNote: PkmApi["openNote"]) => (
    <QueryClientProvider client={queryClient}>
      <PkmContext.Provider
        value={{
          notes: [],
          currentFileId: null,
          vaultPinned: true,
          openNote,
          createNote: () => {},
          loadTemplates: () => Promise.resolve([]),
        }}
      >
        <QueryBlock source="view: board(status)" />
      </PkmContext.Provider>
    </QueryClientProvider>
  );
  const before = vi.fn();
  const now = vi.fn();
  const { rerender } = render(board(before));
  rerender(board(now));
  fireEvent.click(screen.getByRole("link", { name: "todo" }));
  expect(now).toHaveBeenCalledWith("todo");
  expect(before).not.toHaveBeenCalled();
});
