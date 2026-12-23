import { describe, expect, it } from "vite-plus/test";
import type { VaultImageEntry, VaultIndex } from "./api";
import {
  collectLegacyAttachmentIds,
  compareOldestFirst,
  convertLegacyAttachmentRefs,
  formatImageReference,
  hasImageEmbed,
  hasResolvableImageRef,
  parseImageEmbed,
  pickOldest,
  relativeReference,
  repairAttachmentRefs,
  resolveAttachmentRef,
  rewriteAttachmentRefs,
  unresolvedReasonLabel,
  type AttachmentResolution,
} from "./attachmentResolver";

const T = "2026-11-20T10:00:00.000Z";

function makeIndex(
  entries: {
    folders?: Array<{ id: string; name: string; parentId: string }>;
    files?: Array<{ id: string; name: string; parentId: string }>;
    images?: Array<{ id: string; name: string; parentId: string; createdTime?: string }>;
    truncated?: boolean;
  } = {},
): VaultIndex {
  return {
    rootId: "root",
    folders: (entries.folders ?? []).map((f) => ({ ...f, modifiedTime: T })),
    files: (entries.files ?? []).map((f) => ({ ...f, modifiedTime: T })),
    images: (entries.images ?? []).map((img): VaultImageEntry => ({
      id: img.id,
      name: img.name,
      parentId: img.parentId,
      modifiedTime: T,
      ...(img.createdTime !== undefined ? { createdTime: img.createdTime } : {}),
    })),
    truncated: entries.truncated ?? false,
  };
}

const VAULT = makeIndex({
  folders: [
    { id: "f-att", name: "_attachments", parentId: "root" },
    { id: "f-notes", name: "Notes", parentId: "root" },
    { id: "f-sub", name: "2026", parentId: "f-notes" },
    { id: "f-other", name: "Other", parentId: "root" },
    { id: "f-assets", name: "Assets", parentId: "root" },
    { id: "f-assets-img", name: "Images", parentId: "f-assets" },
  ],
  images: [
    { id: "img-x", name: "x.png", parentId: "f-att", createdTime: "2026-01-01T00:00:00.000Z" },
    {
      id: "img-spaced",
      name: "my shot.png",
      parentId: "f-att",
      createdTime: "2026-01-02T00:00:00.000Z",
    },
    {
      id: "img-pct",
      name: "100%.png",
      parentId: "f-att",
      createdTime: "2026-01-03T00:00:00.000Z",
    },
    {
      id: "img-spaced-pct",
      name: "my shot 100%.png",
      parentId: "f-att",
      createdTime: "2026-01-03T01:00:00.000Z",
    },
    {
      id: "img-cafe",
      name: "café.png",
      parentId: "f-att",
      createdTime: "2026-01-04T00:00:00.000Z",
    },
    { id: "img-root-pic", name: "pic.png", parentId: "root" },
    { id: "img-notes-pic", name: "pic.png", parentId: "f-notes" },
    { id: "img-att-pic", name: "pic.png", parentId: "f-att" },
    { id: "img-unique", name: "solo.png", parentId: "f-other" },
    { id: "img-ambig-a", name: "shared.png", parentId: "f-notes" },
    { id: "img-ambig-b", name: "shared.png", parentId: "f-other" },
    { id: "img-nested-att", name: "custom.webp", parentId: "f-assets-img" },
    { id: "img-case-exact", name: "Case.png", parentId: "f-notes" },
    { id: "img-case-lower", name: "case.png", parentId: "f-notes" },
    { id: "img-unique-case-a", name: "Badge.png", parentId: "f-notes" },
    { id: "img-unique-case-b", name: "badge.png", parentId: "f-other" },
    // Drive duplicates in the same folder: oldest createdTime wins; missing sorts last, then id.
    {
      id: "img-dup-new",
      name: "dup.png",
      parentId: "f-att",
      createdTime: "2026-05-01T00:00:00.000Z",
    },
    {
      id: "img-dup-old",
      name: "dup.png",
      parentId: "f-att",
      createdTime: "2026-01-10T00:00:00.000Z",
    },
    { id: "img-dup-none", name: "dup.png", parentId: "f-att" },
    { id: "img-tie-b", name: "tie.png", parentId: "f-att" },
    { id: "img-tie-a", name: "tie.png", parentId: "f-att" },
  ],
});

