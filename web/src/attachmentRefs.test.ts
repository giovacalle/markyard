import { describe, expect, it } from "vite-plus/test";
import { attachmentIdsIn } from "./attachmentRefs";

describe("attachmentIdsIn", () => {
  it("finds every blob id a note references, image or link", () => {
    expect([...attachmentIdsIn("![a](/api/files/a/blob) [b](/api/files/b/blob) /x")]).toEqual([
      "a",
      "b",
    ]);
  });
});
