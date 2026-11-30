import { describe, expect, it } from "vite-plus/test";
import { canMoveBoardCard, moveBoardCard } from "./queryBoardMove";

describe("moveBoardCard", () => {
  it("sets an existing scalar in place, keeping every other byte (CRLF, BOM, spacing)", () => {
    const text = "\uFEFF---\r\ntitle: X\r\nstatus:   todo\r\n# note\r\n---\r\n\r\nBody  \r\n";
    expect(moveBoardCard(text, "status", "value:todo", "In progress")).toBe(
      "\uFEFF---\r\ntitle: X\r\nstatus:   In progress\r\n# note\r\n---\r\n\r\nBody  \r\n",
    );
  });

  it("matches the field and the rendered value case-insensitively", () => {
    expect(moveBoardCard("---\nStatus: TODO\n---\n", "status", "value:todo", "Done")).toBe(
      "---\nStatus: Done\n---\n",
    );
  });

  it("quotes the written value when YAML needs it", () => {
    expect(moveBoardCard("---\nstatus: todo\n---\n", "status", "value:todo", "Doing: now")).toBe(
      '---\nstatus: "Doing: now"\n---\n',
    );
    expect(moveBoardCard("---\nstatus: todo\n---\n", "status", "value:todo", "true")).toBe(
      '---\nstatus: "true"\n---\n',
    );
  });

  it("keeps the list style of a one-item list", () => {
    expect(moveBoardCard("---\nstatus: [todo]\n---\n", "status", "value:todo", "Doing")).toBe(
      "---\nstatus: [Doing]\n---\n",
    );
    expect(
      moveBoardCard("---\nstatus:\n    - todo\nnext: 1\n---\n", "status", "value:todo", "Doing"),
    ).toBe("---\nstatus:\n    - Doing\nnext: 1\n---\n");
  });

  it("adds the property when the card comes from the No <field> column", () => {
    expect(moveBoardCard("---\ntitle: X\n---\n\n# Body\n", "status", "none", "Doing")).toBe(
      "---\ntitle: X\nstatus: Doing\n---\n\n# Body\n",
    );
    expect(moveBoardCard("# Body\n", "status", "none", "Doing")).toBe(
      "---\nstatus: Doing\n---\n\n# Body\n",
    );
  });

  it("sets an empty or null property from the No <field> column instead of adding a second key", () => {
    expect(moveBoardCard("---\nstatus:\ntitle: X\n---\n", "status", "none", "Doing")).toBe(
      "---\nstatus: Doing\ntitle: X\n---\n",
    );
    expect(moveBoardCard("---\nstatus: null\n---\n", "status", "none", "Doing")).toBe(
      "---\nstatus: Doing\n---\n",
    );
  });

  it("writes nothing when the field changed since render (stale card)", () => {
    expect(moveBoardCard("---\nstatus: done\n---\n", "status", "value:todo", "Doing")).toBeNull();
    expect(moveBoardCard("---\nstatus: todo\n---\n", "status", "none", "Doing")).toBeNull();
    expect(moveBoardCard("# Body\n", "status", "value:todo", "Doing")).toBeNull();
    expect(
      moveBoardCard("---\nstatus: [todo, done]\n---\n", "status", "value:todo", "Doing"),
    ).toBeNull();
  });

  it("writes nothing for a complex property or keys differing only by case", () => {
    expect(
      moveBoardCard("---\nstatus: todo\nStatus: todo\n---\n", "status", "value:todo", "Doing"),
    ).toBeNull();
    expect(
      moveBoardCard("---\nstatus: |\n  todo\n---\n", "status", "value:todo", "Doing"),
    ).toBeNull();
  });
});

describe("canMoveBoardCard", () => {
  it("allows a scalar, a simple list, an absent property and a note without frontmatter", () => {
    expect(canMoveBoardCard("---\nstatus: todo\n---\n", "status")).toBe(true);
    expect(canMoveBoardCard("---\nstatus: [todo]\n---\n", "status")).toBe(true);
    expect(canMoveBoardCard("---\ntitle: X\n---\n", "status")).toBe(true);
    expect(canMoveBoardCard("# Body\n", "status")).toBe(true);
  });

  it("refuses a complex property and two keys differing only by case", () => {
    expect(canMoveBoardCard("---\nstatus: {a: 1}\n---\n", "status")).toBe(false);
    expect(canMoveBoardCard("---\nstatus: |\n  todo\n---\n", "status")).toBe(false);
    expect(canMoveBoardCard("---\nStatus: todo\nstatus: done\n---\n", "STATUS")).toBe(false);
  });
});
