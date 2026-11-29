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
    // The card menu is named by the rendered text, not the Markdown source.
    expect(
      within(first).getByRole("button", { name: "Actions for Read the spec and Plan #tag" }),
    ).toBeInTheDocument();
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

const NOTE =
  "\uFEFF---\r\ntitle: Board\r\n---\r\n- [ ] task\r\n\r\n```js\r\nlet a = 1;\r\n```\r\n\r\n" +
  "```kanban\r\n## Todo\r\n- One\r\n- Two\r\n\r\n## Done\r\n```\r\n\r\nAfter  \r\n";

async function moveVia(board: HTMLElement, card: string, column: string) {
  fireEvent.click(within(board).getByRole("button", { name: `Actions for ${card}` }));
  fireEvent.click(await screen.findByRole("menuitem", { name: column }));
}

function addVia(board: HTMLElement, column: string, text: string) {
  fireEvent.click(within(board).getByRole("button", { name: `Add card to ${column}` }));
  const input = within(board).getByRole("textbox", { name: `New card in ${column}` });
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: "Enter" });
}

describe("Kanban fence write-back", () => {
  it("moves a card through its menu and hands over the whole note with only the fence lines changed", async () => {
    const onRewriteNote = vi.fn();
    render(<Preview text={NOTE} onRewriteNote={onRewriteNote} />);
    const board = await screen.findByRole("region", { name: "Kanban board" });

    fireEvent.click(within(board).getByRole("button", { name: "Actions for Two" }));
    const menu = await screen.findByRole("menu", { name: "Actions for Two" });
    const group = within(menu).getByRole("group", { name: "Move to" });
    expect(
      within(group)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Done"]);
    fireEvent.click(within(group).getByRole("menuitem", { name: "Done" }));

    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(onRewriteNote).toHaveBeenCalledWith(
      "\uFEFF---\r\ntitle: Board\r\n---\r\n- [ ] task\r\n\r\n```js\r\nlet a = 1;\r\n```\r\n\r\n" +
        "```kanban\r\n## Todo\r\n- One\r\n\r\n## Done\r\n- Two\r\n```\r\n\r\nAfter  \r\n",
    );
  });

  it("adds a card to the chosen column on Enter, ignores blank text and cancels on Escape", async () => {
    const onRewriteNote = vi.fn();
    render(<Preview text={NOTE} onRewriteNote={onRewriteNote} />);
    const board = await screen.findByRole("region", { name: "Kanban board" });

    addVia(board, "Done", "   ");
    expect(onRewriteNote).not.toHaveBeenCalled();
    const input = within(board).getByRole("textbox", { name: "New card in Done" });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(within(board).queryByRole("textbox", { name: "New card in Done" })).toBeNull();

    addVia(board, "Todo", "Three");
    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(onRewriteNote).toHaveBeenCalledWith(
      "\uFEFF---\r\ntitle: Board\r\n---\r\n- [ ] task\r\n\r\n```js\r\nlet a = 1;\r\n```\r\n\r\n" +
        "```kanban\r\n## Todo\r\n- One\r\n- Two\r\n- Three\r\n\r\n## Done\r\n```\r\n\r\nAfter  \r\n",
    );
    expect(within(board).queryByRole("textbox", { name: "New card in Todo" })).toBeNull();
  });

  it("rejects a second change from a stale render and accepts it once the board shows the current text", async () => {
    const text = "```kanban\n## Todo\n- One\n- Two\n## Done\n```\n";
    const afterFirst = "```kanban\n## Todo\n- One\n## Done\n- Two\n```\n";
    const onRewriteNote = vi.fn();
    const { rerender } = render(<Preview text={text} onRewriteNote={onRewriteNote} />);
    let board = await screen.findByRole("region", { name: "Kanban board" });

    await moveVia(board, "Two", "Done");
    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(onRewriteNote).toHaveBeenLastCalledWith(afterFirst);

    // An unrelated re-render with the same text must not forget the accepted rewrite.
    rerender(<Preview text={text} onRewriteNote={onRewriteNote} />);
    board = await screen.findByRole("region", { name: "Kanban board" });
    await moveVia(board, "One", "Done");
    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(within(board).getByRole("status")).toHaveTextContent(
      "This board changed before your edit. Try again.",
    );

    rerender(<Preview text={afterFirst} onRewriteNote={onRewriteNote} />);
    board = await screen.findByRole("region", { name: "Kanban board" });
    expect(
      within(within(board).getByRole("region", { name: "Done" })).getByRole("listitem"),
    ).toHaveTextContent("Two");
    expect(within(board).queryByRole("status")).toBeNull();
    await moveVia(board, "One", "Done");
    expect(onRewriteNote).toHaveBeenCalledTimes(2);
    expect(onRewriteNote).toHaveBeenLastCalledWith(
      "```kanban\n## Todo\n## Done\n- Two\n- One\n```\n",
    );
  });

  it("edits only its own fence when a note holds two boards", async () => {
    const text =
      "```kanban\n## A\n- one\n## B\n```\n\nBetween\n\n```kanban\n## A\n- one\n## B\n```\n";
    const onRewriteNote = vi.fn();
    render(<Preview text={text} onRewriteNote={onRewriteNote} />);
    const boards = await screen.findAllByRole("region", { name: "Kanban board" });

    await moveVia(boards[1], "one", "B");
    expect(onRewriteNote).toHaveBeenLastCalledWith(
      "```kanban\n## A\n- one\n## B\n```\n\nBetween\n\n```kanban\n## A\n## B\n- one\n```\n",
    );
  });

  it("disables the card menus and add buttons in read-only mode", async () => {
    render(<Preview text={NOTE} />);
    const board = await screen.findByRole("region", { name: "Kanban board" });
    expect(within(board).getByRole("button", { name: "Actions for One" })).toBeDisabled();
    expect(within(board).getByRole("button", { name: "Add card to Todo" })).toBeDisabled();
    expect(within(board).getByRole("button", { name: "Add card to Done" })).toBeDisabled();
  });

  it("keeps clicks on board controls and menu items from reaching a surrounding click-to-edit", async () => {
    const onContainerClick = vi.fn();
    render(
      // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
      <div onClick={onContainerClick}>
        <Preview text={NOTE} onRewriteNote={vi.fn()} />
      </div>,
    );
    const board = await screen.findByRole("region", { name: "Kanban board" });
    await moveVia(board, "Two", "Done");
    fireEvent.click(within(board).getByRole("button", { name: "Add card to Todo" }));
    fireEvent.click(within(board).getByRole("textbox", { name: "New card in Todo" }));
    expect(onContainerClick).not.toHaveBeenCalled();
  });
});
