import { describe, expect, it } from "vite-plus/test";
import { addCard, moveCard, parseKanban } from "./kanban";

describe("parseKanban", () => {
  it("parses ## headings into columns and top-level list items into cards, keeping preamble text out of the columns", () => {
    const source = [
      "Sprint board, notes for later.",
      "",
      "## Todo",
      "- Write the spec",
      "- Review [[Plan]]",
      "",
      "## Doing",
      "* Ship *it*",
    ].join("\n");

    expect(parseKanban(source)).toEqual({
      ok: true,
      columns: [
        {
          line: 2,
          title: "Todo",
          cards: [
            { line: 3, text: "Write the spec", done: false },
            { line: 4, text: "Review [[Plan]]", done: false },
          ],
        },
        { line: 6, title: "Doing", cards: [{ line: 7, text: "Ship *it*", done: false }] },
      ],
    });
  });

  it("keeps empty columns, including one followed directly by the next heading", () => {
    expect(parseKanban("## Todo\n## Doing\n- Card\n## Done\n")).toEqual({
      ok: true,
      columns: [
        { line: 0, title: "Todo", cards: [] },
        { line: 1, title: "Doing", cards: [{ line: 2, text: "Card", done: false }] },
        { line: 3, title: "Done", cards: [] },
      ],
    });
  });

  it("splits CRLF lines without leaking carriage returns into titles or cards", () => {
    expect(parseKanban("Intro\r\n\r\n## Todo\r\n- One\r\n- Two\r\n")).toEqual({
      ok: true,
      columns: [
        {
          line: 2,
          title: "Todo",
          cards: [
            { line: 3, text: "One", done: false },
            { line: 4, text: "Two", done: false },
          ],
        },
      ],
    });
  });

  it("reads checkbox cards with every bullet marker and marks checked ones done", () => {
    expect(parseKanban("## Todo\n- [ ] Open\n* [x] Closed\n+ [X] Also closed\n+ Plain")).toEqual({
      ok: true,
      columns: [
        {
          line: 0,
          title: "Todo",
          cards: [
            { line: 1, text: "Open", done: false },
            { line: 2, text: "Closed", done: true },
            { line: 3, text: "Also closed", done: true },
            { line: 4, text: "Plain", done: false },
          ],
        },
      ],
    });
  });

  it("reads an empty checkbox card as an empty card, with or without trailing spaces", () => {
    expect(parseKanban("## Todo\n- [ ]\n- [x]\n- [ ] \n- [x] ")).toEqual({
      ok: true,
      columns: [
        {
          line: 0,
          title: "Todo",
          cards: [
            { line: 1, text: "", done: false },
            { line: 2, text: "", done: true },
            { line: 3, text: "", done: false },
            { line: 4, text: "", done: true },
          ],
        },
      ],
    });
  });

  it("parses two boards independently of each other", () => {
    const first = parseKanban("## A\n- one");
    const second = parseKanban("## B\n- two\n## C");
    expect(first).toEqual({
      ok: true,
      columns: [{ line: 0, title: "A", cards: [{ line: 1, text: "one", done: false }] }],
    });
    expect(second).toEqual({
      ok: true,
      columns: [
        { line: 0, title: "B", cards: [{ line: 1, text: "two", done: false }] },
        { line: 2, title: "C", cards: [] },
      ],
    });
  });

  it("rejects a block with no ## column", () => {
    expect(parseKanban("Just text\n- a card with no column")).toEqual({
      ok: false,
      error: 'A kanban block needs at least one "## Column" heading.',
    });
    expect(parseKanban("")).toEqual({
      ok: false,
      error: 'A kanban block needs at least one "## Column" heading.',
    });
  });

  it("rejects a non-blank line under a column that is not a top-level card", () => {
    expect(parseKanban("## Todo\n- Card\n  continued")).toEqual({
      ok: false,
      error: 'Line 3 is not a card: every line under a column must be a "- " list item.',
    });
    expect(parseKanban("## Todo\nloose text")).toEqual({
      ok: false,
      error: 'Line 2 is not a card: every line under a column must be a "- " list item.',
    });
    expect(parseKanban("## Todo\n1. ordered")).toEqual({
      ok: false,
      error: 'Line 2 is not a card: every line under a column must be a "- " list item.',
    });
  });
});

