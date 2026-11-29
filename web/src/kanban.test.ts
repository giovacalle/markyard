import { describe, expect, it } from "vite-plus/test";
import { parseKanban } from "./kanban";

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
          title: "Todo",
          cards: [
            { line: 3, text: "Write the spec", done: false },
            { line: 4, text: "Review [[Plan]]", done: false },
          ],
        },
        { title: "Doing", cards: [{ line: 7, text: "Ship *it*", done: false }] },
      ],
    });
  });

  it("keeps empty columns, including one followed directly by the next heading", () => {
    expect(parseKanban("## Todo\n## Doing\n- Card\n## Done\n")).toEqual({
      ok: true,
      columns: [
        { title: "Todo", cards: [] },
        { title: "Doing", cards: [{ line: 2, text: "Card", done: false }] },
        { title: "Done", cards: [] },
      ],
    });
  });

  it("splits CRLF lines without leaking carriage returns into titles or cards", () => {
    expect(parseKanban("Intro\r\n\r\n## Todo\r\n- One\r\n- Two\r\n")).toEqual({
      ok: true,
      columns: [
        {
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

  it("parses two boards independently of each other", () => {
    const first = parseKanban("## A\n- one");
    const second = parseKanban("## B\n- two\n## C");
    expect(first).toEqual({
      ok: true,
      columns: [{ title: "A", cards: [{ line: 1, text: "one", done: false }] }],
    });
    expect(second).toEqual({
      ok: true,
      columns: [
        { title: "B", cards: [{ line: 1, text: "two", done: false }] },
        { title: "C", cards: [] },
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