describe("resolveAttachmentRef", () => {
  const cases: Array<{
    name: string;
    ref: string;
    noteDir: readonly string[] | null;
    index?: VaultIndex | undefined;
    indexUnavailable?: boolean;
    attachmentsFolder?: string;
    expected: AttachmentResolution;
  }> = [
    {
      name: "note-relative path from subfolder into _attachments",
      ref: "../_attachments/x.png",
      noteDir: ["Notes"],
      expected: { status: "resolved", id: "img-x", src: "/api/files/img-x/blob" },
    },
    {
      name: "note-relative wins over vault-root and attachments folder",
      ref: "pic.png",
      noteDir: ["Notes"],
      expected: { status: "resolved", id: "img-notes-pic", src: "/api/files/img-notes-pic/blob" },
    },
    {
      name: "vault-root wins over attachments folder when note-relative misses",
      ref: "pic.png",
      noteDir: ["Other"],
      expected: { status: "resolved", id: "img-root-pic", src: "/api/files/img-root-pic/blob" },
    },
    {
      name: "attachments folder fallback resolves bare filename",
      ref: "x.png",
      noteDir: ["Notes"],
      expected: { status: "resolved", id: "img-x", src: "/api/files/img-x/blob" },
    },
    {
      name: "attachments folder fallback resolves stale relative path by filename",
      ref: "../_attachments/x.png",
      noteDir: ["Notes", "2026"],
      expected: { status: "resolved", id: "img-x", src: "/api/files/img-x/blob" },
    },
    {
      name: "nested custom attachments folder setting",
      ref: "custom.webp",
      noteDir: ["Notes"],
      attachmentsFolder: "Assets/Images",
      expected: {
        status: "resolved",
        id: "img-nested-att",
        src: "/api/files/img-nested-att/blob",
      },
    },
    {
      name: "unique filename across vault resolves when steps 1-3 miss",
      ref: "solo.png",
      noteDir: ["Notes"],
      expected: { status: "resolved", id: "img-unique", src: "/api/files/img-unique/blob" },
    },
    {
      name: "non-unique filename across vault does not resolve in step 4",
      ref: "shared.png",
      noteDir: [],
      expected: { status: "unresolved", reason: "not_found" },
    },
    {
      name: "leading / resolves from vault root, skipping note-relative",
      ref: "/pic.png",
      noteDir: ["Notes"],
      expected: { status: "resolved", id: "img-root-pic", src: "/api/files/img-root-pic/blob" },
    },
    {
      name: "leading / path to _attachments",
      ref: "/_attachments/x.png",
      noteDir: ["Notes", "2026"],
      expected: { status: "resolved", id: "img-x", src: "/api/files/img-x/blob" },
    },
    {
      name: "legacy /api/files/<id>/blob passes through unchanged even without index",
      ref: "/api/files/img-legacy/blob",
      noteDir: ["Notes"],
      index: undefined,
      expected: {
        status: "resolved",
        id: "img-legacy",
        src: "/api/files/img-legacy/blob",
      },
    },
    {
      name: "legacy /api/files/<id>/thumb with query passes through unchanged",
      ref: "/api/files/img-legacy/thumb?size=400",
      noteDir: null,
      index: undefined,
      expected: {
        status: "resolved",
        id: "img-legacy",
        src: "/api/files/img-legacy/thumb?size=400",
      },
    },
    {
      name: "legacy blob wrapped in angle brackets passes through",
      ref: "</api/files/img-legacy/blob>",
      noteDir: null,
      index: undefined,
      expected: {
        status: "resolved",
        id: "img-legacy",
        src: "/api/files/img-legacy/blob",
      },
    },
    {
      name: ".. past vault root from root note is outside_vault with no fallback",
      ref: "../_attachments/x.png",
      noteDir: [],
      expected: { status: "unresolved", reason: "outside_vault" },
    },
    {
      name: ".. past vault root from subfolder is outside_vault with no fallback",
      ref: "../../x.png",
      noteDir: ["Notes"],
      expected: { status: "unresolved", reason: "outside_vault" },
    },
    {
      name: "leading / with .. past root is outside_vault even with unknown noteDir",
      ref: "/../x.png",
      noteDir: null,
      expected: { status: "unresolved", reason: "outside_vault" },
    },
    {
      name: "percent-encoded .. past root is outside_vault",
      ref: "%2e%2e/%2e%2e/x.png",
      noteDir: ["Notes"],
      expected: { status: "unresolved", reason: "outside_vault" },
    },
    {
      name: "angle-bracket spaced ref (editor raw form)",
      ref: "<../_attachments/my shot.png>",
      noteDir: ["Notes"],
      expected: { status: "resolved", id: "img-spaced", src: "/api/files/img-spaced/blob" },
    },
    {
      name: "percent-encoded spaced ref (normalized URL form)",
      ref: "../_attachments/my%20shot.png",
      noteDir: ["Notes"],
      expected: { status: "resolved", id: "img-spaced", src: "/api/files/img-spaced/blob" },
    },
    {
      name: "literal % in filename (editor raw form)",
      ref: "../_attachments/100%.png",
      noteDir: ["Notes"],
      expected: { status: "resolved", id: "img-pct", src: "/api/files/img-pct/blob" },
    },
    {
      name: "percent-encoded % in filename (normalized URL form)",
      ref: "../_attachments/100%25.png",
      noteDir: ["Notes"],
      expected: { status: "resolved", id: "img-pct", src: "/api/files/img-pct/blob" },
    },
    {
      name: "mixed valid percent escape and literal % falls back piecewise",
      ref: "../_attachments/my%20shot%20100%.png",
      noteDir: ["Notes"],
      expected: {
        status: "resolved",
        id: "img-spaced-pct",
        src: "/api/files/img-spaced-pct/blob",
      },
    },
    {
      name: "non-ASCII raw filename",
      ref: "../_attachments/café.png",
      noteDir: ["Notes"],
      expected: { status: "resolved", id: "img-cafe", src: "/api/files/img-cafe/blob" },
    },
    {
      name: "non-ASCII percent-encoded filename",
      ref: "../_attachments/caf%C3%A9.png",
      noteDir: ["Notes"],
      expected: { status: "resolved", id: "img-cafe", src: "/api/files/img-cafe/blob" },
    },
    {
      name: "query string and fragment are ignored",
      ref: "../_attachments/x.png?width=300#center",
      noteDir: ["Notes"],
      expected: { status: "resolved", id: "img-x", src: "/api/files/img-x/blob" },
    },
    {
      name: "fragment before query is ignored",
      ref: "../_attachments/x.png#top?foo=bar",
      noteDir: ["Notes"],
      expected: { status: "resolved", id: "img-x", src: "/api/files/img-x/blob" },
    },
    {
      name: "exact-case beats case-insensitive match in same folder",
      ref: "Case.png",
      noteDir: ["Notes"],
      expected: {
        status: "resolved",
        id: "img-case-exact",
        src: "/api/files/img-case-exact/blob",
      },
    },
    {
      name: "exact-case beats case-insensitive match in step 4 unique-name",
      ref: "Badge.png",
      noteDir: [],
      expected: {
        status: "resolved",
        id: "img-unique-case-a",
        src: "/api/files/img-unique-case-a/blob",
      },
    },
    {
      name: "case-insensitive fallback matches when exact case is absent",
      ref: "../_ATTACHMENTS/X.PNG",
      noteDir: ["Notes"],
      expected: { status: "resolved", id: "img-x", src: "/api/files/img-x/blob" },
    },
    {
      name: "Drive duplicates in same folder resolve to oldest createdTime",
      ref: "../_attachments/dup.png",
      noteDir: ["Notes"],
      expected: { status: "resolved", id: "img-dup-old", src: "/api/files/img-dup-old/blob" },
    },
    {
      name: "Drive duplicates without createdTime break ties deterministically by id",
      ref: "../_attachments/tie.png",
      noteDir: ["Notes"],
      expected: { status: "resolved", id: "img-tie-a", src: "/api/files/img-tie-a/blob" },
    },
    {
      name: "missing ref returns not_found when index is complete",
      ref: "../_attachments/missing.png",
      noteDir: ["Notes"],
      expected: { status: "unresolved", reason: "not_found" },
    },
    {
      name: "missing ref returns index_truncated when index is truncated",
      ref: "../_attachments/missing.png",
      noteDir: ["Notes"],
      index: makeIndex({
        folders: [{ id: "f-att", name: "_attachments", parentId: "root" }],
        images: [{ id: "img-x", name: "x.png", parentId: "f-att" }],
        truncated: true,
      }),
      expected: { status: "unresolved", reason: "index_truncated" },
    },
    {
      name: "outside_vault still wins over index_truncated",
      ref: "../../missing.png",
      noteDir: ["Notes"],
      index: makeIndex({ truncated: true }),
      expected: { status: "unresolved", reason: "outside_vault" },
    },
    {
      name: "undefined index yields pending for relative refs",
      ref: "../_attachments/x.png",
      noteDir: ["Notes"],
      index: undefined,
      expected: { status: "pending" },
    },
    {
      name: "undefined index with indexUnavailable yields index_unavailable for relative refs",
      ref: "../_attachments/x.png",
      noteDir: ["Notes"],
      index: undefined,
      indexUnavailable: true,
      expected: { status: "unresolved", reason: "index_unavailable" },
    },
    {
      name: "legacy link still resolves when index is unavailable",
      ref: "/api/files/legacy-1/blob",
      noteDir: ["Notes"],
      index: undefined,
      indexUnavailable: true,
      expected: { status: "resolved", id: "legacy-1", src: "/api/files/legacy-1/blob" },
    },
    {
      name: "outside_vault still wins over indexUnavailable",
      ref: "../../secret.png",
      noteDir: ["Notes"],
      index: undefined,
      indexUnavailable: true,
      expected: { status: "unresolved", reason: "outside_vault" },
    },
    {
      name: "https URL is external",
      ref: "https://example.com/a.png",
      noteDir: ["Notes"],
      expected: { status: "external" },
    },
    {
      name: "protocol-relative // URL is external",
      ref: "//evil.example/y.png",
      noteDir: ["Notes"],
      expected: { status: "external" },
    },
    {
      name: "javascript: URL is external",
      ref: "javascript:alert(1)",
      noteDir: ["Notes"],
      expected: { status: "external" },
    },
    {
      name: "data: URL is external",
      ref: "data:image/png;base64,AAAA",
      noteDir: ["Notes"],
      expected: { status: "external" },
    },
  ];

  for (const row of cases) {
    it(row.name, () => {
      const actual = resolveAttachmentRef({
        ref: row.ref,
        noteDir: row.noteDir,
        index: "index" in row ? row.index : VAULT,
        indexUnavailable: row.indexUnavailable,
        attachmentsFolder: row.attachmentsFolder ?? "_attachments",
      });
      expect(actual).toEqual(row.expected);
    });
  }

  it("formats human-readable labels for every unresolved reason", () => {
    expect(unresolvedReasonLabel("not_found")).toBe("Image not found");
    expect(unresolvedReasonLabel("outside_vault")).toBe("Image outside vault");
    expect(unresolvedReasonLabel("index_truncated")).toBe("Image index truncated");
    expect(unresolvedReasonLabel("index_unavailable")).toBe("Image index unavailable");
  });
});

