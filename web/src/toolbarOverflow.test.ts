import { describe, expect, it } from "vite-plus/test";
import { visibleItemCount } from "./toolbarOverflow";

describe("visibleItemCount", () => {
  it("shows every item, with no chevron, when they all fit", () => {
    expect(visibleItemCount([30, 30, 30], 90, 28)).toBe(3);
    expect(visibleItemCount([30, 30, 30], 200, 28)).toBe(3);
  });

  it("reserves room for the chevron once anything overflows", () => {
    // 4 items need 120; with 100 available the chevron (28) leaves 72 for items: two fit.
    expect(visibleItemCount([30, 30, 30, 30], 100, 28)).toBe(2);
    expect(visibleItemCount([30, 30, 30, 30], 118, 28)).toBe(3);
  });

  it("keeps the order: the first item that does not fit ends the row", () => {
    expect(visibleItemCount([10, 80, 10, 10], 60, 20)).toBe(1);
  });

  it("returns 0 when not even the first item fits next to the chevron", () => {
    expect(visibleItemCount([50, 50], 60, 28)).toBe(0);
    expect(visibleItemCount([50, 50], 0, 28)).toBe(0);
  });

  it("handles an empty toolbar", () => {
    expect(visibleItemCount([], 100, 28)).toBe(0);
  });

  it("is monotonic in the available width, so a resize never flips back and forth", () => {
    const widths = [28, 28, 28, 9, 28, 28, 28, 28, 9, 28, 28, 28];
    let previous = 0;
    for (let available = 0; available <= 400; available += 0.5) {
      const count = visibleItemCount(widths, available, 30);
      expect(count).toBeGreaterThanOrEqual(previous);
      previous = count;
    }
    expect(previous).toBe(widths.length);
  });
});
