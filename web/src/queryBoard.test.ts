import { describe, expect, it } from "vite-plus/test";
import { boardColumns, executeQuery, parseQuery, type QuerySpec } from "./queryEngine";
import type { VaultDocument } from "./vaultDocuments";

function note(id: string, frontmatter: string[] | null, modifiedTime: string, path = ["Work"]) {
  const text =
    frontmatter === null ? "# Body" : ["---", ...frontmatter, "---", "", "# Body"].join("\n");
  const doc: VaultDocument = {
    id,
    name: `${id}.md`,
    path,
    folderId: path.join("/") || "root",
    modifiedTime,
    text,
    revision: `rev-${id}`,
  };
  return doc;
}

function parsed(source: string): QuerySpec {
  const res = parseQuery(source);
  if (!res.ok) throw new Error(res.error);
  return res.query;
}

function board(source: string, docs: readonly VaultDocument[]) {
  const query = parsed(source);
  if (query.view.kind !== "board") throw new Error("not a board view");
  const result = executeQuery(query, docs);
  if (result.type !== "notes") throw new Error("not a notes result");
  return boardColumns(query.view, result.rows).map((column) => ({
    kind: column.kind,
    title: column.title,
    cards: column.rows.map((row) => row.title),
  }));
}

describe("parseQuery board view", () => {
  it("parses board(field) without declared values", () => {
    expect(parsed("view: board(status)").view).toEqual({
      kind: "board",
      field: "status",
      values: [],
      fields: [],
    });
  });

  it("parses declared values, quoted ones included, case-insensitively for the keyword", () => {
    expect(parsed(`view: BOARD( status : todo, doing,"in review", 'won''t, fix' )`).view).toEqual({
      kind: "board",
      field: "status",
      values: ["todo", "doing", "in review", "won't, fix"],
      fields: [],
    });
  });

  it("parses card fields after a semicolon, with table-style aliases", () => {
    expect(parsed("view: board(status; priority, owner as Owner)").view).toEqual({
      kind: "board",
      field: "status",
      values: [],
      fields: [
        { field: "priority", label: "priority" },
        { field: "owner", label: "Owner" },
      ],
    });
  });

  it("parses card fields after declared values; a quoted value may hold a semicolon", () => {
    expect(
      parsed(`view: board(status: todo, "in; review" ;tags, modified AS "Updated, at")`).view,
    ).toEqual({
      kind: "board",
      field: "status",
      values: ["todo", "in; review"],
      fields: [
        { field: "tags", label: "tags" },
        { field: "modified", label: "Updated, at" },
      ],
    });
  });

  it.each([
    ["view: board", /requires a field/],
    ["view: board()", /requires a field/],
    ["view: board(  )", /requires a field/],
    ["view: board(: todo)", /requires a field/],
    ["view: board(status", /missing closing "\)"/],
    ["view: board(status: todo", /missing closing "\)"/],
    ["view: board(status:)", /empty value list/],
    ["view: board(status: )", /empty value list/],
    ["view: board(status: todo,)", /empty value/],
    ["view: board(status: todo,, done)", /empty value/],
    ['view: board(status: "")', /empty value/],
    ["view: board(status: in progress)", /quote values with spaces/],
    ['view: board(status: todo, "unclosed)', /unclosed quote/],
    ["view: board(status: todo, Todo)", /duplicate value "Todo"/],
    ["view: board(status) extra", /trailing content/],
    ["view: board(bad field)", /unexpected/],
    ["view: board(st@tus)", /Invalid board field "st@tus"/],
    ["view: board(status: (todo))", /unexpected "\("/],
    ["view: board(Tags)", /built-in field "Tags"/],
    ["view: board(title)", /built-in field "title"/],
    ["view: board(name)", /built-in field/],
    ["view: board(folder)", /built-in field/],
    ["view: board(path)", /built-in field/],
    ["view: board(modified)", /built-in field/],
    ["type: tasks\nview: board(status)", /requires "type: notes"/],
    ["view: board(status;)", /no card field after ";"/],
    ["view: board(status: todo; )", /no card field after ";"/],
    ["view: board(status:; priority)", /empty value list/],
    ["view: board(status; priority,)", /empty card field in board/],
    ["view: board(status; priority,, owner)", /empty card field in board/],
    ["view: board(status; prio@rity)", /Invalid card field "prio@rity"/],
    ["view: board(status; owner as)", /missing alias after "owner as"/],
    ["view: board(status; owner Owner)", /unexpected token "Owner" after column "owner"/],
    ['view: board(status; owner as "")', /empty alias for column "owner"/],
    ['view: board(status; owner as "Owner)', /unclosed quote in board/],
    ["view: board(status; (owner))", /unexpected "\(" in board/],
    ["view: board(status; owner", /missing closing "\)" in board/],
    ["view: board(status; owner) extra", /trailing content "extra" after board/],
    ["view: board(status; priority, Title)", /"Title" is already shown as the card title/],
    ["view: board(Status; status)", /"status" is already shown as the card's column/],
    ["view: board(status; a; b)", /only one ";" is allowed in board/],
    ["view: board(status;; a)", /only one ";" is allowed in board/],
    ["view: board(status: todo; a;b)", /only one ";" is allowed in board/],
  ])("rejects %j", (source, error) => {
    const res = parseQuery(source);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toMatch(error);
  });

  it("lists board(field) among the valid views in the invalid-view error", () => {
    const res = parseQuery("view: kanban");
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('"board(field)"');
  });
});

describe("boardColumns", () => {
  const docs = [
    note("a", ["status: doing"], "2026-11-05T00:00:00Z"),
    note("b", ["status: Todo"], "2026-11-04T00:00:00Z"),
    note("c", ["status: todo"], "2026-11-06T00:00:00Z"),
    note("d", ["status: Blocked"], "2026-11-03T00:00:00Z"),
    note("e", ["status: [done]"], "2026-11-02T00:00:00Z"),
    note("f", ["status:"], "2026-11-01T00:00:00Z"),
    note("g", null, "2026-11-07T00:00:00Z"),
    note("h", ["status: [todo, doing]"], "2026-11-08T00:00:00Z"),
    note("i", ["status: []"], "2026-10-31T00:00:00Z"),
  ];

  it("without declared values, sorts the present values alphabetically between the special columns", () => {
    expect(board("view: board(status)", docs)).toEqual([
      { kind: "none", title: "No status", cards: ["g", "f", "i"] },
      { kind: "value", title: "Blocked", cards: ["d"] },
      { kind: "value", title: "doing", cards: ["a"] },
      { kind: "value", title: "done", cards: ["e"] },
      { kind: "value", title: "todo", cards: ["c", "b"] },
      { kind: "multiple", title: "Multiple values", cards: ["h"] },
    ]);
  });

  it("puts declared values first in their order and spelling, empty ones included, then undeclared ones", () => {
    expect(board("view: board(Status: TODO, review, Doing)", docs)).toEqual([
      { kind: "none", title: "No Status", cards: ["g", "f", "i"] },
      { kind: "value", title: "TODO", cards: ["c", "b"] },
      { kind: "value", title: "review", cards: [] },
      { kind: "value", title: "Doing", cards: ["a"] },
      { kind: "value", title: "Blocked", cards: ["d"] },
      { kind: "value", title: "done", cards: ["e"] },
      { kind: "multiple", title: "Multiple values", cards: ["h"] },
    ]);
  });

  it("treats YAML null and ~ as no value, like where: field does", () => {
    const nulls = [
      note("n", ["status: null"], "2026-11-03T00:00:00Z"),
      note("t", ["status: ~"], "2026-11-02T00:00:00Z"),
      note("l", ["status: [todo, NULL]"], "2026-11-01T00:00:00Z"),
    ];
    expect(board("view: board(status)", nulls)).toEqual([
      { kind: "none", title: "No status", cards: ["n", "t"] },
      { kind: "value", title: "todo", cards: ["l"] },
    ]);
  });

  it("leaves out the special columns when they would be empty", () => {
    const plain = docs.filter((doc) => ["a", "b", "d"].includes(doc.id));
    expect(board("view: board(status)", plain).map((column) => column.kind)).toEqual([
      "value",
      "value",
      "value",
    ]);
  });

  it("orders cards by the query sort and applies limit before grouping", () => {
    const source = "view: board(status: todo, doing)\nsort: title desc\nlimit: 3\nwhere: status";
    // where keeps a, b, c, d, e, h; sorted desc: h, e, d, c, b, a; limit 3: h, e, d.
    expect(board(source, docs)).toEqual([
      { kind: "value", title: "todo", cards: [] },
      { kind: "value", title: "doing", cards: [] },
      { kind: "value", title: "Blocked", cards: ["d"] },
      { kind: "value", title: "done", cards: ["e"] },
      { kind: "multiple", title: "Multiple values", cards: ["h"] },
    ]);
  });

  it("gives every column a distinct id, even when a value looks like a special column", () => {
    const tricky = [
      note("x", ["status: No status"], "2026-11-01T00:00:00Z"),
      note("y", null, "2026-11-02T00:00:00Z"),
      note("z", ["status: Multiple values"], "2026-11-03T00:00:00Z"),
      note("w", ["status: [a, b]"], "2026-11-04T00:00:00Z"),
    ];
    const query = parsed("view: board(status)");
    if (query.view.kind !== "board") throw new Error("not a board view");
    const result = executeQuery(query, tricky);
    if (result.type !== "notes") throw new Error("not a notes result");
    const ids = boardColumns(query.view, result.rows).map((column) => column.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(4);
  });
});