describe("formatImageReference and relativeReference", () => {
  it("computes relative paths across directories and falls back to / when noteDir is null", () => {
    expect(relativeReference([], ["_attachments", "x.png"])).toBe("_attachments/x.png");
    expect(relativeReference(["Notes"], ["_attachments", "x.png"])).toBe("../_attachments/x.png");
    expect(relativeReference(["Notes", "2026"], ["Notes", "pic.png"])).toBe("../pic.png");
    expect(relativeReference(["Notes"], ["Notes", "pic.png"])).toBe("pic.png");
    expect(relativeReference(null, ["_attachments", "x.png"])).toBe("/_attachments/x.png");
    expect(relativeReference(null, ["a#", "b?%.png"])).toBe("/a%23/b%3F%25.png");
    expect(relativeReference(["Notes"], ["Notes", "Re: pic.png"])).toBe("Re%3A pic.png");
    expect(relativeReference(["Notes"], ["Notes", "2026 10:30.png"])).toBe("2026 10:30.png");
  });

  it("wraps paths containing spaces or parentheses in angle brackets", () => {
    expect(formatImageReference("shot", "../_attachments/shot.png")).toBe(
      "![shot](../_attachments/shot.png)",
    );
    expect(formatImageReference("my shot", "../_attachments/my shot.png")).toBe(
      "![my shot](<../_attachments/my shot.png>)",
    );
    expect(formatImageReference("shot (1)", "_attachments/shot (1).png")).toBe(
      "![shot (1)](<_attachments/shot (1).png>)",
    );
    expect(formatImageReference("a [b]", "_attachments/x.png")).toBe(
      "![a \\[b\\]](_attachments/x.png)",
    );
  });
});

