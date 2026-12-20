import { describe, expect, it } from "vite-plus/test";
import { resolveNoteLink } from "./noteLinks";
import {
  backlinkContexts,
  noteStem,
  parseWikilinks,
  resolveWikilink,
  rewriteWikilinks,
  type VaultNote,
} from "./wikilinks";

const NOTES: VaultNote[] = [
  { id: "a", name: "Alpha.md", path: [] },
  { id: "b", name: "Beta.md", path: ["Projects"] },
  { id: "b2", name: "beta.md", path: ["Archive", "Old"] },
  { id: "c", name: "Gamma.MD", path: ["Projects", "Deep"] },
];

describe("parseWikilinks", () => {
  it("parses targets, headings, aliases and folder paths with their offsets", () => {
    const text =
      "See [[Alpha]], [[Beta|the beta]], [[Gamma#Intro]] and [[Projects/Beta#Plan|plan]].";
    const links = parseWikilinks(text);
    expect(links.map(({ target, heading, alias }) => ({ target, heading, alias }))).toEqual([
      { target: "Alpha", heading: undefined, alias: undefined },
      { target: "Beta", heading: undefined, alias: "the beta" },
      { target: "Gamma", heading: "Intro", alias: undefined },
      { target: "Projects/Beta", heading: "Plan", alias: "plan" },
    ]);
    for (const link of links) {
      expect(text.slice(link.from, link.to)).toBe(link.raw);
      expect(text.slice(link.targetFrom, link.targetTo)).toBe(link.target);
    }
  });

  it("ignores links inside fenced code blocks and inline code spans", () => {
    const text = [
      "[[Alpha]] `[[Nope]]` ``a [[Nope]] b``",
      "```",
      "[[InFence]]",
      "```",
      "~~~~md",
      "[[Tilde]]",
      "~~~~",
      "after [[Beta]]",
    ].join("\r\n");
    expect(parseWikilinks(text).map((l) => l.target)).toEqual(["Alpha", "Beta"]);
  });

  it("skips empty and multi-line brackets", () => {
    expect(parseWikilinks("[[]] [[ ]] [[a\nb]]")).toEqual([]);
  });
});

describe("resolveWikilink", () => {
  it("matches the stem case-insensitively and prefers the shortest path", () => {
    expect(resolveWikilink("alpha", NOTES)?.id).toBe("a");
    expect(resolveWikilink("BETA", NOTES)?.id).toBe("b");
    expect(resolveWikilink("gamma.md", NOTES)?.id).toBe("c");
  });

  it("disambiguates with a folder path suffix", () => {
    expect(resolveWikilink("Old/Beta", NOTES)?.id).toBe("b2");
    expect(resolveWikilink("archive/old/beta", NOTES)?.id).toBe("b2");
    expect(resolveWikilink("Deep/Gamma", NOTES)?.id).toBe("c");
    expect(resolveWikilink("Elsewhere/Gamma", NOTES)).toBeNull();
  });

  it("prefers a note in the linking note's own folder", () => {
    expect(resolveWikilink("beta", NOTES, ["Archive", "Old"])?.id).toBe("b2");
  });

  it("answers null for unknown targets", () => {
    expect(resolveWikilink("Missing", NOTES)).toBeNull();
    expect(noteStem("Gamma.MD")).toBe("Gamma");
  });
});

describe("rewriteWikilinks", () => {
  it("renames only the target bytes, keeping folders, headings, aliases and line endings", () => {
    const text = "- [[Beta]]\r\n- [[projects/beta#Plan|alias]]\r\n- `[[Beta]]`\r\n- [[Alpha]]\r\n";
    const result = rewriteWikilinks(
      text,
      (link) => resolveWikilink(link.target, NOTES)?.id === "b",
      "Delta",
    );
    expect(result.count).toBe(2);
    expect(result.text).toBe(
      "- [[Delta]]\r\n- [[projects/Delta#Plan|alias]]\r\n- `[[Beta]]`\r\n- [[Alpha]]\r\n",
    );
  });

  it("keeps an explicit .md suffix and leaves text alone when nothing matches", () => {
    expect(rewriteWikilinks("[[Beta.md]]", () => true, "Delta").text).toBe("[[Delta.md]]");
    const untouched = rewriteWikilinks("[[Alpha]]", () => false, "Delta");
    expect(untouched).toEqual({ text: "[[Alpha]]", count: 0 });
  });
});

describe("backlinkContexts", () => {
  it("returns the trimmed line around every matching link", () => {
    const text = "# Title\n\n  - todo with [[Beta]] here\nnothing\n[[Alpha]] and [[beta|b]]\n";
    const contexts = backlinkContexts(text, (link) => link.target.toLowerCase() === "beta");
    expect(contexts).toEqual([
      { line: 3, text: "- todo with [[Beta]] here" },
      { line: 5, text: "[[Alpha]] and [[beta|b]]" },
    ]);
  });
});

