import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { resolveAttachmentRef } from "./attachmentResolver";
import { Preview } from "./components/Preview";

const lazyModules = vi.hoisted(() => ({ math: 0, mermaid: 0 }));
const renderMermaidInto = vi.hoisted(() =>
  vi.fn(async (host: HTMLElement, source: string) => {
    host.setAttribute("data-rendered", source);
  }),
);

vi.mock("./mermaidRender", () => {
  lazyModules.mermaid += 1;
  return { renderMermaidInto };
});

vi.mock("./mathPlugins", async (importOriginal) => {
  lazyModules.math += 1;
  return importOriginal();
});

afterEach(() => {
  renderMermaidInto.mockClear();
  vi.restoreAllMocks();
});

describe("Preview lazy modules", () => {
  // Runs first: proves notes without diagrams or math never import the heavy chunks.
  it("does not load Mermaid or KaTeX for notes without diagrams or math", async () => {
    render(
      <Preview text={"# Plain\n\nNo diagrams, `$code$` only.\n\n```js\nlet a = '$x$';\n```\n"} />,
    );
    expect(await screen.findByRole("heading", { name: "Plain" })).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(lazyModules).toEqual({ math: 0, mermaid: 0 });
  });

  it("lazy-loads KaTeX for inline and block math", async () => {
    const { container } = render(
      <Preview text={"Euler: $e^{i\\pi}+1=0$\n\n$$\n\\int_0^1 x\\,dx\n$$\n"} />,
    );
    await waitFor(() => expect(container.querySelectorAll(".katex").length).toBe(2));
    expect(container.querySelector(".katex-display")).not.toBeNull();
    expect(lazyModules.math).toBe(1);
  });

  it("lazy-renders Mermaid fences through the CSP-safe renderer", async () => {
    render(<Preview text={"```mermaid\ngraph TD\n  A-->B\n```\n"} />);
    const diagram = await screen.findByRole("img", { name: "Mermaid diagram" });
    await waitFor(() => expect(diagram).toHaveAttribute("data-rendered", "graph TD\n  A-->B"));
    expect(renderMermaidInto).toHaveBeenCalledWith(diagram, "graph TD\n  A-->B", false);
    expect(lazyModules.mermaid).toBe(1);
  });

  it("resolves the fence language case-insensitively", async () => {
    render(<Preview text={"```MERMAID\ngraph TD\n```\n"} />);
    const diagram = await screen.findByRole("img", { name: "Mermaid diagram" });
    await waitFor(() => expect(diagram).toHaveAttribute("data-rendered", "graph TD"));
  });

  it("falls back to the diagram source when Mermaid fails to render", async () => {
    renderMermaidInto.mockRejectedValueOnce(new Error("Parse error on line 1"));
    render(<Preview text={"```mermaid\nnot a diagram\n```\n"} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Unable to render this diagram");
    expect(screen.getByText("not a diagram")).toBeInTheDocument();
  });
});

describe("Preview task checkboxes", () => {
  const text = [
    "---",
    "todo: |",
    "  - [ ] not a task in frontmatter",
    "---",
    "",
    "- [ ] first",
    "  - [x] nested done",
    "1. [ ] ordered",
    "",
    "```md",
    "- [ ] not a task in code",
    "```",
    "",
  ].join("\r\n");

  it("toggles the exact source checkbox and leaves every other byte untouched", () => {
    const onRewriteNote = vi.fn();
    render(<Preview text={text} onRewriteNote={onRewriteNote} />);
    expect(screen.getAllByRole("checkbox")).toHaveLength(3);

    fireEvent.click(screen.getByRole("checkbox", { name: "nested done" }));
    expect(onRewriteNote).toHaveBeenLastCalledWith(
      text.replace("  - [x] nested done", "  - [ ] nested done"),
    );

    fireEvent.click(screen.getByRole("checkbox", { name: "ordered" }));
    expect(onRewriteNote).toHaveBeenLastCalledWith(
      text.replace("1. [ ] ordered", "1. [x] ordered"),
    );
    expect(onRewriteNote).toHaveBeenCalledTimes(2);
  });

  it("accounts for a leading BOM, which the Markdown parser drops from source offsets", () => {
    const onRewriteNote = vi.fn();
    render(<Preview text={"\uFEFF- [ ] a\n- [ ] b"} onRewriteNote={onRewriteNote} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "b" }));
    expect(onRewriteNote).toHaveBeenCalledWith("\uFEFF- [ ] a\n- [x] b");
  });

  it("stops click propagation so the surrounding click-to-edit does not fire", () => {
    const onContainerClick = vi.fn();
    render(
      // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
      <div onClick={onContainerClick}>
        <Preview text={"- [ ] task"} onRewriteNote={vi.fn()} />
      </div>,
    );
    fireEvent.click(screen.getByRole("checkbox", { name: "task" }));
    expect(onContainerClick).not.toHaveBeenCalled();
  });

  it("keeps checkboxes disabled without a toggle handler", () => {
    render(<Preview text={"- [ ] task"} />);
    expect(screen.getByRole("checkbox", { name: "task" })).toBeDisabled();
  });

  it("hides `...`-closed YAML frontmatter and preserves it byte-for-byte on task toggle", () => {
    const dotClosed = "---\ntitle: Secret\ntags:\n  - #work\n...\n\n# Visible\n\n- [ ] Ship it\n";
    const onRewriteNote = vi.fn();
    render(<Preview text={dotClosed} onRewriteNote={onRewriteNote} />);

    expect(screen.getByRole("heading", { name: "Visible" })).toBeInTheDocument();
    expect(screen.queryByText(/Secret/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("checkbox", { name: "Ship it" }));
    expect(onRewriteNote).toHaveBeenCalledWith(dotClosed.replace("- [ ] Ship it", "- [x] Ship it"));
  });
});

