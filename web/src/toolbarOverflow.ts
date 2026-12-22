/**
 * How many toolbar items, from the start, fit in one row of `available` pixels. When they all
 * fit, the row needs no chevron; otherwise the chevron's width is reserved at the end of the row
 * and the items that follow the first one that does not fit go to the overflow row.
 *
 * `widths[i]` is the room item `i` takes in the row, including the gap and any separator before
 * it. Widths are measured once, so the result depends only on the available width and grows with
 * it: a resize never flips the toolbar back and forth between one and two rows.
 */
export function visibleItemCount(
  widths: readonly number[],
  available: number,
  chevronWidth: number,
): number {
  const total = widths.reduce((sum, width) => sum + width, 0);
  if (total <= available) {
    return widths.length;
  }
  const room = available - chevronWidth;
  let used = 0;
  let count = 0;
  for (const width of widths) {
    if (used + width > room) {
      break;
    }
    used += width;
    count += 1;
  }
  return count;
}
