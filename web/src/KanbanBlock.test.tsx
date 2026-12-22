import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { type ComponentProps, Profiler } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { type PkmApi, PkmContext } from "./pkm";
import { clickWrapper, renderNote } from "./test-note";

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
  return renderNote(text, {
    wrapper: ({ children }) => <PkmContext.Provider value={pkm}>{children}</PkmContext.Provider>,
  }).then((note) => ({ pkm, ...note }));
}

describe("Kanban fence in the note", () => {
  // Runs first: proves notes without a kanban fence never import the kanban chunk.
  it("loads the kanban chunk only once a note has a kanban fence", async () => {
    const plain = await renderNote("# Plain\n\n```js\nlet a = 1;\n```\n");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(kanbanImports.count).toBe(0);
    plain.unmount();

    const { note } = await renderNote("```kanban\n## Todo\n- Card\n```\n");
    expect(await note.findByRole("region", { name: "Kanban board" })).toBeInTheDocument();
    expect(kanbanImports.count).toBe(1);
  });

  it("shows columns as named regions holding lists of cards, with no inline styles", async () => {
    const { note } = await renderWithNotes(
      "Intro\n\n```kanban\nPreamble stays hidden.\n\n## Todo\n- Write\n- [x] Done thing\n\n## Doing\n```\n",
    );
    const board = await note.findByRole("region", { name: "Kanban board" });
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

    expect(board.querySelector("[style]")).toBeNull();
  });

  it("renders card text as inline Markdown and opens wikilinked notes", async () => {
    const { pkm, note } = await renderWithNotes(
      "```kanban\n## Todo\n- Read **the** `spec` and [[Plan]] #tag\n- [site](https://example.com)\n```\n",
    );
    const board = await note.findByRole("region", { name: "Kanban board" });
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
    const { note } = await renderWithNotes(
      "```kanban\n## A\n- one\n```\n\nBetween\n\n```kanban\n## B\n- two\n```\n",
    );
    // Each board is its own landmark with its own name.
    const boards = [
      await note.findByRole("region", { name: "Kanban board" }),
      note.getByRole("region", { name: "Kanban board 2" }),
    ];
    expect(within(boards[0]).getByRole("region", { name: "A" })).toHaveTextContent("one");
    expect(within(boards[0]).queryByRole("region", { name: "B" })).toBeNull();
    expect(within(boards[1]).getByRole("region", { name: "B" })).toHaveTextContent("two");
  });

  it("falls back to the fence source and an alert when the block does not parse", async () => {
    const { note } = await renderWithNotes("```kanban\n- card without a column\n```\n");
    const alert = await note.findByRole("alert");
    expect(alert).toHaveTextContent('A kanban block needs at least one "## Column" heading.');
    expect(alert.querySelector("pre code")?.textContent).toBe("- card without a column");
    expect(note.queryByRole("region", { name: "Kanban board" })).toBeNull();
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
    const { note } = await renderNote("```kanban\n## Todo\n- One\n## Done\n```\n");
    const board = await note.findByRole("region", { name: "Kanban board" });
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
    const { note, setText } = await renderNote(text, { onRewriteNote: vi.fn() });
    const board = await note.findByRole("region", { name: "Kanban board" });
    // The editor theme hides the region while it is empty, so it is found among hidden elements.
    const status = within(board).getByRole("status", { hidden: true });
    expect(status).toBeEmptyDOMElement();

    // A remote edit of the fence during a drag makes the drop stale.
    pointerDown(cardOf(board, "Two"));
    pointerMove(within(board).getByText("No cards"));
    setText("```kanban\n## Todo\n- One\n- Two\n- Three\n## Done\n```\n");
    pointerUp(within(board).getByText("No cards"));
    expect(within(board).getByRole("status")).toBe(status);
    expect(status).toHaveTextContent("This board changed before your edit. Try again.");
  });
});

