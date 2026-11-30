// Writes a query board move back to the note: the board's frontmatter field set to the target
// column's value, splicing only that property so every other byte of the note survives.
import {
  addFrontmatterProperty,
  parseFrontmatter,
  parseFrontmatterEditable,
  setFrontmatterProperty,
} from "./frontmatter";
import { boardColumnId } from "./queryEngine";

/**
 * Where the board writes `field` in `text`: the index of its property (-1 when absent) and that
 * property's kind; null when it is complex YAML or two keys differ only by case (which one the
 * board reads would be a guess).
 */
function writableField(text: string, field: string): { index: number; kind?: string } | null {
  const key = field.toLowerCase();
  const properties = parseFrontmatterEditable(text)?.properties ?? [];
  const indexes = properties.flatMap((prop, index) =>
    prop.key.toLowerCase() === key ? [index] : [],
  );
  if (indexes.length > 1) return null;
  if (indexes.length === 0) return { index: -1 };
  const kind = properties[indexes[0]].kind;
  return kind === "complex" ? null : { index: indexes[0], kind };
}

/** Whether a board may write `field` in `text` (see `moveBoardCard`). */
export function canMoveBoardCard(text: string, field: string): boolean {
  return writableField(text, field) !== null;
}

/** What a board move does to a note's text (see `moveBoardCard`). */
export type BoardCardMove =
  /** `text` is the note with the move written. */
  | { kind: "moved"; text: string }
  /** The field no longer groups under the column the card was rendered in. */
  | { kind: "stale" }
  /** The property is complex YAML, two keys differ only by case, or the key cannot be added. */
  | { kind: "unwritable" }
  /** Writing the target column's value would leave the note as it is. */
  | { kind: "unchanged" };

/**
 * Moves a card in `text`: `field` set to `value`, the target column's spelling (quoted by
 * `formatYamlScalar`; a list keeps its list style), or added when absent. `fromColumnId` is the
 * column the card was rendered in; only a card still grouped there moves.
 */
export function moveBoardCard(
  text: string,
  field: string,
  fromColumnId: string,
  value: string,
): BoardCardMove {
  const target = writableField(text, field);
  if (target === null) return { kind: "unwritable" };
  // Read as the board groups notes (`executeQuery`), so the guard compares like with like.
  const key = field.toLowerCase();
  const current = parseFrontmatter(text)?.properties.find(
    (prop) => prop.key.toLowerCase() === key,
  )?.value;
  if (boardColumnId(current) !== fromColumnId) return { kind: "stale" };
  if (target.index === -1) {
    // Adding a property always changes the text, unless the key is refused.
    const next = addFrontmatterProperty(text, field, value);
    return next === text ? { kind: "unwritable" } : { kind: "moved", text: next };
  }
  const next = setFrontmatterProperty(
    text,
    target.index,
    target.kind === "list" || target.kind === "tags" ? [value] : value,
  );
  return next === text ? { kind: "unchanged" } : { kind: "moved", text: next };
}
