import { describe, expect, it } from "vite-plus/test";
import { fenceBodyRange } from "./fenceRewrite";

/** The body `fenceBodyRange` finds for the first `fence` in `text` (from `from`), or null. */
function bodyOf(text: string, fence: string, from = 0): string | null {
  const start = text.indexOf(fence, from);
  if (start < 0) throw new Error(`fence not found: ${fence}`);
  const range = fenceBodyRange(text, start, start + fence.length);
  return range === null ? null : text.slice(range.start, range.end);
}

describe("fenceBodyRange", () => {
  it("returns the body offsets of a top-level closed fence", () => {
    const text = "x\n\n```kanban\n## A\n```\n";
    const start = text.indexOf("```");
    const end = text.lastIndexOf("```") + 3;
    const range = fenceBodyRange(text, start, end);
    expect(range).not.toBeNull();
    expect(text.slice(range!.start, range!.end)).toBe("## A\n");
  });

  it("keeps CRLF line endings in the body", () => {
    const fence = "~~~~kanban\r\n## Todo\r\n- a\r\n~~~~";
    expect(bodyOf(`# T\r\n\r\n${fence}\r\nafter\r\n`, fence)).toBe("## Todo\r\n- a\r\n");
  });

  it("works on raw offsets of a note with a leading BOM", () => {
    const fence = "```kanban\n## A\n```";
    expect(bodyOf(`\uFEFF${fence}\n`, fence)).toBe("## A\n");
  });

  it("returns an empty body for an empty fence", () => {
    expect(bodyOf("```kanban\n```\n", "```kanban\n```")).toBe("");
  });

  it("returns null for blockquote-nested, list-nested, indented and unclosed fences", () => {
    expect(bodyOf("> ```kanban\n> ## A\n> ```\n", "```kanban\n> ## A\n> ```")).toBeNull();
    expect(bodyOf("- ```kanban\n  ## A\n  ```\n", "```kanban\n  ## A\n  ```")).toBeNull();
    expect(bodyOf("  ```kanban\n  ## A\n  ```\n", "```kanban\n  ## A\n  ```")).toBeNull();
    expect(bodyOf("```kanban\n## A\n- a", "```kanban\n## A\n- a")).toBeNull();
    expect(bodyOf("````kanban\n## A\n```", "````kanban\n## A\n```")).toBeNull();
  });
});