describe("Kanban fence write-back", () => {
  it("moves a card through its menu and hands over the whole note with only the fence lines changed", async () => {
    const onRewriteNote = vi.fn();
    const { note } = await renderNote(NOTE, { onRewriteNote });
    const board = await note.findByRole("region", { name: "Kanban board" });

    fireEvent.click(within(board).getByRole("button", { name: "Actions for Two" }));
    // The menu's aria-labelledby id lives in the editor's shadow root, out of reach of its name.
    const menu = await screen.findByRole("menu");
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
    const { note } = await renderNote(NOTE, { onRewriteNote });
    const board = await note.findByRole("region", { name: "Kanban board" });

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

  it("edits only its own fence when a note holds two boards", async () => {
    const text =
      "```kanban\n## A\n- one\n## B\n```\n\nBetween\n\n```kanban\n## A\n- one\n## B\n```\n";
    const onRewriteNote = vi.fn();
    const { note } = await renderNote(text, { onRewriteNote });
    await note.findByRole("region", { name: "Kanban board" });
    const second = note.getByRole("region", { name: "Kanban board 2" });

    await moveVia(second, "one", "B");
    expect(onRewriteNote).toHaveBeenLastCalledWith(
      "```kanban\n## A\n- one\n## B\n```\n\nBetween\n\n```kanban\n## A\n## B\n- one\n```\n",
    );
  });

  it("disables the card menus and add buttons in read-only mode", async () => {
    const { note } = await renderNote(NOTE);
    const board = await note.findByRole("region", { name: "Kanban board" });
    expect(within(board).getByRole("button", { name: "Actions for One" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(within(board).getByRole("button", { name: "Add card to Todo" })).toBeDisabled();
    expect(within(board).getByRole("button", { name: "Add card to Done" })).toBeDisabled();
  });

  it("keeps clicks on board controls and menu items from reaching a surrounding click-to-edit", async () => {
    const onContainerClick = vi.fn();
    const { note } = await renderNote(NOTE, {
      onRewriteNote: vi.fn(),
      wrapper: clickWrapper(onContainerClick),
    });
    const board = await note.findByRole("region", { name: "Kanban board" });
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
    const { note } = await renderNote(BOARD, { onRewriteNote });
    const board = await note.findByRole("region", { name: "Kanban board" });

    drop(cardOf(board, "One"), within(cardOf(board, "Four")).getByText("Four"));
    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(onRewriteNote).toHaveBeenCalledWith(
      "```kanban\n## Todo\n- Two\n- Three\n\n## Doing\n- One\n- Four\n```\n",
    );
  });

  it("dropping on a column's empty area appends there and keeps CRLF and every other byte", async () => {
    const onRewriteNote = vi.fn();
    const { note } = await renderNote(NOTE, { onRewriteNote });
    const board = await note.findByRole("region", { name: "Kanban board" });

    drop(cardOf(board, "One"), within(board).getByText("No cards"));
    expect(onRewriteNote).toHaveBeenCalledWith(
      "﻿---\r\ntitle: Board\r\n---\r\n- [ ] task\r\n\r\n```js\r\nlet a = 1;\r\n```\r\n\r\n" +
        "```kanban\r\n## Todo\r\n- Two\r\n\r\n## Done\r\n- One\r\n```\r\n\r\nAfter  \r\n",
    );
  });

  it("reorders within a column: before a card, or at the end of the column", async () => {
    const onRewriteNote = vi.fn();
    const { note } = await renderNote(BOARD, { onRewriteNote });
    let board = await note.findByRole("region", { name: "Kanban board" });

    drop(cardOf(board, "Three"), cardOf(board, "One"));
    expect(onRewriteNote).toHaveBeenLastCalledWith(
      "```kanban\n## Todo\n- Three\n- One\n- Two\n\n## Doing\n- Four\n```\n",
    );

    board = await note.findByRole("region", { name: "Kanban board" });
    drop(cardOf(board, "One"), within(board).getByText("Todo"));
    expect(onRewriteNote).toHaveBeenCalledTimes(2);
    expect(onRewriteNote).toHaveBeenLastCalledWith(
      "```kanban\n## Todo\n- Three\n- Two\n- One\n\n## Doing\n- Four\n```\n",
    );
  });

  it("shows the dragged card and a drop indicator, positioned only through CSSOM, and clears them after the drop", async () => {
    const { note, shadow } = await renderNote(BOARD, { onRewriteNote: vi.fn() });
    const board = await note.findByRole("region", { name: "Kanban board" });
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
      shadow.querySelector(".kanban-card-dragging, .kanban-drop-before, .kanban-drop-end"),
    ).toBeNull();
    expect(board.querySelector("[style]")).toBeNull();
  });

  it("cancels with no write on Escape, pointercancel, or a drop outside any column", async () => {
    const onRewriteNote = vi.fn();
    const { note, shadow } = await renderNote(BOARD, { onRewriteNote });
    const board = await note.findByRole("region", { name: "Kanban board" });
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
      shadow.querySelector(".kanban-card-dragging, .kanban-drop-before, .kanban-drop-end"),
    ).toBeNull();
    expect(board.querySelector("[style]")).toBeNull();
  });

  it("does not drag in read-only mode", async () => {
    const { note } = await renderNote(BOARD);
    const board = await note.findByRole("region", { name: "Kanban board" });
    const one = cardOf(board, "One");

    pointerDown(one);
    pointerMove(cardOf(board, "Four"));
    expect(one).not.toHaveClass("kanban-card-dragging");
    expect(cardOf(board, "Four")).not.toHaveClass("kanban-drop-before");
    pointerUp(cardOf(board, "Four"));
    expect(board.querySelector("[style]")).toBeNull();
  });

  it("ignores touch pointers, so the menu stays the touch path", async () => {
    const onRewriteNote = vi.fn();
    const { note } = await renderNote(BOARD, { onRewriteNote });
    const board = await note.findByRole("region", { name: "Kanban board" });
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
    const Clicks = clickWrapper(onContainerClick);
    const { note } = await renderNote("```kanban\n## Todo\n- See [[Plan]]\n- Two\n## Done\n```\n", {
      onRewriteNote,
      wrapper: ({ children }) => (
        <PkmContext.Provider value={pkm}>
          <Clicks>{children}</Clicks>
        </PkmContext.Provider>
      ),
    });
    const board = await note.findByRole("region", { name: "Kanban board" });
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
    const { note } = await renderNote(BOARD, {
      onRewriteNote: vi.fn(),
      wrapper: clickWrapper(onContainerClick),
    });
    const board = await note.findByRole("region", { name: "Kanban board" });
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
    const { note } = await renderNote(BOARD, {
      onRewriteNote: vi.fn(),
      wrapper: clickWrapper(onContainerClick),
    });
    const board = await note.findByRole("region", { name: "Kanban board" });
    drop(cardOf(board, "One"), cardOf(board, "Four"));
    fireEvent.click(board);
    expect(onContainerClick).not.toHaveBeenCalled();
  });

  it("commits nothing for pointer moves that keep the same drop target", async () => {
    let commits = 0;
    const { note } = await renderNote(BOARD, {
      onRewriteNote: vi.fn(),
      wrapper: ({ children }) => (
        <Profiler id="board" onRender={() => (commits += 1)}>
          {children}
        </Profiler>
      ),
    });
    const board = await note.findByRole("region", { name: "Kanban board" });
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
    const { note } = await renderNote(BOARD, { onRewriteNote: vi.fn() });
    const board = await note.findByRole("region", { name: "Kanban board" });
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
    const { note, unmount } = await renderNote(BOARD, { onRewriteNote });
    const board = await note.findByRole("region", { name: "Kanban board" });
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

  it("applies a drag to its fence when a remote edit above moved it", async () => {
    const onRewriteNote = vi.fn();
    const { note, setText } = await renderNote(BEFORE, { onRewriteNote });
    let board = await note.findByRole("region", { name: "Kanban board" });
    pointerDown(cardOf(board, "One"));
    pointerMove(cardOf(board, "Four"));

    setText(EDITED_ABOVE);
    board = await note.findByRole("region", { name: "Kanban board" });
    pointerUp(cardOf(board, "Four"));

    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(onRewriteNote).toHaveBeenCalledWith(
      "Intro edited remotely\n\n```kanban\n## Todo\n## Doing\n- One\n- Four\n```\n",
    );
  });

  it("drops a drag whose fence content changed under a remote edit and shows the stale notice", async () => {
    const onRewriteNote = vi.fn();
    const { note, setText } = await renderNote(BEFORE, { onRewriteNote });
    let board = await note.findByRole("region", { name: "Kanban board" });
    pointerDown(cardOf(board, "One"));
    pointerMove(cardOf(board, "Four"));

    const edited = "Intro\n\n```kanban\n## Todo\n- One\n## Doing\n- Four\n- Five\n```\n";
    setText(edited);
    board = await note.findByRole("region", { name: "Kanban board" });
    pointerUp(cardOf(board, "Four"));

    expect(onRewriteNote).not.toHaveBeenCalled();
    expect(within(board).getByRole("status")).toHaveTextContent(
      "This board changed before your edit. Try again.",
    );

    // The notice clears once the source moves on again.
    setText(BEFORE);
    board = await note.findByRole("region", { name: "Kanban board" });
    expect(within(board).getByRole("status", { hidden: true })).toBeEmptyDOMElement();
  });

  it("applies a drag to the current note when the remote edit left its fence in place", async () => {
    const onRewriteNote = vi.fn();
    const { note, setText } = await renderNote(BEFORE, { onRewriteNote });
    let board = await note.findByRole("region", { name: "Kanban board" });
    pointerDown(cardOf(board, "One"));
    pointerMove(cardOf(board, "Four"));

    setText(EDITED_BELOW);
    board = await note.findByRole("region", { name: "Kanban board" });
    pointerUp(cardOf(board, "Four"));

    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(onRewriteNote).toHaveBeenCalledWith(
      "Intro\n\n```kanban\n## Todo\n## Doing\n- One\n- Four\n```\nOutro added remotely\n",
    );
  });

  it("moves through a menu opened before a remote edit without losing that edit", async () => {
    const onRewriteNote = vi.fn();
    const { note, setText } = await renderNote(BEFORE, { onRewriteNote });
    const board = await note.findByRole("region", { name: "Kanban board" });
    fireEvent.click(within(board).getByRole("button", { name: "Actions for One" }));
    await screen.findByRole("menuitem", { name: "Doing" });

    setText(EDITED_ABOVE);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Doing" }));

    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(onRewriteNote).toHaveBeenCalledWith(
      "Intro edited remotely\n\n```kanban\n## Todo\n## Doing\n- Four\n- One\n```\n",
    );
  });

  it("adds through an input opened before a remote edit without losing that edit", async () => {
    const onRewriteNote = vi.fn();
    const { note, setText } = await renderNote(BEFORE, { onRewriteNote });
    let board = await note.findByRole("region", { name: "Kanban board" });
    fireEvent.click(within(board).getByRole("button", { name: "Add card to Todo" }));
    fireEvent.change(within(board).getByRole("textbox", { name: "New card in Todo" }), {
      target: { value: "Two" },
    });

    setText(EDITED_ABOVE);
    board = await note.findByRole("region", { name: "Kanban board" });
    fireEvent.keyDown(within(board).getByRole("textbox", { name: "New card in Todo" }), {
      key: "Enter",
    });

    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(onRewriteNote).toHaveBeenCalledWith(
      "Intro edited remotely\n\n```kanban\n## Todo\n- One\n- Two\n## Doing\n- Four\n```\n",
    );
  });
});

describe("Kanban focus after a move", () => {
  it("returns focus to the moved card's actions button after a keyboard menu move", async () => {
    const { note, shadow } = await renderNote(
      "```kanban\n## Todo\n- One\n- Two\n## Done\n- Three\n```\n",
      { onRewriteNote: vi.fn() },
    );
    let board = await note.findByRole("region", { name: "Kanban board" });
    const trigger = within(board).getByRole("button", { name: "Actions for One" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const item = await screen.findByRole("menuitem", { name: "Done" });
    // Without showPopover in jsdom the menu renders in document.body, outside the shadow root.
    await waitFor(() => expect(document.activeElement).toBe(item));
    fireEvent.keyDown(item, { key: "Enter" });

    board = await note.findByRole("region", { name: "Kanban board" });
    const done = within(board).getByRole("region", { name: "Done" });
    expect(
      within(done)
        .getAllByRole("listitem")
        .map((card) => card.textContent),
    ).toEqual(["Three", "One"]);
    await waitFor(() =>
      expect(shadow.activeElement).toBe(
        within(done).getByRole("button", { name: "Actions for One" }),
      ),
    );
  });

  it("returns focus to the column's Add card button after Enter adds a card or Escape cancels", async () => {
    const { note, shadow } = await renderNote(BOARD, { onRewriteNote: vi.fn() });
    let board = await note.findByRole("region", { name: "Kanban board" });
    addVia(board, "Doing", "Five");
    board = await note.findByRole("region", { name: "Kanban board" });
    expect(within(board).getByText("Five")).toBeInTheDocument();
    await waitFor(() =>
      expect(shadow.activeElement).toBe(
        within(board).getByRole("button", { name: "Add card to Doing" }),
      ),
    );

    fireEvent.click(within(board).getByRole("button", { name: "Add card to Todo" }));
    const input = within(board).getByRole("textbox", { name: "New card in Todo" });
    expect(shadow.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() =>
      expect(shadow.activeElement).toBe(
        within(board).getByRole("button", { name: "Add card to Todo" }),
      ),
    );
  });

  it("focuses the moved card's actions button after a drop", async () => {
    const { note, shadow } = await renderNote(BOARD, { onRewriteNote: vi.fn() });
    let board = await note.findByRole("region", { name: "Kanban board" });
    drop(cardOf(board, "One"), cardOf(board, "Four"));
    board = await note.findByRole("region", { name: "Kanban board" });
    await waitFor(() =>
      expect(shadow.activeElement).toBe(
        within(board).getByRole("button", { name: "Actions for One" }),
      ),
    );
  });
});