describe("moveCard", () => {
  const board = "Intro\r\n\r\n## Todo\r\n- One\r\n* Two\r\n\r\n## Done\r\n- Old\r\n";

  it("moveCard moves exactly one card line to the target column and keeps CRLF and every other byte", () => {
    expect(moveCard(board, { line: 4, text: "Two" }, 1)).toBe(
      "Intro\r\n\r\n## Todo\r\n- One\r\n\r\n## Done\r\n- Old\r\n* Two\r\n",
    );
  });

  it("inserts before the card at the target index, counted without the moved card", () => {
    expect(moveCard(board, { line: 3, text: "One" }, 1, 0)).toBe(
      "Intro\r\n\r\n## Todo\r\n* Two\r\n\r\n## Done\r\n- One\r\n- Old\r\n",
    );
    expect(moveCard("## A\n- a\n- b\n- c\n", { line: 1, text: "a" }, 0, 1)).toBe(
      "## A\n- b\n- a\n- c\n",
    );
    expect(moveCard("## A\n- a\n- b\n- c\n", { line: 1, text: "a" }, 0, 2)).toBe(
      "## A\n- b\n- c\n- a\n",
    );
  });

  it("lands directly under the heading of an empty column, and after the last card before blank lines", () => {
    expect(moveCard("## Todo\n- Card\n## Done\n", { line: 1, text: "Card" }, 1)).toBe(
      "## Todo\n## Done\n- Card\n",
    );
    expect(moveCard("## Todo\n- a\n\n\n## Done\n- b\n", { line: 5, text: "b" }, 0)).toBe(
      "## Todo\n- a\n- b\n\n\n## Done\n",
    );
  });

  it("keeps a missing final line break missing", () => {
    expect(moveCard("## A\n## B\n- x", { line: 2, text: "x" }, 0)).toBe("## A\n- x\n## B");
  });

  it("returns null when the card at the snapshot line no longer has the snapshot text", () => {
    expect(moveCard(board, { line: 4, text: "Renamed" }, 1)).toBeNull();
    expect(moveCard(board, { line: 2, text: "Todo" }, 1)).toBeNull();
    expect(moveCard(board, { line: 4, text: "Two" }, 2)).toBeNull();
    expect(moveCard("- no column", { line: 0, text: "no column" }, 0)).toBeNull();
  });
});

describe("addCard", () => {
  it("appends after the column's last card, copying its bullet and an unchecked checkbox", () => {
    expect(addCard("## Todo\n* [x] a\n\n## Done\n", 0, "New")).toBe(
      "## Todo\n* [x] a\n* [ ] New\n\n## Done\n",
    );
  });

  it("adds directly under the heading of an empty column with a plain bullet and trimmed text", () => {
    expect(addCard("## Todo\n+ a\n\n## Done\n\n", 1, "  Ship it  ")).toBe(
      "## Todo\n+ a\n\n## Done\n- Ship it\n\n",
    );
  });

  it("uses the block's line ending and keeps a missing final line break missing", () => {
    expect(addCard("## A\r\n- x\r\n", 0, "y")).toBe("## A\r\n- x\r\n- y\r\n");
    expect(addCard("## A\n- x", 0, "y")).toBe("## A\n- x\n- y");
  });

  it("returns null for blank text, a missing column or an unparsable block", () => {
    expect(addCard("## A\n", 0, "   ")).toBeNull();
    expect(addCard("## A\n", 1, "y")).toBeNull();
    expect(addCard("text only\n", 0, "y")).toBeNull();
  });
});