describe("hasResolvableImageRef", () => {
  it("detects non-legacy, non-external image references outside code", () => {
    expect(hasResolvableImageRef("Plain text")).toBe(false);
    expect(hasResolvableImageRef("![a](/api/files/img-1/blob)")).toBe(false);
    expect(hasResolvableImageRef("![a](https://example.com/a.png)")).toBe(false);
    expect(hasResolvableImageRef("![Uploading shot.png…]()")).toBe(false);
    expect(hasResolvableImageRef("`![a](../_attachments/x.png)`")).toBe(false);
    expect(hasResolvableImageRef("```\n![a](../_attachments/x.png)\n```")).toBe(false);
    expect(hasResolvableImageRef("![a](../_attachments/x.png)")).toBe(true);
    expect(hasResolvableImageRef("![a](<../_attachments/my shot.png>)")).toBe(true);
    expect(hasResolvableImageRef("![a](/_attachments/x.png)")).toBe(true);
    expect(hasResolvableImageRef("![[x.png]]")).toBe(false);
  });
});

describe("parseImageEmbed and hasImageEmbed", () => {
  it.each([
    { target: "pixel.png", alias: undefined, expected: { ref: "pixel.png", alt: "pixel.png" } },
    { target: "PHOTO.JPG", alias: undefined, expected: { ref: "PHOTO.JPG", alt: "PHOTO.JPG" } },
    {
      target: "pic.jpeg",
      alias: "300",
      expected: { ref: "pic.jpeg", alt: "pic.jpeg", width: 300 },
    },
    {
      target: "shot.webp",
      alias: "400x200",
      expected: { ref: "shot.webp", alt: "shot.webp", width: 400 },
    },
    {
      target: "anim.GIF",
      alias: "200X100",
      expected: { ref: "anim.GIF", alt: "anim.GIF", width: 200 },
    },
    {
      target: "_attachments/pixel.png",
      alias: undefined,
      expected: { ref: "_attachments/pixel.png", alt: "pixel.png" },
    },
    {
      target: "pixel.png",
      alias: "Diagram caption",
      expected: { ref: "pixel.png", alt: "Diagram caption" },
    },
    {
      target: "pixel.png",
      alias: "0",
      expected: { ref: "pixel.png", alt: "0" },
    },
    {
      target: "100%.png",
      alias: undefined,
      expected: { ref: "100%.png", alt: "100%.png" },
    },
    {
      target: "pixel.png?v=1",
      alias: "250",
      expected: { ref: "pixel.png?v=1", alt: "pixel.png", width: 250 },
    },
    { target: "Note", alias: undefined, expected: null },
    { target: "Note.md", alias: undefined, expected: null },
    { target: "doc.pdf", alias: undefined, expected: null },
    { target: "", alias: undefined, expected: null },
  ])("parseImageEmbed($target, $alias)", ({ target, alias, expected }) => {
    expect(parseImageEmbed(target, alias)).toEqual(expected);
  });

  it("detects non-external image embeds outside code and frontmatter", () => {
    expect(hasImageEmbed("Plain text")).toBe(false);
    expect(hasImageEmbed("![a](../_attachments/x.png)")).toBe(false);
    expect(hasImageEmbed("[[pixel.png]]")).toBe(false);
    expect(hasImageEmbed("![[Note]]")).toBe(false);
    expect(hasImageEmbed("![[Note.md]]")).toBe(false);
    expect(hasImageEmbed("![[https://example.com/a.png]]")).toBe(false);
    expect(hasImageEmbed("`![[pixel.png]]`")).toBe(false);
    expect(hasImageEmbed("```\n![[pixel.png]]\n```")).toBe(false);
    expect(hasImageEmbed("---\ncover: ![[pixel.png]]\n---\nBody")).toBe(false);
    expect(hasImageEmbed("![[pixel.png]]")).toBe(true);
    expect(hasImageEmbed("![[pixel.png|300]]")).toBe(true);
    expect(hasImageEmbed("![[PHOTO.JPG]]")).toBe(true);
    expect(hasImageEmbed("![[pixel.png?v=1]]")).toBe(true);
  });
});

