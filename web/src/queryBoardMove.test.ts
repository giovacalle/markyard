import { describe, expect, it } from "vite-plus/test";
import { canMoveBoardCard, moveBoardCard } from "./queryBoardMove";

const moved = (text: string) => ({ kind: "moved", text });

describe("moveBoardCard", () => {
  it("sets an existing scalar in place, keeping every other byte (CRLF, BOM, spacing)", () => {
    const text = "\uFEFF---\r\ntitle: X\r\nstatus:   todo\r\n# note\r\n---\r\n\r\nBody  \r\n";
    expect(moveBoardCard(text, "status", "value:todo", "In progress")).toEqual(
      moved("\uFEFF---\r\ntitle: X\r\nstatus:   In progress\r\n# note\r\n---\r\n\r\nBody  \r\n"),
    );
  });

  it("reads a value past its inline comment and keeps the comment byte-exactly", () => {
    expect(
      moveBoardCard("---\nstatus: todo  # c\n---\n", "status", "value:todo", "In progress"),
    ).toEqual(moved("---\nstatus: In progress  # c\n---\n"));
  });

  it("matches the field and the rendered value case-insensitively", () => {
    expect(moveBoardCard("---\nStatus: TODO\n---\n", "status", "value:todo", "Done")).toEqual(
      moved("---\nStatus: Done\n---\n"),
    );
  });

  it("quotes the written value when YAML needs it", () => {
    expect(moveBoardCard("---\nstatus: todo\n---\n", "status", "value:todo", "Doing: now")).toEqual(
      moved('---\nstatus: "Doing: now"\n---\n'),
    );
    expect(moveBoardCard("---\nstatus: todo\n---\n", "status", "value:todo", "true")).toEqual(
      moved('---\nstatus: "true"\n---\n'),
    );
  });

  it("keeps the list style of a one-item list", () => {
    expect(moveBoardCard("---\nstatus: [todo]\n---\n", "status", "value:todo", "Doing")).toEqual(
      moved("---\nstatus: [Doing]\n---\n"),
    );
    expect(
      moveBoardCard("---\nstatus:\n    - todo\nnext: 1\n---\n", "status", "value:todo", "Doing"),
    ).toEqual(moved("---\nstatus:\n    - Doing\nnext: 1\n---\n"));
  });

  it("reads an indentless block list (PyYAML's default style) as a list and keeps its style", () => {
    const text = "---\nstatus:\n- todo\nnext: 1\n---\n";
    expect(moveBoardCard(text, "status", "value:todo", "In progress")).toEqual(
      moved("---\nstatus:\n- In progress\nnext: 1\n---\n"),
    );
    // It is not an empty field: a card rendered under "No status" is stale, and nothing is added.
    expect(moveBoardCard(text, "status", "none", "In progress")).toEqual({ kind: "stale" });
  });

  it("adds the property when the card comes from the No <field> column", () => {
    expect(moveBoardCard("---\ntitle: X\n---\n\n# Body\n", "status", "none", "Doing")).toEqual(
      moved("---\ntitle: X\nstatus: Doing\n---\n\n# Body\n"),
    );
    expect(moveBoardCard("# Body\n", "status", "none", "Doing")).toEqual(
      moved("---\nstatus: Doing\n---\n\n# Body\n"),
    );
  });

  it("sets an empty or null property from the No <field> column instead of adding a second key", () => {
    expect(moveBoardCard("---\nstatus:\ntitle: X\n---\n", "status", "none", "Doing")).toEqual(
      moved("---\nstatus: Doing\ntitle: X\n---\n"),
    );
    expect(moveBoardCard("---\nstatus: null\n---\n", "status", "none", "Doing")).toEqual(
      moved("---\nstatus: Doing\n---\n"),
    );
  });

  it("writes nothing for a card whose field changed since render (stale card)", () => {
    const stale = { kind: "stale" };
    expect(moveBoardCard("---\nstatus: done\n---\n", "status", "value:todo", "Doing")).toEqual(
      stale,
    );
    expect(moveBoardCard("---\nstatus: todo\n---\n", "status", "none", "Doing")).toEqual(stale);
    expect(moveBoardCard("# Body\n", "status", "value:todo", "Doing")).toEqual(stale);
    expect(
      moveBoardCard("---\nstatus: [todo, done]\n---\n", "status", "value:todo", "Doing"),
    ).toEqual(stale);
  });

  it("writes nothing for a complex property or keys differing only by case (unwritable)", () => {
    const unwritable = { kind: "unwritable" };
    expect(
      moveBoardCard("---\nstatus: todo\nStatus: todo\n---\n", "status", "value:todo", "Doing"),
    ).toEqual(unwritable);
    expect(moveBoardCard("---\nstatus: |\n  todo\n---\n", "status", "value:todo", "Doing")).toEqual(
      unwritable,
    );
  });

  it("writes nothing when the write would leave the note as it is (unchanged)", () => {
    // A tag key drops the leading `#`, so the "#x" column writes the same `x` back.
    expect(moveBoardCard("---\ntag: x\n---\n", "tag", "value:x", "#x")).toEqual({
      kind: "unchanged",
    });
  });
});

describe("canMoveBoardCard", () => {
  it("allows a scalar, a simple list, an absent property and a note without frontmatter", () => {
    expect(canMoveBoardCard("---\nstatus: todo\n---\n", "status")).toBe(true);
    expect(canMoveBoardCard("---\nstatus: [todo]\n---\n", "status")).toBe(true);
    expect(canMoveBoardCard("---\nstatus:\n- todo\n---\n", "status")).toBe(true);
    expect(canMoveBoardCard("---\ntitle: X\n---\n", "status")).toBe(true);
    expect(canMoveBoardCard("# Body\n", "status")).toBe(true);
  });

  it("refuses a complex property and two keys differing only by case", () => {
    expect(canMoveBoardCard("---\nstatus: {a: 1}\n---\n", "status")).toBe(false);
    expect(canMoveBoardCard("---\nstatus: |\n  todo\n---\n", "status")).toBe(false);
    expect(canMoveBoardCard("---\nStatus: todo\nstatus: done\n---\n", "STATUS")).toBe(false);
    // Items under a key that already has a value are not YAML the board can rewrite.
    expect(canMoveBoardCard("---\nstatus: todo\n- done\n---\n", "status")).toBe(false);
  });
});
