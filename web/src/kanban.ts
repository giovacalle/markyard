/** One card: a top-level list item; `line` is its 0-based line in the fence body. */
export interface KanbanCard {
  line: number;
  text: string;
  /** A checked `[x]` checkbox card. */
  done: boolean;
}

export interface KanbanColumn {
  /** The 0-based line of its `## ` heading in the fence body. */
  line: number;
  title: string;
  cards: KanbanCard[];
}

export type KanbanParse = { ok: true; columns: KanbanColumn[] } | { ok: false; error: string };

const COLUMN = /^##[ \t]+(\S.*?)[ \t]*$/;
const CARD = /^[-*+][ \t]+(?:\[([ xX])\](?:[ \t]+|$))?(.*?)[ \t]*$/;

/**
 * Parses a kanban fence body: a `## ` heading starts a column and each top-level `-`, `*` or `+`
 * list item under it is a one-line card. Text before the first heading is ignored; any other
 * non-blank line under a column is an error, so a move can never orphan a continuation line.
 */
export function parseKanban(source: string): KanbanParse {
  const columns: KanbanColumn[] = [];
  const lines = source.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const title = COLUMN.exec(line)?.[1];
    if (title !== undefined) {
      columns.push({ line: index, title, cards: [] });
      continue;
    }
    const column = columns.at(-1);
    if (column === undefined || line.trim() === "") {
      continue;
    }
    const card = CARD.exec(line);
    if (card === null) {
      return {
        ok: false,
        error: `Line ${index + 1} is not a card: every line under a column must be a "- " list item.`,
      };
    }
    column.cards.push({ line: index, text: card[2], done: /x/i.test(card[1] ?? "") });
  }
  if (columns.length === 0) {
    return { ok: false, error: 'A kanban block needs at least one "## Column" heading.' };
  }
  return { ok: true, columns };
}

/** A card as it was rendered: its body line and text, checked again before any rewrite. */
export interface KanbanCardRef {
  line: number;
  text: string;
}

interface Line {
  content: string;
  eol: string;
}

function splitLines(source: string): Line[] {
  return source
    .split(/(?<=\n)/)
    .filter((segment) => segment !== "")
    .map((segment) => {
      const eol = /\r?\n$/.exec(segment)?.[0] ?? "";
      return { content: segment.slice(0, segment.length - eol.length), eol };
    });
}

function joinLines(lines: readonly Line[]): string {
  return lines.map((line) => line.content + line.eol).join("");
}

/** Inserts `content` at `index`, keeping the block's final line break (or its absence) as it was. */
function insertLine(lines: Line[], index: number, content: string, eol: string): void {
  const previous = lines[index - 1];
  if (previous !== undefined && previous.eol === "") {
    previous.eol = eol;
    lines.splice(index, 0, { content, eol: "" });
  } else {
    lines.splice(index, 0, { content, eol });
  }
}

function removeLine(lines: Line[], index: number): string {
  const [removed] = lines.splice(index, 1);
  const last = lines.at(-1);
  if (index === lines.length && removed.eol === "" && last !== undefined) last.eol = "";
  return removed.content;
}

/** The line a card lands on in `column`: before its `index`-th card, else after its last card or heading. */
function insertionLine(column: KanbanColumn, index: number | undefined): number {
  const before = index === undefined ? undefined : column.cards[index];
  if (before !== undefined) return before.line;
  return (column.cards.at(-1)?.line ?? column.line) + 1;
}

/**
 * Moves one card line to column `toColumn` (before its `toIndex`-th card, counted without the moved
 * card; at its end by default), leaving every other byte as it was. Returns `null` when the block
 * does not parse, the column does not exist, or the card at `card.line` no longer reads `card.text`.
 */
export function moveCard(
  source: string,
  card: KanbanCardRef,
  toColumn: number,
  toIndex?: number,
): string | null {
  const parsed = parseKanban(source);
  if (!parsed.ok || parsed.columns[toColumn] === undefined) return null;
  const current = parsed.columns
    .flatMap((column) => column.cards)
    .find((candidate) => candidate.line === card.line);
  if (current === undefined || current.text !== card.text) return null;

  const lines = splitLines(source);
  const eol = lines[card.line].eol || lineEnding(source);
  const content = removeLine(lines, card.line);
  const shift = (line: number) => (line > card.line ? line - 1 : line);
  const target = parsed.columns[toColumn];
  const column: KanbanColumn = {
    ...target,
    line: shift(target.line),
    cards: target.cards
      .filter((candidate) => candidate.line !== card.line)
      .map((candidate) => ({ ...candidate, line: shift(candidate.line) })),
  };
  insertLine(lines, insertionLine(column, toIndex), content, eol);
  return joinLines(lines);
}

function lineEnding(source: string): string {
  return /\r?\n/.exec(source)?.[0] ?? "\n";
}

/**
 * Appends a one-line card with `text` (trimmed) to column `column`, after its last card or directly
 * under its heading. The bullet copies the column's last card (and an unchecked box if it had one),
 * otherwise `- `. Returns `null` for blank text, a missing column or a block that does not parse.
 */
export function addCard(source: string, column: number, text: string): string | null {
  const trimmed = text.replace(/\s+/g, " ").trim();
  const parsed = parseKanban(source);
  if (trimmed === "" || !parsed.ok) return null;
  const target = parsed.columns[column];
  if (target === undefined) return null;

  const lines = splitLines(source);
  const last = target.cards.at(-1);
  const marker =
    last === undefined ? null : /^([-*+])[ \t]+(\[[ xX]\][ \t]+)?/.exec(lines[last.line].content);
  const prefix = marker === null ? "- " : `${marker[1]} ${marker[2] === undefined ? "" : "[ ] "}`;
  insertLine(lines, insertionLine(target, undefined), prefix + trimmed, lineEnding(source));
  return joinLines(lines);
}