describe("Preview callouts", () => {
  it.each([
    ["NOTE", "Note"],
    ["tip", "Tip"],
    ["Important", "Important"],
    ["WARNING", "Warning"],
    ["caution", "Caution"],
  ])("renders > [!%s] as an accessible %s callout", (marker, label) => {
    const { container } = render(<Preview text={`> [!${marker}]\n> Body text`} />);
    const callout = screen.getByRole("note", { name: label });
    expect(callout).toHaveClass(`callout-${label.toLowerCase()}`);
    expect(within(callout).getByText("Body text")).toBeInTheDocument();
    expect(callout).not.toHaveTextContent(`[!${marker}]`);
    expect(container.querySelector("blockquote")).toBeNull();
  });

  it("uses a custom title from the first line", () => {
    render(<Preview text={"> [!WARNING] Mind the gap\n> Details here"} />);
    const callout = screen.getByRole("note", { name: "Mind the gap" });
    expect(callout).toHaveClass("callout-warning");
    expect(within(callout).getByText("Details here")).toBeInTheDocument();
  });

  it("leaves plain blockquotes and unknown markers unchanged", () => {
    const { container } = render(<Preview text={"> just a quote\n\n> [!FOO] odd"} />);
    expect(screen.queryByRole("note")).toBeNull();
    expect(container.querySelectorAll("blockquote")).toHaveLength(2);
    expect(screen.getByText("[!FOO] odd")).toBeInTheDocument();
  });
});

describe("Preview code blocks", () => {
  it("shows the language, highlights tokens with classes and copies the raw code", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const onContainerClick = vi.fn();
    const { container } = render(
      // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
      <div onClick={onContainerClick}>
        <Preview text={"```ts\nconst x = 42;\nconsole.log(x);\n```\n"} />
      </div>,
    );
    const figure = screen.getByRole("figure", { name: "ts code" });
    expect(within(figure).getByText("ts")).toBeInTheDocument();
    await waitFor(() =>
      expect(container.querySelector("pre code .hljs-keyword")).toHaveTextContent("const"),
    );
    expect(container.querySelector("[style]")).toBeNull();

    fireEvent.click(within(figure).getByRole("button", { name: "Copy code" }));
    expect(writeText).toHaveBeenCalledWith("const x = 42;\nconsole.log(x);");
    expect(await within(figure).findByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(onContainerClick).not.toHaveBeenCalled();
  });

  it("offers Copy on fences without a language", () => {
    render(<Preview text={"```\nplain\n```\n"} />);
    const figure = screen.getByRole("figure", { name: "Code" });
    expect(within(figure).getByRole("button", { name: "Copy code" })).toBeInTheDocument();
  });
});

