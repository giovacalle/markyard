export interface FencedBlocks {
  /** The text of each closed block, in document order. */
  blocks: string[];
  /** The text of a last block that has no closing fence, or `null`. */
  unclosed: string | null;
}

/**
 * The fenced code blocks of `markdown` whose trimmed info string is exactly `info`, with fences
 * indented by up to `maxIndent` spaces. Backtick and tilde fences both count, and the other
 * languages are tracked too, so an example nested in one of them is not taken for a block.
 */
export function fencedBlocks(markdown: string, info: string, maxIndent: number): FencedBlocks {
  const fence = new RegExp(`^ {0,${maxIndent}}(\`{3,}|~{3,})(.*)$`);
  const blocks: string[] = [];
  let open: { marker: string; lines: string[] | null } | null = null;

  for (const line of markdown.split(/\r\n|\n|\r/)) {
    const match = fence.exec(line);
    if (open === null) {
      // CommonMark: backtick info strings cannot contain backticks.
      if (match !== null && !(match[1][0] === "`" && match[2].includes("`"))) {
        open = { marker: match[1], lines: match[2].trim() === info ? [] : null };
      }
      continue;
    }
    if (match !== null && match[1].startsWith(open.marker) && /^[ \t]*$/.test(match[2])) {
      if (open.lines !== null) {
        blocks.push(open.lines.join("\n"));
      }
      open = null;
      continue;
    }
    open.lines?.push(line);
  }

  return { blocks, unclosed: open?.lines?.join("\n") ?? null };
}
