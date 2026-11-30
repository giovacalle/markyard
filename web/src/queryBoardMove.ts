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

/**
 * `text` with `field` set to `value`, the target column's spelling (quoted by `formatYamlScalar`;
 * a list keeps its list style), or added when absent. Null when the card is stale (the field in
 * `text` no longer groups under `fromColumnId`, the column the card was rendered in), when the
 * property is complex YAML, or when two keys differ only by case.
 */
export function moveBoardCard(
  text: string,
  field: string,
  fromColumnId: string,
  value: string,
): string | null {
  const target = writableField(text, field);
  if (target === null) return null;
  // Read as the board groups notes (`executeQuery`), so the guard compares like with like.
  const key = field.toLowerCase();
  const current = parseFrontmatter(text)?.properties.find(
    (prop) => prop.key.toLowerCase() === key,
  )?.value;
  if (boardColumnId(current) !== fromColumnId) return null;
  const next =
    target.index === -1
      ? addFrontmatterProperty(text, field, value)
      : setFrontmatterProperty(
          text,
          target.index,
          target.kind === "list" || target.kind === "tags" ? [value] : value,
        );
  return next === text ? null : next;
}
