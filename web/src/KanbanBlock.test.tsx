import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ComponentProps, Profiler, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { Preview } from "./components/Preview";
import { type PkmApi, PkmContext } from "./pkm";

const kanbanImports = vi.hoisted(() => ({ count: 0 }));

vi.mock("./components/KanbanBlock", async (importOriginal) => {
  kanbanImports.count += 1;
  return importOriginal();
});

// Render probe: every card renders its text through InlineMarkdown, so wrapping it (outside its
// own memo) records each card render by its text.
const cardTextRenders = vi.hoisted(() => [] as string[]);

vi.mock("./components/InlineMarkdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./components/InlineMarkdown")>();
  const { createElement } = await import("react");
  return {
    InlineMarkdown(props: ComponentProps<typeof actual.InlineMarkdown>) {
      cardTextRenders.push(props.text);
      return createElement(actual.InlineMarkdown, props);
    },
  };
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
    // A done card says so to assistive tech, not only through its strikethrough.
    expect(cards.map((card) => card.textContent)).toEqual(["Write", "Done: Done thing"]);
    expect(cards[1]).toHaveClass("kanban-card-done");
    expect(within(cards[1]).getByText("Done:")).toHaveClass("sr-only");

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
    // Each board is its own landmark with its own name.
    const boards = [
      await screen.findByRole("region", { name: "Kanban board" }),
      screen.getByRole("region", { name: "Kanban board 2" }),
    ];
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