describe("Preview images", () => {
  it("renders attachment blobs as responsive, lazy images", () => {
    render(<Preview text={"![Screen shot](/api/files/img-1/blob)\n"} />);
    const img = screen.getByRole("img", { name: "Screen shot" });
    expect(img.tagName).toBe("IMG");
    expect(img).toHaveAttribute("src", "/api/files/img-1/blob");
    expect(img).toHaveAttribute("loading", "lazy");
    expect(img).toHaveAttribute("decoding", "async");
    expect(img.className).toContain("max-w-full");
    expect(img).not.toHaveAttribute("style");
  });

  it("falls back to the alt text when an image cannot load (e.g. offline)", () => {
    render(<Preview text={"![Diagram](/api/files/img-2/blob)\n"} />);
    fireEvent.error(screen.getByRole("img", { name: "Diagram" }));
    const fallback = screen.getByRole("img", { name: "Image unavailable: Diagram" });
    expect(fallback.tagName).toBe("SPAN");
    expect(fallback).toHaveTextContent("Image unavailable: Diagram");
  });

  it("never loads unsafe or cross-origin image URLs", () => {
    const { container } = render(
      <Preview
        text={[
          "![a](javascript:alert(1))",
          "![b](data:text/html,<script>alert(1)</script>)",
          "![c](https://evil.example/x.png)",
          "![d](//evil.example/y.png)",
          "![root-non-legacy](/other/secret.png)",
          "![Uploading shot.png…]()",
        ].join("\n\n")}
      />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("img", { name: "Image blocked: c" })).toHaveTextContent(
      "Image blocked: c",
    );
    expect(screen.getByRole("img", { name: "Image blocked: d" })).toHaveTextContent(
      "Image blocked: d",
    );
    expect(screen.getByRole("img", { name: "Image not found: root-non-legacy" })).toHaveTextContent(
      "Image not found: root-non-legacy",
    );
    expect(screen.getByRole("img", { name: "Uploading shot.png…" })).toHaveTextContent(
      "Uploading shot.png…",
    );
  });

  it("resolves relative, spaced, percent, non-ASCII, titled, and /-rooted images and labels broken reasons", () => {
    const T = "2026-11-20T10:00:00.000Z";
    const index = {
      rootId: "root",
      folders: [
        { id: "f-att", name: "_attachments", parentId: "root", modifiedTime: T },
        { id: "f-notes", name: "Notes", parentId: "root", modifiedTime: T },
      ],
      files: [],
      images: [
        { id: "img-x", name: "x.png", parentId: "f-att", modifiedTime: T },
        { id: "img-spaced", name: "my shot.png", parentId: "f-att", modifiedTime: T },
        { id: "img-pct", name: "100%.png", parentId: "f-att", modifiedTime: T },
        { id: "img-cafe", name: "café.png", parentId: "f-att", modifiedTime: T },
      ],
      truncated: false,
    };
    const resolveImage = (ref: string) =>
      resolveAttachmentRef({
        ref,
        noteDir: ["Notes"],
        index,
        attachmentsFolder: "_attachments",
      });

    render(
      <Preview
        resolveImage={resolveImage}
        text={[
          '![Rel](../_attachments/x.png "Hero")',
          "![Spaced](<../_attachments/my shot.png>)",
          "![Pct](../_attachments/100%.png)",
          "![Cafe](../_attachments/café.png)",
          "![Rooted](/_attachments/x.png)",
          "![Missing](../_attachments/nope.png)",
          "![Escaped](../../secret.png)",
        ].join("\n\n")}
      />,
    );

    const rel = screen.getByRole("img", { name: "Rel" });
    expect(rel.tagName).toBe("IMG");
    expect(rel).toHaveAttribute("src", "/api/files/img-x/blob");
    expect(rel).toHaveAttribute("title", "Hero");
    expect(screen.getByRole("img", { name: "Spaced" })).toHaveAttribute(
      "src",
      "/api/files/img-spaced/blob",
    );
    expect(screen.getByRole("img", { name: "Pct" })).toHaveAttribute(
      "src",
      "/api/files/img-pct/blob",
    );
    expect(screen.getByRole("img", { name: "Cafe" })).toHaveAttribute(
      "src",
      "/api/files/img-cafe/blob",
    );
    expect(screen.getByRole("img", { name: "Rooted" })).toHaveAttribute(
      "src",
      "/api/files/img-x/blob",
    );

    const missing = screen.getByRole("img", { name: "Image not found: Missing" });
    expect(missing.tagName).toBe("SPAN");
    expect(missing).toHaveTextContent("Image not found: Missing");

    const escaped = screen.getByRole("img", { name: "Image outside vault: Escaped" });
    expect(escaped.tagName).toBe("SPAN");
    expect(escaped).toHaveTextContent("Image outside vault: Escaped");
  });

  it("exposes truncated, unavailable, and pending image fallbacks by accessible name", () => {
    const truncated = (ref: string) =>
      resolveAttachmentRef({
        ref,
        noteDir: ["Notes"],
        index: { rootId: "root", folders: [], files: [], images: [], truncated: true },
        attachmentsFolder: "_attachments",
      });
    const unavailable = (ref: string) =>
      resolveAttachmentRef({
        ref,
        noteDir: ["Notes"],
        index: undefined,
        indexUnavailable: true,
        attachmentsFolder: "_attachments",
      });
    const pending = (ref: string) =>
      resolveAttachmentRef({
        ref,
        noteDir: ["Notes"],
        index: undefined,
        indexUnavailable: false,
        attachmentsFolder: "_attachments",
      });

    const { rerender } = render(
      <Preview resolveImage={truncated} text={"![Cut](../_attachments/cut.png)\n"} />,
    );
    expect(screen.getByRole("img", { name: "Image index truncated: Cut" })).toHaveTextContent(
      "Image index truncated: Cut",
    );

    rerender(<Preview resolveImage={unavailable} text={"![Offline](../_attachments/off.png)\n"} />);
    expect(screen.getByRole("img", { name: "Image index unavailable: Offline" })).toHaveTextContent(
      "Image index unavailable: Offline",
    );

    rerender(<Preview resolveImage={pending} text={"![Waiting](../_attachments/wait.png)\n"} />);
    expect(screen.getByRole("img", { name: "Waiting" })).toHaveTextContent("Waiting");
  });

  it("renders Obsidian image embeds with width and broken reasons", () => {
    const T = "2026-11-20T10:00:00.000Z";
    const index = {
      rootId: "root",
      folders: [
        { id: "f-att", name: "_attachments", parentId: "root", modifiedTime: T },
        { id: "f-notes", name: "Notes", parentId: "root", modifiedTime: T },
        { id: "f-alpha", name: "Alpha", parentId: "root", modifiedTime: T },
        { id: "f-beta", name: "Beta", parentId: "root", modifiedTime: T },
      ],
      files: [],
      images: [
        { id: "img-x", name: "pixel.png", parentId: "f-att", modifiedTime: T },
        { id: "img-spaced", name: "my shot.png", parentId: "f-att", modifiedTime: T },
        { id: "img-pct", name: "100%.png", parentId: "f-att", modifiedTime: T },
        { id: "img-ambig-a", name: "shared.png", parentId: "f-alpha", modifiedTime: T },
        { id: "img-ambig-b", name: "shared.png", parentId: "f-beta", modifiedTime: T },
      ],
      truncated: false,
    };
    const resolveImage = (ref: string) =>
      resolveAttachmentRef({
        ref,
        noteDir: ["Notes"],
        index,
        attachmentsFolder: "_attachments",
      });

    const { rerender } = render(
      <Preview
        resolveImage={resolveImage}
        text={[
          "![[pixel.png]]",
          "![[pixel.png|300]]",
          "![[pixel.png|240x120]]",
          "![[pixel.png|Custom caption]]",
          "![[100%.png]]",
          "![[my shot.png]]",
          "![[my%20shot.png]]",
          "![[pixel.png?v=1]]",
          "![[missing.png]]",
          "![[shared.png]]",
          "`![[pixel.png]]`",
          "```\n![[pixel.png]]\n```",
        ].join("\n\n")}
      />,
    );

    const pixelImgs = screen.getAllByRole("img", { name: "pixel.png" });
    expect(pixelImgs).toHaveLength(4);
    for (const img of pixelImgs) {
      expect(img.tagName).toBe("IMG");
      expect(img).toHaveAttribute("src", "/api/files/img-x/blob");
      expect(img).not.toHaveAttribute("style");
    }
    expect(pixelImgs[0]).not.toHaveAttribute("width");
    expect(pixelImgs[1]).toHaveAttribute("width", "300");
    expect(pixelImgs[2]).toHaveAttribute("width", "240");
    expect(pixelImgs[3]).not.toHaveAttribute("width");

    const customAlt = screen.getByRole("img", { name: "Custom caption" });
    expect(customAlt.tagName).toBe("IMG");
    expect(customAlt).toHaveAttribute("src", "/api/files/img-x/blob");
    expect(customAlt).not.toHaveAttribute("width");
    expect(customAlt).not.toHaveAttribute("style");

    expect(screen.getByRole("img", { name: "100%.png" })).toHaveAttribute(
      "src",
      "/api/files/img-pct/blob",
    );
    expect(screen.getByRole("img", { name: "my shot.png" })).toHaveAttribute(
      "src",
      "/api/files/img-spaced/blob",
    );
    expect(screen.getByRole("img", { name: "my%20shot.png" })).toHaveAttribute(
      "src",
      "/api/files/img-spaced/blob",
    );

    const missing = screen.getByRole("img", { name: "Image not found: missing.png" });
    expect(missing.tagName).toBe("SPAN");
    expect(missing).toHaveTextContent("Image not found: missing.png");

    const ambiguous = screen.getByRole("img", { name: "Image not found: shared.png" });
    expect(ambiguous.tagName).toBe("SPAN");
    expect(ambiguous).toHaveTextContent("Image not found: shared.png");

    // Inline code and fenced code stay literal.
    expect(screen.getAllByText("![[pixel.png]]")).toHaveLength(2);

    // Truncated index reports the truncated reason.
    const resolveTruncated = (ref: string) =>
      resolveAttachmentRef({
        ref,
        noteDir: ["Notes"],
        index: { ...index, truncated: true },
        attachmentsFolder: "_attachments",
      });
    rerender(<Preview resolveImage={resolveTruncated} text={"![[missing.png]]\n"} />);
    expect(
      screen.getByRole("img", { name: "Image index truncated: missing.png" }),
    ).toHaveTextContent("Image index truncated: missing.png");
  });

  it("resolves a relative reference to an S3 attachment id", () => {
    const T = "2026-11-20T10:00:00.000Z";
    const s3RootId = "VmF1bHQ";
    const s3AttFolderId = "VmF1bHQvX2F0dGFjaG1lbnRz";
    const s3NotesFolderId = "VmF1bHQvTm90ZXM";
    const s3ShotId = "VmF1bHQvX2F0dGFjaG1lbnRzL3Nob3QucG5n";
    const index = {
      rootId: s3RootId,
      folders: [
        { id: s3AttFolderId, name: "_attachments", parentId: s3RootId, modifiedTime: T },
        { id: s3NotesFolderId, name: "Notes", parentId: s3RootId, modifiedTime: T },
      ],
      files: [],
      images: [{ id: s3ShotId, name: "shot.png", parentId: s3AttFolderId, modifiedTime: T }],
      truncated: false,
    };
    const resolveImage = (ref: string) =>
      resolveAttachmentRef({
        ref,
        noteDir: ["Notes"],
        index,
        attachmentsFolder: "_attachments",
      });

    render(<Preview resolveImage={resolveImage} text="![x](../_attachments/shot.png)" />);

    const img = screen.getByRole("img", { name: "x" });
    expect(img.tagName).toBe("IMG");
    expect(img).toHaveAttribute("src", `/api/files/${s3ShotId}/blob`);
  });
});
