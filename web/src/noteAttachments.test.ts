import { describe, expect, it } from "vite-plus/test";
import type { VaultIndex } from "./api";
import { type ImageResolver, resolveAttachmentRef } from "./attachmentResolver";
import { extractAttachmentRefs, removeAttachmentRefs } from "./noteAttachments";

const T = "2026-11-01T10:00:00.000Z";
const entry = (id: string, name: string, parentId: string) => ({
  id,
  name,
  parentId,
  modifiedTime: T,
});
// root/_attachments/{x.png, My Photo.png}, root/Work/{Plan.md, local.png}
const INDEX: VaultIndex = {
  rootId: "root",
  folders: [entry("f-att", "_attachments", "root"), entry("f-work", "Work", "root")],
  files: [entry("n-plan", "Plan.md", "f-work")],
  images: [
    entry("img-x", "x.png", "f-att"),
    entry("img-photo", "My Photo.png", "f-att"),
    entry("img-local", "local.png", "f-work"),
  ],
  truncated: false,
};
/** The resolver of a note in `Work/`, as the editor builds it. */
const resolveFromWork: ImageResolver = (ref) =>
  resolveAttachmentRef({ ref, noteDir: ["Work"], index: INDEX, attachmentsFolder: "_attachments" });
/** The resolver before the vault index loads: only legacy blob URLs resolve. */
const resolveLegacy: ImageResolver = (ref) =>
  resolveAttachmentRef({ ref, noteDir: [], index: undefined, attachmentsFolder: "_attachments" });

describe("extractAttachmentRefs", () => {
  it("dedupes image references by file id, keeping the first alt and counting occurrences", () => {
    const text = [
      "![Shot](/api/files/img-1/blob)",
      'Inline ![](/api/files/img-2/blob "Title") and again ![Other](/api/files/img-1/blob).',
      "![Remote](https://example.com/x.png)",
      "[link](/api/files/img-3/blob)",
      "```",
      "![in code](/api/files/img-4/blob)",
      "```",
    ].join("\n");
    expect(extractAttachmentRefs(text, resolveLegacy)).toEqual([
      { id: "img-1", alt: "Shot", count: 2 },
      { id: "img-2", alt: "", count: 1 },
    ]);
  });

  it("answers no references for plain notes", () => {
    expect(extractAttachmentRefs("# Title\n\nNo images.", resolveLegacy)).toEqual([]);
  });

  it("resolves relative, encoded, embedded and legacy references through the note's resolver", () => {
    const text = [
      "---",
      "cover: ![[local.png]]",
      "---",
      "![Shot](../_attachments/x.png)",
      '![Photo](<../_attachments/My Photo.png> "t") ![](../_attachments/My%20Photo.png)',
      "![[x.png]] ![[../_attachments/My Photo.png|Alias]] ![[local.png|300]]",
      "![Old](/api/files/img-x/blob) ![Here](./local.png)",
      "![Missing](../_attachments/missing.png) ![Web](https://example.com/x.png) ![[Note]]",
      "`![x](../_attachments/x.png)`",
      "```",
      "![[x.png]]",
      "```",
    ].join("\n");
    expect(extractAttachmentRefs(text, resolveFromWork)).toEqual([
      { id: "img-x", alt: "Shot", count: 3 },
      { id: "img-photo", alt: "Photo", count: 3 },
      { id: "img-local", alt: "local.png", count: 2 },
    ]);
  });
});

describe("removeAttachmentRefs", () => {
  it("drops a standalone image line and the blank line it leaves behind", () => {
    const text = "# Title\n\nBefore\n\n![Shot](/api/files/img-1/blob)\n\nAfter\n";
    expect(removeAttachmentRefs(text, "img-1", resolveLegacy)).toBe("# Title\n\nBefore\n\nAfter\n");
  });

  it("handles titles, inline images, CRLF and leaves other images and text untouched", () => {
    const text = [
      'See ![a](/api/files/img-1/blob "A title") here and ![b](/api/files/img-2/blob).',
      "",
      "![c](/api/files/img-1/blob 'single')",
      "",
      "End",
      "",
    ].join("\r\n");
    expect(removeAttachmentRefs(text, "img-1", resolveLegacy)).toBe(
      ["See here and ![b](/api/files/img-2/blob).", "", "End", ""].join("\r\n"),
    );
  });

  it("removes images at the start and end of the note and inside list items", () => {
    expect(removeAttachmentRefs("![x](/api/files/i/blob)\n\nBody", "i", resolveLegacy)).toBe(
      "Body",
    );
    expect(removeAttachmentRefs("Body\n\n![x](/api/files/i/blob)", "i", resolveLegacy)).toBe(
      "Body",
    );
    expect(removeAttachmentRefs("Body\n\n![x](/api/files/i/blob)\n", "i", resolveLegacy)).toBe(
      "Body\n",
    );
    expect(
      removeAttachmentRefs("- one\n- ![x](/api/files/i/blob)\n- two\n", "i", resolveLegacy),
    ).toBe("- one\n- two\n");
    expect(removeAttachmentRefs("Tail ![x](/api/files/i/blob)\n", "i", resolveLegacy)).toBe(
      "Tail\n",
    );
  });

  it("does not touch code blocks, similar ids or plain links", () => {
    const text = [
      "```",
      "![x](/api/files/i/blob)",
      "```",
      "![y](/api/files/i2/blob)",
      "[link](/api/files/i/blob)",
      "",
    ].join("\n");
    expect(removeAttachmentRefs(text, "i", resolveLegacy)).toBe(text);
  });
});

describe("removeAttachmentRefs with the note's resolver", () => {
  it("removes every reference form that resolves to the attachment, leaving the rest", () => {
    const text = [
      "# Trip",
      "",
      "![Shot](../_attachments/x.png)",
      "",
      "Text ![[x.png]] and ![p](../_attachments/My%20Photo.png) here.",
      "- ![a](<../_attachments/x.png> 'title')",
      "- ![[../_attachments/x.png|300]]",
      "- ![Old](/api/files/img-x/blob)",
      "- keep",
      "`![x](../_attachments/x.png)`",
      "",
    ].join("\n");
    expect(removeAttachmentRefs(text, "img-x", resolveFromWork)).toBe(
      [
        "# Trip",
        "",
        "Text and ![p](../_attachments/My%20Photo.png) here.",
        "- keep",
        "`![x](../_attachments/x.png)`",
        "",
      ].join("\n"),
    );
  });

  it("keeps a space before the next image when removing the one before it", () => {
    expect(
      removeAttachmentRefs("Text ![[x.png]] ![[local.png]] end!\n", "img-x", resolveFromWork),
    ).toBe("Text ![[local.png]] end!\n");
    expect(removeAttachmentRefs("Wow ![[x.png]]!\n", "img-x", resolveFromWork)).toBe("Wow!\n");
  });

  it("leaves frontmatter and unresolved references untouched", () => {
    const text = "---\ncover: ![[x.png]]\n---\n![m](../_attachments/missing.png)\n";
    expect(removeAttachmentRefs(text, "img-x", resolveFromWork)).toBe(text);
  });
});