describe("Kanban board accessibility", () => {
  it("names column regions by their source titles and keeps the titles as headings", async () => {
    render(<Preview text={"```kanban\n## Todo\n- One\n## Done\n```\n"} />);
    const board = await screen.findByRole("region", { name: "Kanban board" });
    const headings = within(board).getAllByRole("heading", { level: 6 });
    expect(headings.map((heading) => heading.textContent)).toEqual(["Todo", "Done"]);
    for (const title of ["Todo", "Done"]) {
      const column = within(board).getByRole("region", { name: title });
      // Not named through the heading: Chrome would take its CSS uppercase ("TODO").
      expect(column).toHaveAttribute("aria-label", title);
      expect(column).not.toHaveAttribute("aria-labelledby");
      expect(within(column).getByRole("heading", { level: 6 })).toHaveTextContent(title);
    }
  });

  it("keeps an empty live region mounted, so a later notice is announced", async () => {
    const text = "```kanban\n## Todo\n- One\n- Two\n## Done\n```\n";
    render(<Preview text={text} onRewriteNote={vi.fn()} />);
    const board = await screen.findByRole("region", { name: "Kanban board" });
    const status = within(board).getByRole("status");
    expect(status).toBeEmptyDOMElement();

    // The first move is accepted but the text prop never updates, so the second is stale.
    await moveVia(board, "Two", "Done");
    await moveVia(board, "One", "Done");
    expect(within(board).getByRole("status")).toBe(status);
    expect(status).toHaveTextContent("This board changed before your edit. Try again.");
  });
});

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
    expect(within(board).getByRole("status")).toBeEmptyDOMElement();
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
    await screen.findByRole("region", { name: "Kanban board" });
    const second = screen.getByRole("region", { name: "Kanban board 2" });

    await moveVia(second, "one", "B");
    expect(onRewriteNote).toHaveBeenLastCalledWith(
      "```kanban\n## A\n- one\n## B\n```\n\nBetween\n\n```kanban\n## A\n## B\n- one\n```\n",
    );
  });

  it("disables the card menus and add buttons in read-only mode", async () => {
    render(<Preview text={NOTE} />);
    const board = await screen.findByRole("region", { name: "Kanban board" });
    expect(within(board).getByRole("button", { name: "Actions for One" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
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

const BOARD = "```kanban\n## Todo\n- One\n- Two\n- Three\n\n## Doing\n- Four\n```\n";

function cardOf(board: HTMLElement, text: string): HTMLElement {
  const card = within(board)
    .getAllByRole("listitem")
    .find((item) => item.textContent === text);
  if (card === undefined) throw new Error(`no card ${text}`);
  return card;
}

const MOUSE = { pointerId: 1, pointerType: "mouse", button: 0, isPrimary: true };

function pointerDown(element: Element) {
  fireEvent.pointerDown(element, { ...MOUSE, clientX: 10, clientY: 10 });
}

function pointerMove(element: Element) {
  fireEvent.pointerMove(element, { ...MOUSE, clientX: 40, clientY: 70 });
}

function pointerUp(element: Element) {
  fireEvent.pointerUp(element, { ...MOUSE, clientX: 40, clientY: 70 });
}

function drop(card: Element, target: Element) {
  pointerDown(card);
  pointerMove(target);
  pointerUp(target);
}

describe("Kanban fence drag and drop", () => {
  it("dragging a card onto another column's card inserts it before that card in the source", async () => {
    const onRewriteNote = vi.fn();
    render(<Preview text={BOARD} onRewriteNote={onRewriteNote} />);
    const board = await screen.findByRole("region", { name: "Kanban board" });

    drop(cardOf(board, "One"), within(cardOf(board, "Four")).getByText("Four"));
    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(onRewriteNote).toHaveBeenCalledWith(
      "```kanban\n## Todo\n- Two\n- Three\n\n## Doing\n- One\n- Four\n```\n",
    );
  });

  it("dropping on a column's empty area appends there and keeps CRLF and every other byte", async () => {
    const onRewriteNote = vi.fn();
    render(<Preview text={NOTE} onRewriteNote={onRewriteNote} />);
    const board = await screen.findByRole("region", { name: "Kanban board" });

    drop(cardOf(board, "One"), within(board).getByText("No cards"));
    expect(onRewriteNote).toHaveBeenCalledWith(
      "﻿---\r\ntitle: Board\r\n---\r\n- [ ] task\r\n\r\n```js\r\nlet a = 1;\r\n```\r\n\r\n" +
        "```kanban\r\n## Todo\r\n- Two\r\n\r\n## Done\r\n- One\r\n```\r\n\r\nAfter  \r\n",
    );
  });

  it("reorders within a column: before a card, or at the end of the column", async () => {
    const onRewriteNote = vi.fn();
    render(<EditablePreview initial={BOARD} onRewriteNote={onRewriteNote} />);
    let board = await screen.findByRole("region", { name: "Kanban board" });

    drop(cardOf(board, "Three"), cardOf(board, "One"));
    expect(onRewriteNote).toHaveBeenLastCalledWith(
      "```kanban\n## Todo\n- Three\n- One\n- Two\n\n## Doing\n- Four\n```\n",
    );

    board = await screen.findByRole("region", { name: "Kanban board" });
    drop(cardOf(board, "One"), within(board).getByText("Todo"));
    expect(onRewriteNote).toHaveBeenCalledTimes(2);
    expect(onRewriteNote).toHaveBeenLastCalledWith(
      "```kanban\n## Todo\n- Three\n- Two\n- One\n\n## Doing\n- Four\n```\n",
    );
  });

  it("shows the dragged card and a drop indicator, positioned only through CSSOM, and clears them after the drop", async () => {
    const { container } = render(<Preview text={BOARD} onRewriteNote={vi.fn()} />);
    const board = await screen.findByRole("region", { name: "Kanban board" });
    const one = cardOf(board, "One");

    pointerDown(one);
    pointerMove(cardOf(board, "Four"));
    expect(one).toHaveClass("kanban-card-dragging");
    expect(one.style.getPropertyValue("--kanban-drag-x")).toBe("30px");
    expect(one.style.getPropertyValue("--kanban-drag-y")).toBe("60px");
    expect(cardOf(board, "Four")).toHaveClass("kanban-drop-before");

    pointerMove(within(board).getByRole("region", { name: "Doing" }));
    expect(cardOf(board, "Four")).not.toHaveClass("kanban-drop-before");
    expect(within(board).getByRole("region", { name: "Doing" })).toHaveClass("kanban-drop-end");

    pointerUp(within(board).getByRole("region", { name: "Doing" }));
    expect(
      container.querySelector(".kanban-card-dragging, .kanban-drop-before, .kanban-drop-end"),
    ).toBeNull();
    expect(container.querySelector("[style]")).toBeNull();
  });

  it("cancels with no write on Escape, pointercancel, or a drop outside any column", async () => {
    const onRewriteNote = vi.fn();
    const { container } = render(<Preview text={BOARD} onRewriteNote={onRewriteNote} />);
    const board = await screen.findByRole("region", { name: "Kanban board" });
    const four = cardOf(board, "Four");

    pointerDown(cardOf(board, "One"));
    pointerMove(four);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(four).not.toHaveClass("kanban-drop-before");
    pointerUp(four);

    pointerDown(cardOf(board, "One"));
    pointerMove(four);
    fireEvent.pointerCancel(four, MOUSE);
    pointerUp(four);

    pointerDown(cardOf(board, "One"));
    pointerMove(four);
    pointerUp(document.body);

    expect(onRewriteNote).not.toHaveBeenCalled();
    expect(
      container.querySelector(".kanban-card-dragging, .kanban-drop-before, .kanban-drop-end"),
    ).toBeNull();
    expect(container.querySelector("[style]")).toBeNull();
  });

  it("does not drag in read-only mode", async () => {
    const { container } = render(<Preview text={BOARD} />);
    const board = await screen.findByRole("region", { name: "Kanban board" });
    const one = cardOf(board, "One");

    pointerDown(one);
    pointerMove(cardOf(board, "Four"));
    expect(one).not.toHaveClass("kanban-card-dragging");
    expect(cardOf(board, "Four")).not.toHaveClass("kanban-drop-before");
    pointerUp(cardOf(board, "Four"));
    expect(container.querySelector("[style]")).toBeNull();
  });

  it("ignores touch pointers, so the menu stays the touch path", async () => {
    const onRewriteNote = vi.fn();
    render(<Preview text={BOARD} onRewriteNote={onRewriteNote} />);
    const board = await screen.findByRole("region", { name: "Kanban board" });
    const touch = { ...MOUSE, pointerType: "touch" };
    fireEvent.pointerDown(cardOf(board, "One"), { ...touch, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(cardOf(board, "Four"), { ...touch, clientX: 40, clientY: 70 });
    fireEvent.pointerUp(cardOf(board, "Four"), { ...touch, clientX: 40, clientY: 70 });
    expect(onRewriteNote).not.toHaveBeenCalled();
  });

  it("leaves plain clicks on cards and links alone, and writes nothing for a drop back in place", async () => {
    const onRewriteNote = vi.fn();
    const onContainerClick = vi.fn();
    const pkm: PkmApi = {
      notes: [{ id: "plan", name: "Plan.md", path: [], folderId: "root" }],
      currentFileId: "cur",
      vaultPinned: false,
      openNote: vi.fn(),
      createNote: vi.fn(),
      loadTemplates: vi.fn(async () => []),
    };
    render(
      <PkmContext.Provider value={pkm}>
        {/* oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions */}
        <div onClick={onContainerClick}>
          <Preview
            text={"```kanban\n## Todo\n- See [[Plan]]\n- Two\n## Done\n```\n"}
            onRewriteNote={onRewriteNote}
          />
        </div>
      </PkmContext.Provider>,
    );
    const board = await screen.findByRole("region", { name: "Kanban board" });
    const two = within(board).getByText("Two");
    pointerDown(two);
    fireEvent.pointerUp(two, { ...MOUSE, clientX: 11, clientY: 10 });
    fireEvent.click(two);
    expect(onContainerClick).toHaveBeenCalledTimes(1);

    const link = within(board).getByRole("link", { name: "Plan" });
    pointerDown(link);
    fireEvent.pointerUp(link, { ...MOUSE, clientX: 11, clientY: 10 });
    fireEvent.click(link);
    expect(pkm.openNote).toHaveBeenCalledWith("plan", { heading: undefined });

    // Dragging the first card onto itself, or over the second's slot, leaves it where it was.
    const first = within(board).getAllByRole("listitem")[0];
    drop(first, first);
    drop(first, cardOf(board, "Two"));
    expect(onRewriteNote).not.toHaveBeenCalled();
  });

  it("swallows the click that follows the release of a drag cancelled with Escape", async () => {
    const onContainerClick = vi.fn();
    render(
      // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
      <div onClick={onContainerClick}>
        <Preview text={BOARD} onRewriteNote={vi.fn()} />
      </div>,
    );
    const board = await screen.findByRole("region", { name: "Kanban board" });
    const one = cardOf(board, "One");
    pointerDown(one);
    pointerMove(cardOf(board, "Four"));
    fireEvent.keyDown(document, { key: "Escape" });
    // The button is released well after Escape.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    pointerUp(one);
    fireEvent.click(one);
    expect(onContainerClick).not.toHaveBeenCalled();
  });

  it("swallows the click that follows a drop, so it does not start click-to-edit", async () => {
    const onContainerClick = vi.fn();
    render(
      // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
      <div onClick={onContainerClick}>
        <Preview text={BOARD} onRewriteNote={vi.fn()} />
      </div>,
    );
    const board = await screen.findByRole("region", { name: "Kanban board" });
    drop(cardOf(board, "One"), cardOf(board, "Four"));
    fireEvent.click(board);
    expect(onContainerClick).not.toHaveBeenCalled();
  });

  it("commits nothing for pointer moves that keep the same drop target", async () => {
    let commits = 0;
    render(
      <Profiler id="board" onRender={() => (commits += 1)}>
        <Preview text={BOARD} onRewriteNote={vi.fn()} />
      </Profiler>,
    );
    const board = await screen.findByRole("region", { name: "Kanban board" });
    const four = cardOf(board, "Four");
    pointerDown(cardOf(board, "One"));
    pointerMove(four);
    expect(four).toHaveClass("kanban-drop-before");
    const afterTarget = commits;

    for (const y of [71, 72, 73]) {
      fireEvent.pointerMove(within(four).getByText("Four"), { ...MOUSE, clientX: 40, clientY: y });
    }
    expect(commits).toBe(afterTarget);
    pointerUp(four);
  });

  it("re-renders only the cards whose drop state changes when the drop target moves", async () => {
    render(<Preview text={BOARD} onRewriteNote={vi.fn()} />);
    const board = await screen.findByRole("region", { name: "Kanban board" });
    pointerDown(cardOf(board, "One"));
    pointerMove(cardOf(board, "Three"));
    expect(cardOf(board, "Three")).toHaveClass("kanban-drop-before");

    cardTextRenders.length = 0;
    pointerMove(cardOf(board, "Four"));
    expect(cardOf(board, "Four")).toHaveClass("kanban-drop-before");
    // Three loses the indicator, Four gains it; One (already dragging) and Two are untouched.
    expect(cardTextRenders.toSorted()).toEqual(["Four", "Three"]);
    pointerUp(document.body);
  });

  it("removes its document listeners when the board unmounts mid-drag", async () => {
    const onRewriteNote = vi.fn();
    const { unmount } = render(<Preview text={BOARD} onRewriteNote={onRewriteNote} />);
    const board = await screen.findByRole("region", { name: "Kanban board" });
    const remove = vi.spyOn(document, "removeEventListener");
    pointerDown(cardOf(board, "One"));
    pointerMove(cardOf(board, "Four"));
    unmount();
    expect(remove.mock.calls.map(([type]) => type)).toEqual(
      expect.arrayContaining(["pointermove", "pointerup", "pointercancel", "keydown"]),
    );
    remove.mockRestore();
  });
});

describe("Kanban changes started before a remote edit", () => {
  const BEFORE = "Intro\n\n```kanban\n## Todo\n- One\n## Doing\n- Four\n```\n";
  const EDITED_ABOVE =
    "Intro edited remotely\n\n```kanban\n## Todo\n- One\n## Doing\n- Four\n```\n";
  const EDITED_BELOW =
    "Intro\n\n```kanban\n## Todo\n- One\n## Doing\n- Four\n```\nOutro added remotely\n";

  it("drops a drag whose fence moved under a remote edit, writing nothing", async () => {
    const onRewriteNote = vi.fn();
    const { rerender } = render(<Preview text={BEFORE} onRewriteNote={onRewriteNote} />);
    let board = await screen.findByRole("region", { name: "Kanban board" });
    pointerDown(cardOf(board, "One"));
    pointerMove(cardOf(board, "Four"));

    rerender(<Preview text={EDITED_ABOVE} onRewriteNote={onRewriteNote} />);
    board = await screen.findByRole("region", { name: "Kanban board" });
    pointerUp(cardOf(board, "Four"));

    expect(onRewriteNote).not.toHaveBeenCalled();
    expect(within(board).getByRole("status")).toHaveTextContent(
      "This board changed before your edit. Try again.",
    );
  });

  it("drops a drag whose fence content changed under a remote edit and shows the stale notice", async () => {
    const onRewriteNote = vi.fn();
    const { rerender } = render(<Preview text={BEFORE} onRewriteNote={onRewriteNote} />);
    let board = await screen.findByRole("region", { name: "Kanban board" });
    pointerDown(cardOf(board, "One"));
    pointerMove(cardOf(board, "Four"));

    const edited = "Intro\n\n```kanban\n## Todo\n- One\n## Doing\n- Four\n- Five\n```\n";
    rerender(<Preview text={edited} onRewriteNote={onRewriteNote} />);
    board = await screen.findByRole("region", { name: "Kanban board" });
    pointerUp(cardOf(board, "Four"));

    expect(onRewriteNote).not.toHaveBeenCalled();
    expect(within(board).getByRole("status")).toHaveTextContent(
      "This board changed before your edit. Try again.",
    );

    // The notice clears once the source moves on again.
    rerender(<Preview text={BEFORE} onRewriteNote={onRewriteNote} />);
    board = await screen.findByRole("region", { name: "Kanban board" });
    expect(within(board).getByRole("status")).toBeEmptyDOMElement();
  });

  it("applies a drag to the current note when the remote edit left its fence in place", async () => {
    const onRewriteNote = vi.fn();
    const { rerender } = render(<Preview text={BEFORE} onRewriteNote={onRewriteNote} />);
    let board = await screen.findByRole("region", { name: "Kanban board" });
    pointerDown(cardOf(board, "One"));
    pointerMove(cardOf(board, "Four"));

    rerender(<Preview text={EDITED_BELOW} onRewriteNote={onRewriteNote} />);
    board = await screen.findByRole("region", { name: "Kanban board" });
    pointerUp(cardOf(board, "Four"));

    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(onRewriteNote).toHaveBeenCalledWith(
      "Intro\n\n```kanban\n## Todo\n## Doing\n- One\n- Four\n```\nOutro added remotely\n",
    );
  });

  it("moves through a menu opened before a remote edit without losing that edit", async () => {
    const onRewriteNote = vi.fn();
    const { rerender } = render(<Preview text={BEFORE} onRewriteNote={onRewriteNote} />);
    const board = await screen.findByRole("region", { name: "Kanban board" });
    fireEvent.click(within(board).getByRole("button", { name: "Actions for One" }));
    await screen.findByRole("menuitem", { name: "Doing" });

    rerender(<Preview text={EDITED_ABOVE} onRewriteNote={onRewriteNote} />);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Doing" }));

    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(onRewriteNote).toHaveBeenCalledWith(
      "Intro edited remotely\n\n```kanban\n## Todo\n## Doing\n- Four\n- One\n```\n",
    );
  });

  it("adds through an input opened before a remote edit without losing that edit", async () => {
    const onRewriteNote = vi.fn();
    const { rerender } = render(<Preview text={BEFORE} onRewriteNote={onRewriteNote} />);
    let board = await screen.findByRole("region", { name: "Kanban board" });
    fireEvent.click(within(board).getByRole("button", { name: "Add card to Todo" }));
    fireEvent.change(within(board).getByRole("textbox", { name: "New card in Todo" }), {
      target: { value: "Two" },
    });

    rerender(<Preview text={EDITED_ABOVE} onRewriteNote={onRewriteNote} />);
    board = await screen.findByRole("region", { name: "Kanban board" });
    fireEvent.keyDown(within(board).getByRole("textbox", { name: "New card in Todo" }), {
      key: "Enter",
    });

    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(onRewriteNote).toHaveBeenCalledWith(
      "Intro edited remotely\n\n```kanban\n## Todo\n- One\n- Two\n## Doing\n- Four\n```\n",
    );
  });
});

/** A Preview whose note takes every accepted rewrite, as the app's does. */
function EditablePreview({
  initial,
  onRewriteNote,
}: {
  initial: string;
  onRewriteNote?: (next: string) => void;
}) {
  const [text, setText] = useState(initial);
  return (
    <Preview
      text={text}
      onRewriteNote={(next) => {
        onRewriteNote?.(next);
        setText(next);
      }}
    />
  );
}

describe("Kanban focus after a move", () => {
  it("returns focus to the moved card's actions button after a keyboard menu move", async () => {
    render(
      <EditablePreview initial={"```kanban\n## Todo\n- One\n- Two\n## Done\n- Three\n```\n"} />,
    );
    let board = await screen.findByRole("region", { name: "Kanban board" });
    const trigger = within(board).getByRole("button", { name: "Actions for One" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const item = await screen.findByRole("menuitem", { name: "Done" });
    await waitFor(() => expect(document.activeElement).toBe(item));
    fireEvent.keyDown(item, { key: "Enter" });

    board = await screen.findByRole("region", { name: "Kanban board" });
    const done = within(board).getByRole("region", { name: "Done" });
    expect(
      within(done)
        .getAllByRole("listitem")
        .map((card) => card.textContent),
    ).toEqual(["Three", "One"]);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(done).getByRole("button", { name: "Actions for One" }),
      ),
    );
  });

  it("returns focus to the column's Add card button after Enter adds a card or Escape cancels", async () => {
    render(<EditablePreview initial={BOARD} />);
    let board = await screen.findByRole("region", { name: "Kanban board" });
    addVia(board, "Doing", "Five");
    board = await screen.findByRole("region", { name: "Kanban board" });
    expect(within(board).getByText("Five")).toBeInTheDocument();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(board).getByRole("button", { name: "Add card to Doing" }),
      ),
    );

    fireEvent.click(within(board).getByRole("button", { name: "Add card to Todo" }));
    const input = within(board).getByRole("textbox", { name: "New card in Todo" });
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(board).getByRole("button", { name: "Add card to Todo" }),
      ),
    );
  });

  it("focuses the moved card's actions button after a drop", async () => {
    render(<EditablePreview initial={BOARD} />);
    let board = await screen.findByRole("region", { name: "Kanban board" });
    drop(cardOf(board, "One"), cardOf(board, "Four"));
    board = await screen.findByRole("region", { name: "Kanban board" });
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(board).getByRole("button", { name: "Actions for One" }),
      ),
    );
  });
});
