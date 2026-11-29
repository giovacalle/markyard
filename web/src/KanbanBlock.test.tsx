import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { Preview } from "./components/Preview";
import { type PkmApi, PkmContext } from "./pkm";

const kanbanImports = vi.hoisted(() => ({ count: 0 }));

vi.mock("./components/KanbanBlock", async (importOriginal) => {
  kanbanImports.count += 1;
  return importOriginal();
});

function renderWithNotes(text: string) {
  const pkm: PkmApi = {
    notes: [
      { id: "plan", name: "Plan.md", path: [], folderId: "root" },
      { id: "cur", name: "Board.md", path: [], folderId: "root" },
    ],
    currentFileId: "cur",
    vaultPinned: false,
    openNote: vi.fn(),
    createNote: vi.fn(),
    loadTemplates: vi.fn(async () => []),
  };
  const view = render(
    <PkmContext.Provider value={pkm}>
      <Preview text={text} />
    </PkmContext.Provider>,
  );
  return { pkm, ...view };
}

describe("Kanban fence in Preview", () => {
  // Runs first: proves notes without a kanban fence never import the kanban chunk.
  it("loads the kanban chunk only once a note has a kanban fence", async () => {
    render(<Preview text={"# Plain\n\n```js\nlet a = 1;\n```\n"} />);
    expect(await screen.findByRole("heading", { name: "Plain" })).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(kanbanImports.count).toBe(0);

    render(<Preview text={"```kanban\n## Todo\n- Card\n```\n"} />);
    expect(await screen.findByRole("region", { name: "Kanban board" })).toBeInTheDocument();
    expect(kanbanImports.count).toBe(1);
  });

  it("shows columns as named regions holding lists of cards, with no inline styles", async () => {
    const { container } = renderWithNotes(
      "Intro\n\n```kanban\nPreamble stays hidden.\n\n## Todo\n- Write\n- [x] Done thing\n\n## Doing\n```\n",
    );
    const board = await screen.findByRole("region", { name: "Kanban board" });
    expect(within(board).queryByText("Preamble stays hidden.")).toBeNull();

    const todo = within(board).getByRole("region", { name: "Todo" });
    const cards = within(within(todo).getByRole("list")).getAllByRole("listitem");
    expect(cards.map((card) => card.textContent)).toEqual(["Write", "Done thing"]);
    expect(cards[1]).toHaveClass("kanban-card-done");

    const doing = within(board).getByRole("region", { name: "Doing" });
    expect(within(doing).queryAllByRole("listitem")).toHaveLength(0);
    expect(within(doing).getByText("No cards")).toBeInTheDocument();

    expect(container.querySelector("[style]")).toBeNull();
  });

  it("renders card text as inline Markdown and opens wikilinked notes", async () => {
    const { pkm } = renderWithNotes(
      "```kanban\n## Todo\n- Read **the** `spec` and [[Plan]] #tag\n- [site](https://example.com)\n```\n",
    );
    const board = await screen.findByRole("region", { name: "Kanban board" });
    const [first, second] = within(board).getAllByRole("listitem");
    expect(within(first).getByText("the").tagName).toBe("STRONG");
    expect(within(first).getByText("spec").tagName).toBe("CODE");
    expect(first).toHaveTextContent("#tag");
    expect(within(second).getByRole("link", { name: "site" })).toHaveAttribute(
      "href",
      "https://example.com",
    );

    fireEvent.click(within(first).getByRole("link", { name: "Plan" }));
    expect(pkm.openNote).toHaveBeenCalledWith("plan", { heading: undefined });
  });

  it("renders two boards in one note independently", async () => {
    renderWithNotes("```kanban\n## A\n- one\n```\n\nBetween\n\n```kanban\n## B\n- two\n```\n");
    const boards = await screen.findAllByRole("region", { name: "Kanban board" });
    expect(boards).toHaveLength(2);
    expect(within(boards[0]).getByRole("region", { name: "A" })).toHaveTextContent("one");
    expect(within(boards[0]).queryByRole("region", { name: "B" })).toBeNull();
    expect(within(boards[1]).getByRole("region", { name: "B" })).toHaveTextContent("two");
  });

  it("falls back to the fence source and an alert when the block does not parse", async () => {
    renderWithNotes("```kanban\n- card without a column\n```\n");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent('A kanban block needs at least one "## Column" heading.');
    expect(alert.querySelector("pre code")?.textContent).toBe("- card without a column");
    expect(screen.queryByRole("region", { name: "Kanban board" })).toBeNull();
  });
});
