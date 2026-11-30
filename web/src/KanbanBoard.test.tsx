import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { KanbanBoard, type KanbanBoardColumn } from "./components/KanbanBoard";

const MOUSE = { pointerId: 1, pointerType: "mouse", button: 0, isPrimary: true };

function drop(card: Element, target: Element) {
  fireEvent.pointerDown(card, { ...MOUSE, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(target, { ...MOUSE, clientX: 40, clientY: 70 });
  fireEvent.pointerUp(target, { ...MOUSE, clientX: 40, clientY: 70 });
}

const COLUMNS: KanbanBoardColumn[] = [
  {
    id: "todo",
    title: "Todo",
    cards: [
      { id: "a", text: "A", done: false },
      { id: "b", text: "B", done: false },
    ],
  },
  { id: "doing", title: "Doing", cards: [{ id: "c", text: "C", done: false }] },
];

function card(board: HTMLElement, id: string): HTMLElement {
  const element = board.querySelector<HTMLElement>(`[data-kanban-card="${id}"]`);
  if (element === null) throw new Error(`no card ${id}`);
  return element;
}

describe("KanbanBoard slots for other data sources", () => {
  it("renders a card's content and subtitle in place of its text, naming its actions by them", () => {
    render(
      <KanbanBoard
        label="Board"
        addCards={false}
        columns={[
          {
            id: "col",
            title: "Col",
            cards: [
              {
                id: "x",
                text: "ignored *markdown*",
                done: false,
                content: <a href="/x">Note X</a>,
                subtitle: "Projects/Work",
              },
            ],
          },
        ]}
      />,
    );
    const board = screen.getByRole("region", { name: "Board" });
    const item = card(board, "x");
    expect(within(item).getByRole("link", { name: "Note X" })).toBeInTheDocument();
    expect(within(item).getByText("Projects/Work")).toHaveClass("kanban-card-subtitle");
    expect(item).not.toHaveTextContent("ignored");
    expect(within(item).getByRole("button", { name: "Actions for Note X" })).toBeDisabled();
  });

  it("renders a card's fields as a description list, keeping its actions named by its text", () => {
    render(
      <KanbanBoard
        label="Board"
        addCards={false}
        columns={[
          {
            id: "col",
            title: "Col",
            cards: [
              {
                id: "x",
                text: "X",
                done: false,
                fields: [
                  { label: "Priority", value: "high" },
                  { label: "Owner", value: <em>Ann</em> },
                ],
              },
              { id: "y", text: "Y", done: false, fields: [] },
            ],
          },
        ]}
      />,
    );
    const board = screen.getByRole("region", { name: "Board" });
    const list = card(board, "x").querySelector("dl.kanban-card-fields");
    if (list === null) throw new Error("no field list");
    expect(Array.from(list.querySelectorAll("dt"), (term) => term.textContent)).toEqual([
      "Priority",
      "Owner",
    ]);
    expect(Array.from(list.querySelectorAll("dd"), (value) => value.textContent)).toEqual([
      "high",
      "Ann",
    ]);
    expect(within(board).getByRole("button", { name: "Actions for X" })).toBeInTheDocument();
    expect(card(board, "y").querySelector("dl")).toBeNull();
  });

  it("leaves out the Add card buttons with addCards={false}", () => {
    render(<KanbanBoard columns={COLUMNS} addCards={false} />);
    expect(screen.queryByRole("button", { name: /Add card/ })).toBeNull();
  });

  it("keeps the disabled Add card buttons by default", () => {
    render(<KanbanBoard columns={COLUMNS} />);
    expect(screen.getAllByRole("button", { name: /Add card/ })).toHaveLength(2);
  });

  it("with reorder={false}, a drop targets a column only: no index, no drop on its own column", () => {
    const onMoveCard = vi.fn(() => true);
    render(<KanbanBoard columns={COLUMNS} onMoveCard={onMoveCard} reorder={false} />);
    const board = screen.getByRole("region", { name: "Kanban board" });

    // Over a card of another column: no before-card indicator, the column is the target.
    fireEvent.pointerDown(card(board, "a"), { ...MOUSE, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(card(board, "c"), { ...MOUSE, clientX: 40, clientY: 70 });
    expect(board.querySelector(".kanban-drop-before")).toBeNull();
    expect(within(board).getByRole("region", { name: "Doing" })).toHaveClass("kanban-drop-end");
    fireEvent.pointerUp(card(board, "c"), { ...MOUSE, clientX: 40, clientY: 70 });
    expect(onMoveCard).toHaveBeenCalledTimes(1);
    expect(onMoveCard).toHaveBeenLastCalledWith("a", "doing");

    // Within its own column: nothing to do.
    drop(card(board, "b"), card(board, "a"));
    drop(card(board, "b"), within(board).getByText("Todo"));
    expect(onMoveCard).toHaveBeenCalledTimes(1);
  });

  const SOURCE_ONLY: KanbanBoardColumn[] = [
    { id: "inbox", title: "Inbox", accepts: false, cards: [{ id: "a", text: "A", done: false }] },
    {
      id: "todo",
      title: "Todo",
      cards: [
        { id: "b", text: "B", done: false },
        { id: "pinned", text: "Pinned", done: false, movable: false },
      ],
    },
    { id: "doing", title: "Doing", cards: [] },
  ];

  it("offers no move into a column that does not accept cards, by menu or by drop", async () => {
    const onMoveCard = vi.fn(() => true);
    render(<KanbanBoard columns={SOURCE_ONLY} onMoveCard={onMoveCard} reorder={false} />);
    const board = screen.getByRole("region", { name: "Kanban board" });

    fireEvent.click(within(board).getByRole("button", { name: "Actions for B" }));
    const menu = await screen.findByRole("menu", { name: "Actions for B" });
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Doing"]);

    fireEvent.pointerDown(card(board, "b"), { ...MOUSE, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(card(board, "a"), { ...MOUSE, clientX: 40, clientY: 70 });
    expect(within(board).getByRole("region", { name: "Inbox" })).not.toHaveClass("kanban-drop-end");
    fireEvent.pointerUp(card(board, "a"), { ...MOUSE, clientX: 40, clientY: 70 });
    expect(onMoveCard).not.toHaveBeenCalled();

    // Its own cards still move out of it.
    drop(card(board, "a"), within(board).getByText("Doing"));
    expect(onMoveCard).toHaveBeenLastCalledWith("a", "doing");
  });

  it("keeps a card with movable: false in place: disabled actions and no drag", () => {
    const onMoveCard = vi.fn(() => true);
    render(<KanbanBoard columns={SOURCE_ONLY} onMoveCard={onMoveCard} reorder={false} />);
    const board = screen.getByRole("region", { name: "Kanban board" });

    expect(within(board).getByRole("button", { name: "Actions for Pinned" })).toBeDisabled();
    expect(card(board, "pinned")).not.toHaveClass("kanban-card-movable");
    expect(card(board, "b")).toHaveClass("kanban-card-movable");
    fireEvent.pointerDown(card(board, "pinned"), { ...MOUSE, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(within(board).getByText("Doing"), { ...MOUSE, clientX: 40, clientY: 70 });
    expect(board).not.toHaveClass("kanban-board-dragging");
    fireEvent.pointerUp(within(board).getByText("Doing"), { ...MOUSE, clientX: 40, clientY: 70 });
    expect(onMoveCard).not.toHaveBeenCalled();
  });

  it("with drag={false}, cards move through their menu only", async () => {
    const onMoveCard = vi.fn(() => true);
    render(<KanbanBoard columns={COLUMNS} onMoveCard={onMoveCard} reorder={false} drag={false} />);
    const board = screen.getByRole("region", { name: "Kanban board" });

    expect(card(board, "a")).not.toHaveClass("kanban-card-movable");
    fireEvent.pointerDown(card(board, "a"), { ...MOUSE, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(within(board).getByText("Doing"), { ...MOUSE, clientX: 40, clientY: 70 });
    expect(board).not.toHaveClass("kanban-board-dragging");
    fireEvent.pointerUp(within(board).getByText("Doing"), { ...MOUSE, clientX: 40, clientY: 70 });
    expect(onMoveCard).not.toHaveBeenCalled();

    fireEvent.click(within(board).getByRole("button", { name: "Actions for A" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Doing" }));
    expect(onMoveCard).toHaveBeenCalledWith("a", "doing");
  });
});