describe("resolveNoteLink", () => {
  const vault: VaultNote[] = [
    { id: "root-alpha", name: "Alpha.md", path: [] },
    { id: "spaced", name: "My Note.md", path: ["Projects"] },
    { id: "work-plan", name: "Plan.md", path: ["Work"] },
    { id: "home-plan", name: "Plan.md", path: ["Home"] },
    { id: "deep-solo", name: "Solo.md", path: ["Projects", "Deep"] },
    { id: "case-exact", name: "Case.md", path: ["Work"] },
    { id: "case-lower", name: "case.md", path: ["Work"] },
  ];

  it.each([
    {
      name: "resolves note-relative link with ..",
      href: "../Work/Plan.md",
      from: ["Home"],
      expected: { status: "resolved", id: "work-plan", step: "note_relative", heading: undefined },
    },
    {
      name: "resolves same-folder note-relative link over other folders",
      href: "Plan.md",
      from: ["Home"],
      expected: { status: "resolved", id: "home-plan", step: "note_relative", heading: undefined },
    },
    {
      name: "resolves vault-root link with leading /",
      href: "/Work/Plan.md",
      from: ["Home"],
      expected: { status: "resolved", id: "work-plan", step: "vault_root", heading: undefined },
    },
    {
      name: "resolves vault-root path without leading / when note-relative misses",
      href: "Work/Plan.md",
      from: ["Home"],
      expected: { status: "resolved", id: "work-plan", step: "vault_root", heading: undefined },
    },
    {
      name: "resolves unique note name across vault",
      href: "Solo.md",
      from: ["Home"],
      expected: { status: "resolved", id: "deep-solo", step: "unique_name", heading: undefined },
    },
    {
      name: "resolves angle-bracketed path with spaces",
      href: "<../Projects/My Note.md>",
      from: ["Home"],
      expected: { status: "resolved", id: "spaced", step: "note_relative", heading: undefined },
    },
    {
      name: "resolves percent-encoded spaces",
      href: "../Projects/My%20Note.md",
      from: ["Home"],
      expected: { status: "resolved", id: "spaced", step: "note_relative", heading: undefined },
    },
    {
      name: "extracts and decodes #Heading fragment while ignoring query string",
      href: "../Work/Plan.md?ref=1#Key%20Risks",
      from: ["Home"],
      expected: {
        status: "resolved",
        id: "work-plan",
        step: "note_relative",
        heading: "Key Risks",
      },
    },
    {
      name: "prefers exact case and falls back to case-insensitive",
      href: "Case.md",
      from: ["Work"],
      expected: { status: "resolved", id: "case-exact", step: "note_relative", heading: undefined },
    },
    {
      name: "falls back to case-insensitive path and unique name",
      href: "../projects/MY NOTE.MD",
      from: ["Home"],
      expected: { status: "resolved", id: "spaced", step: "note_relative", heading: undefined },
    },
    {
      name: "falls back to case-insensitive unique note name",
      href: "solo.md",
      from: ["Home"],
      expected: { status: "resolved", id: "deep-solo", step: "unique_name", heading: undefined },
    },
    {
      name: "leaves .. past vault root unresolved without fallback",
      href: "../../Alpha.md",
      from: ["Home"],
      expected: { status: "unresolved", reason: "outside_vault" },
    },
    {
      name: "leaves /.. past vault root unresolved without fallback",
      href: "/../Alpha.md",
      from: ["Home"],
      expected: { status: "unresolved", reason: "outside_vault" },
    },
    {
      name: "leaves missing .md note unresolved",
      href: "../Missing.md",
      from: ["Home"],
      expected: { status: "unresolved", reason: "not_found" },
    },
    {
      name: "leaves ambiguous bare filename unresolved",
      href: "Plan.md",
      from: ["Projects"],
      expected: { status: "unresolved", reason: "not_found" },
    },
    {
      name: "treats external https link as not a note link",
      href: "https://example.com/Plan.md",
      from: ["Home"],
      expected: { status: "not_a_note_link" },
    },
    {
      name: "treats mailto link as not a note link",
      href: "mailto:user@example.com",
      from: ["Home"],
      expected: { status: "not_a_note_link" },
    },
    {
      name: "treats anchor-only link as not a note link",
      href: "#Heading",
      from: ["Home"],
      expected: { status: "not_a_note_link" },
    },
    {
      name: "treats non-.md relative link as not a note link",
      href: "../_attachments/pixel.png",
      from: ["Home"],
      expected: { status: "not_a_note_link" },
    },
  ])("$name", ({ href, from, expected }) => {
    const result = resolveNoteLink(href, vault, from);
    if (result.status === "resolved") {
      expect({
        status: result.status,
        id: result.note.id,
        step: result.step,
        heading: result.heading,
      }).toEqual(expected);
    } else {
      expect(result).toEqual(expected);
    }
  });
});
