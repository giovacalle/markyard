import { describe, expect, it } from "vite-plus/test";
import { fenceBodyRange, type FenceSnapshot, spliceFence } from "./fenceRewrite";

function snapshot(text: string, fence: string, from = 0): FenceSnapshot {
  const start = text.indexOf(fence, from);
  if (start < 0) throw new Error(`fence not found: ${fence}`);
  return { start, end: start + fence.length, text: fence };
}

describe("spliceFence", () => {
  it("replaces only the body of the targeted fence and returns null once the fence text changed", () => {
    const fence = "```kanban\n## Todo\n- a\n```";
    const text = `---\ntitle: x\n---\n\nIntro  \n\n${fence}\n\nOutro\n`;
    const snap = snapshot(text, fence);

    expect(spliceFence(text, snap, "## Done\n- a\n")).toBe(
      "---\ntitle: x\n---\n\nIntro  \n\n```kanban\n## Done\n- a\n```\n\nOutro\n",
    );

    const edited = text.replace("- a", "- b");
    expect(spliceFence(edited, snap, "## Done\n- a\n")).toBeNull();
  });

  it("keeps CRLF line endings outside and around the body", () => {
    const fence = "~~~~kanban\r\n## Todo\r\n- a\r\n~~~~";
    const text = `# T\r\n\r\n${fence}\r\nafter\r\n`;
    expect(spliceFence(text, snapshot(text, fence), "## Todo\r\n- a\r\n- b\r\n")).toBe(
      "# T\r\n\r\n~~~~kanban\r\n## Todo\r\n- a\r\n- b\r\n~~~~\r\nafter\r\n",
    );
  });

  it("works on raw offsets of a note with a leading BOM", () => {
    const fence = "```kanban\n## A\n```";
    const text = `\uFEFF${fence}\n`;
    const snap = snapshot(text, fence);
    expect(snap.start).toBe(1);
    expect(spliceFence(text, snap, "## B\n")).toBe("\uFEFF```kanban\n## B\n```\n");
  });

  it("edits one of two identical fences and leaves the other untouched", () => {
    const fence = "```kanban\n## A\n```";
    const text = `${fence}\n\n${fence}\n`;
    const second = snapshot(text, fence, 1);
    expect(spliceFence(text, second, "## B\n")).toBe(
      "```kanban\n## A\n```\n\n```kanban\n## B\n```\n",
    );
  });

  it("supports an empty body and rejects a body without a trailing line break", () => {
    const fence = "```kanban\n```";
    const text = `${fence}\n`;
    const snap = snapshot(text, fence);
    expect(spliceFence(text, snap, "## A\n")).toBe("```kanban\n## A\n```\n");
    expect(spliceFence(text, snap, "## A")).toBeNull();
    expect(
      spliceFence(
        "```kanban\n## A\n```\n",
        snapshot("```kanban\n## A\n```\n", "```kanban\n## A\n```"),
        "",
      ),
    ).toBe("```kanban\n```\n");
  });

  it("returns null for blockquote-nested, list-nested, indented and unclosed fences", () => {
    const quoted = "> ```kanban\n> ## A\n> ```\n";
    expect(spliceFence(quoted, snapshot(quoted, "```kanban\n> ## A\n> ```"), "## B\n")).toBeNull();

    const listed = "- ```kanban\n  ## A\n  ```\n";
    expect(spliceFence(listed, snapshot(listed, "```kanban\n  ## A\n  ```"), "## B\n")).toBeNull();

    const indented = "  ```kanban\n  ## A\n  ```\n";
    expect(
      spliceFence(indented, snapshot(indented, "```kanban\n  ## A\n  ```"), "## B\n"),
    ).toBeNull();

    const unclosed = "```kanban\n## A\n- a";
    expect(spliceFence(unclosed, snapshot(unclosed, unclosed), "## B\n")).toBeNull();

    const shortClose = "````kanban\n## A\n```";
    expect(spliceFence(shortClose, snapshot(shortClose, shortClose), "## B\n")).toBeNull();
  });
});

describe("fenceBodyRange", () => {
  it("returns the body offsets of a top-level closed fence", () => {
    const text = "x\n\n```kanban\n## A\n```\n";
    const start = text.indexOf("```");
    const end = text.lastIndexOf("```") + 3;
    const range = fenceBodyRange(text, start, end);
    expect(range).not.toBeNull();
    expect(text.slice(range!.start, range!.end)).toBe("## A\n");
  });
});
