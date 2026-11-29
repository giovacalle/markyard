/** One card: a top-level list item; `line` is its 0-based line in the fence body. */
export interface KanbanCard {
  line: number;
  text: string;
  /** A checked `[x]` checkbox card. */
  done: boolean;
}

export interface KanbanColumn {
  title: string;
  cards: KanbanCard[];
}

export type KanbanParse = { ok: true; columns: KanbanColumn[] } | { ok: false; error: string };

const COLUMN = /^##[ \t]+(\S.*?)[ \t]*$/;
const CARD = /^[-*+][ \t]+(?:\[([ xX])\][ \t]+)?(.*?)[ \t]*$/;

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
      columns.push({ title, cards: [] });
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
