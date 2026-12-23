import { describe, expect, it } from "vite-plus/test";

import { isRustString, rustTrim } from "../src/domain/text.ts";

describe("rustTrim", () => {
  it("strips_unicode_white_space_and_keeps_a_byte_order_mark", () => {
    expect(rustTrim("\u0085　 a b  \t")).toBe("a b");
    expect(rustTrim("﻿a﻿")).toBe("﻿a﻿");
    expect(rustTrim(" \n ")).toBe("");
  });

  it("takes_linear_time_on_a_long_run_of_inner_spaces", () => {
    // A `[ws]+$` regex restarts at every space: seconds for each name of this size.
    const name = `a${" ".repeat(200_000)}b`;
    expect(rustTrim(name)).toBe(name);
  });
});

describe("isRustString", () => {
  it.each([
    ["😀", true],
    ["\ud83d", false],
    ["\ude00", false],
    ["\ude00\ud83d", false],
    [1, false],
  ])("%j_is_%s", (value, expected) => {
    expect(isRustString(value)).toBe(expected);
  });
});