describe("rewriteAttachmentRefs", () => {
  it("keeps a reference to an image with #, ? or % in its name working after a move (#226)", () => {
    const index = makeIndex({
      folders: [
        { id: "att", name: "_attachments", parentId: "root" },
        { id: "notes", name: "Notes", parentId: "root" },
      ],
      images: [{ id: "img", name: "C# 50%25?.png", parentId: "att" }],
    });
    const result = rewriteAttachmentRefs("![x](<_attachments/C%23 50%2525%3F.png>)", {
      fromDir: [],
      toDir: ["Notes"],
      index,
      attachmentsFolder: "_attachments",
    });
    expect(result.text).toBe("![x](<../_attachments/C%23 50%2525%3F.png>)");
  });

  it("rewrites note-relative refs on folder move, preserves titles, and skips /, legacy, external, and code", () => {
    const text = [
      '![x](_attachments/x.png "Hero")',
      "![spaced](<_attachments/my shot.png>)",
      "![root](/_attachments/x.png)",
      "![legacy](/api/files/img-x/blob)",
      "![ext](https://example.com/a.png)",
      "`![inline](_attachments/x.png)`",
      "```md",
      "![fenced](_attachments/x.png)",
      "```",
    ].join("\n");

    const result = rewriteAttachmentRefs(text, {
      fromDir: [],
      toDir: ["Notes"],
      index: VAULT,
      attachmentsFolder: "_attachments",
    });

    expect(result.count).toBe(2);
    expect(result.text).toBe(
      [
        '![x](../_attachments/x.png "Hero")',
        "![spaced](<../_attachments/my shot.png>)",
        "![root](/_attachments/x.png)",
        "![legacy](/api/files/img-x/blob)",
        "![ext](https://example.com/a.png)",
        "`![inline](_attachments/x.png)`",
        "```md",
        "![fenced](_attachments/x.png)",
        "```",
      ].join("\n"),
    );
  });

  it("is a no-op when fromDir equals toDir (rename in place)", () => {
    const text = "![x](../_attachments/x.png)\n";
    expect(
      rewriteAttachmentRefs(text, {
        fromDir: ["Notes"],
        toDir: ["Notes"],
        index: VAULT,
        attachmentsFolder: "_attachments",
      }),
    ).toEqual({ text, count: 0 });
  });

  it("property: every (fromDir, toDir, target, refStyle) resolves to the exact same id after move", () => {
    const propIndex = makeIndex({
      folders: [
        { id: "f-att", name: "_attachments", parentId: "root" },
        { id: "f-a", name: "Alpha", parentId: "root" },
        { id: "f-a-sub", name: "Nested", parentId: "f-a" },
        { id: "f-b", name: "Beta", parentId: "root" },
      ],
      images: [
        { id: "img-att-1", name: "diagram.png", parentId: "f-att" },
        { id: "img-att-spaced", name: "screen shot (1).png", parentId: "f-att" },
        { id: "img-att-utf8", name: "café.png", parentId: "f-att" },
        { id: "img-root", name: "cover.png", parentId: "root" },
        { id: "img-alpha", name: "cover.png", parentId: "f-a" },
        { id: "img-beta", name: "cover.png", parentId: "f-b" },
        { id: "img-unique", name: "only.webp", parentId: "f-a-sub" },
      ],
    });

    const dirs: Array<readonly string[]> = [[], ["Alpha"], ["Alpha", "Nested"], ["Beta"]];
    const targets: Array<{ id: string; segs: readonly string[] }> = [
      { id: "img-att-1", segs: ["_attachments", "diagram.png"] },
      { id: "img-att-spaced", segs: ["_attachments", "screen shot (1).png"] },
      { id: "img-att-utf8", segs: ["_attachments", "café.png"] },
      { id: "img-root", segs: ["cover.png"] },
      { id: "img-alpha", segs: ["Alpha", "cover.png"] },
      { id: "img-beta", segs: ["Beta", "cover.png"] },
      { id: "img-unique", segs: ["Alpha", "Nested", "only.webp"] },
    ];

    const extractRef = (md: string): string => {
      const m = /^!\[[^\]]*\]\((<[^>]+>|(?:[^\s()]|\([^()\s]*\))+)(?:\s+"[^"]*")?\)$/.exec(
        md.trim(),
      );
      if (m === null) {
        throw new Error(`Unexpected markdown image: ${md}`);
      }
      return m[1];
    };

    let checked = 0;
    for (const fromDir of dirs) {
      for (const toDir of dirs) {
        for (const target of targets) {
          const relPath = relativeReference(fromDir, target.segs);
          const rootedPath = `/${target.segs.join("/")}`;
          const bareName = target.segs[target.segs.length - 1];
          const encodedRel = relPath.split("/").map(encodeURIComponent).join("/");
          const candidates = [
            formatImageReference("alt", relPath),
            `${formatImageReference("alt", relPath).slice(0, -1)} "title")`,
            `![alt](${encodedRel})`,
            formatImageReference("alt", rootedPath),
            formatImageReference("alt", bareName),
            `![alt](/api/files/${target.id}/blob)`,
          ];

          for (const md of candidates) {
            const beforeRef = extractRef(md);
            const before = resolveAttachmentRef({
              ref: beforeRef,
              noteDir: fromDir,
              index: propIndex,
              attachmentsFolder: "_attachments",
            });
            if (before.status !== "resolved") {
              continue;
            }
            const rewritten = rewriteAttachmentRefs(md, {
              fromDir,
              toDir,
              index: propIndex,
              attachmentsFolder: "_attachments",
            });
            const afterRef = extractRef(rewritten.text);
            const after = resolveAttachmentRef({
              ref: afterRef,
              noteDir: toDir,
              index: propIndex,
              attachmentsFolder: "_attachments",
            });
            expect(
              after,
              `from=${fromDir.join("/")} to=${toDir.join("/")} md=${md} rewritten=${rewritten.text}`,
            ).toEqual({
              status: "resolved",
              id: before.id,
              src: before.src,
            });
            checked += 1;
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(300);
  });
});

describe("pickOldest and collectLegacyAttachmentIds", () => {
  it("picks oldest createdTime (missing last), breaking ties lexicographically by id", () => {
    expect(
      pickOldest([
        { id: "b", createdTime: "2026-01-02T00:00:00.000Z" },
        { id: "a", createdTime: "2026-01-01T00:00:00.000Z" },
        { id: "c" },
      ]).id,
    ).toBe("a");
    expect(
      pickOldest([
        { id: "b", createdTime: "2026-01-01T00:00:00.000Z" },
        { id: "a", createdTime: "2026-01-01T00:00:00.000Z" },
      ]).id,
    ).toBe("a");
    expect(pickOldest([{ id: "z" }, { id: "m" }]).id).toBe("m");
    expect(
      [
        { id: "z" },
        { id: "b", createdTime: "2026-01-02T00:00:00.000Z" },
        { id: "m" },
        { id: "a", createdTime: "2026-01-01T00:00:00.000Z" },
      ]
        .sort(compareOldestFirst)
        .map((e) => e.id),
    ).toEqual(["a", "b", "m", "z"]);
  });

  it("collects legacy blob and thumb image ids outside code blocks and inline code", () => {
    const md = [
      "![a](/api/files/id-1/blob)",
      "![b](/api/files/id-2/thumb?size=400)",
      "`![inline](/api/files/id-inline/blob)`",
      "```md",
      "![fence](/api/files/id-fence/blob)",
      "```",
      "[non-image](/api/files/id-link/blob)",
      "![rel](../_attachments/x.png)",
    ].join("\n");
    expect(collectLegacyAttachmentIds(md)).toEqual(["id-1", "id-2"]);
  });
});

describe("convertLegacyAttachmentRefs", () => {
  const CONVERT_VAULT = makeIndex({
    folders: [
      { id: "f-att", name: "_attachments", parentId: "root" },
      { id: "f-notes", name: "Notes", parentId: "root" },
    ],
    images: [
      { id: "img-x", name: "x.png", parentId: "f-att", createdTime: "2026-01-01T00:00:00.000Z" },
      {
        id: "img-spaced",
        name: "my shot.png",
        parentId: "f-att",
        createdTime: "2026-01-02T00:00:00.000Z",
      },
      {
        id: "img-special",
        name: "50% #1?.png",
        parentId: "f-att",
        createdTime: "2026-01-03T00:00:00.000Z",
      },
      {
        id: "img-dup-old",
        name: "dup.png",
        parentId: "f-att",
        createdTime: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "img-dup-new",
        name: "dup.png",
        parentId: "f-att",
        createdTime: "2026-02-01T00:00:00.000Z",
      },
    ],
  });

  const cases: Array<{
    name: string;
    noteDir: readonly string[];
    input: string;
    expectedText: string;
    expectedConverted: number;
    expectedUnresolved: readonly string[];
  }> = [
    {
      name: "converts blob url to relative path from subfolder",
      noteDir: ["Notes"],
      input: "![x](/api/files/img-x/blob)",
      expectedText: "![x](../_attachments/x.png)",
      expectedConverted: 1,
      expectedUnresolved: [],
    },
    {
      name: "converts thumb url and drops query string",
      noteDir: [],
      input: "![x](/api/files/img-x/thumb?size=400)",
      expectedText: "![x](_attachments/x.png)",
      expectedConverted: 1,
      expectedUnresolved: [],
    },
    {
      name: "wraps spaced names in angle brackets",
      noteDir: ["Notes"],
      input: "![shot](/api/files/img-spaced/blob)",
      expectedText: "![shot](<../_attachments/my shot.png>)",
      expectedConverted: 1,
      expectedUnresolved: [],
    },
    {
      name: "percent-encodes %, # and ? in filenames so converted paths re-resolve",
      noteDir: ["Notes"],
      input: "![special](/api/files/img-special/blob)",
      expectedText: "![special](<../_attachments/50%25 %231%3F.png>)",
      expectedConverted: 1,
      expectedUnresolved: [],
    },
    {
      name: "leaves unknown id unchanged and reports it",
      noteDir: ["Notes"],
      input: "![gone](/api/files/img-missing/blob)",
      expectedText: "![gone](/api/files/img-missing/blob)",
      expectedConverted: 0,
      expectedUnresolved: ["/api/files/img-missing/blob"],
    },
    {
      name: "leaves unrenamed newer duplicate unconverted because relative path resolves to oldest",
      noteDir: ["Notes"],
      input: "![new](/api/files/img-dup-new/blob)",
      expectedText: "![new](/api/files/img-dup-new/blob)",
      expectedConverted: 0,
      expectedUnresolved: ["/api/files/img-dup-new/blob"],
    },
    {
      name: "skips inline code, fenced code blocks, and non-image links",
      noteDir: ["Notes"],
      input: [
        "`![a](/api/files/img-x/blob)`",
        "```md",
        "![b](/api/files/img-x/blob)",
        "```",
        "[link](/api/files/img-x/blob)",
        "![real](/api/files/img-x/blob)",
      ].join("\n"),
      expectedText: [
        "`![a](/api/files/img-x/blob)`",
        "```md",
        "![b](/api/files/img-x/blob)",
        "```",
        "[link](/api/files/img-x/blob)",
        "![real](../_attachments/x.png)",
      ].join("\n"),
      expectedConverted: 1,
      expectedUnresolved: [],
    },
  ];

  for (const row of cases) {
    it(row.name, () => {
      const first = convertLegacyAttachmentRefs(row.input, {
        noteDir: row.noteDir,
        index: CONVERT_VAULT,
        attachmentsFolder: "_attachments",
      });
      expect(first.text).toBe(row.expectedText);
      expect(first.converted).toBe(row.expectedConverted);
      expect(first.unresolved).toEqual(row.expectedUnresolved);

      // Idempotence: running conversion a second time changes nothing.
      const second = convertLegacyAttachmentRefs(first.text, {
        noteDir: row.noteDir,
        index: CONVERT_VAULT,
        attachmentsFolder: "_attachments",
      });
      expect(second.text).toBe(first.text);
      expect(second.converted).toBe(0);
    });
  }
});

describe("repairAttachmentRefs", () => {
  const REPAIR_VAULT = makeIndex({
    folders: [
      { id: "f-att", name: "_attachments", parentId: "root" },
      { id: "f-notes", name: "Notes", parentId: "root" },
      { id: "f-other", name: "Other", parentId: "root" },
    ],
    images: [
      { id: "img-x", name: "x.png", parentId: "f-att" },
      { id: "img-spaced", name: "my shot.png", parentId: "f-att" },
      { id: "img-unique", name: "solo.png", parentId: "f-other" },
      { id: "img-special", name: "50% #1?.png", parentId: "f-other" },
    ],
  });

  const cases: Array<{
    name: string;
    noteDir: readonly string[];
    input: string;
    expectedText: string;
    expectedRepaired: number;
  }> = [
    {
      name: "repairs vault_root fallback from subfolder to note-relative",
      noteDir: ["Notes"],
      input: "![x](_attachments/x.png)",
      expectedText: "![x](../_attachments/x.png)",
      expectedRepaired: 1,
    },
    {
      name: "repairs attachments_folder fallback to note-relative",
      noteDir: ["Notes"],
      input: "![shot](<my shot.png>)",
      expectedText: "![shot](<../_attachments/my shot.png>)",
      expectedRepaired: 1,
    },
    {
      name: "repairs unique_name fallback to note-relative",
      noteDir: ["Notes"],
      input: "![solo](solo.png)",
      expectedText: "![solo](../Other/solo.png)",
      expectedRepaired: 1,
    },
    {
      name: "repairs special-char filename resolved via unique_name fallback",
      noteDir: ["Notes"],
      input: "![s](<50%25 %231%3F.png>)",
      expectedText: "![s](<../Other/50%25 %231%3F.png>)",
      expectedRepaired: 1,
    },
    {
      name: "repairs /-rooted reference that only resolves via attachments_folder fallback",
      noteDir: ["Notes"],
      input: "![old](/old/x.png)\n![bare](/x.png)",
      expectedText: "![old](../_attachments/x.png)\n![bare](../_attachments/x.png)",
      expectedRepaired: 2,
    },
    {
      name: "repairs /-rooted reference that only resolves via unique_name fallback",
      noteDir: ["Notes"],
      input: "![old](/old/solo.png)\n![bare](/solo.png)",
      expectedText: "![old](../Other/solo.png)\n![bare](../Other/solo.png)",
      expectedRepaired: 2,
    },
    {
      name: "leaves note_relative, valid vault_root /-rooted, legacy, external, broken, and code untouched",
      noteDir: ["Notes"],
      input: [
        "![ok](../_attachments/x.png)",
        "![root](/_attachments/x.png)",
        "![legacy](/api/files/img-x/blob)",
        "![ext](https://example.com/a.png)",
        "![missing](nope.png)",
        "`![code](solo.png)`",
        "```md",
        "![fence](solo.png)",
        "```",
        "[note](other.md)",
      ].join("\n"),
      expectedText: [
        "![ok](../_attachments/x.png)",
        "![root](/_attachments/x.png)",
        "![legacy](/api/files/img-x/blob)",
        "![ext](https://example.com/a.png)",
        "![missing](nope.png)",
        "`![code](solo.png)`",
        "```md",
        "![fence](solo.png)",
        "```",
        "[note](other.md)",
      ].join("\n"),
      expectedRepaired: 0,
    },
  ];

  for (const row of cases) {
    it(row.name, () => {
      const first = repairAttachmentRefs(row.input, {
        noteDir: row.noteDir,
        index: REPAIR_VAULT,
        attachmentsFolder: "_attachments",
      });
      expect(first.text).toBe(row.expectedText);
      expect(first.repaired).toBe(row.expectedRepaired);

      // Idempotence: running repair a second time changes nothing.
      const second = repairAttachmentRefs(first.text, {
        noteDir: row.noteDir,
        index: REPAIR_VAULT,
        attachmentsFolder: "_attachments",
      });
      expect(second.text).toBe(first.text);
      expect(second.repaired).toBe(0);
    });
  }
});
