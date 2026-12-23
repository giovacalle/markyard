import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import type { DriveNode } from "./api";
import {
  findMarkdownDestinations,
  formatDestination,
  relativeReference,
} from "./attachmentResolver";
import {
  findBacklinks,
  findHeading,
  planLinkRewrites,
  planMoveLinkRewrites,
  updateLinksAfterRename,
  updateNoteLinksAfterMove,
} from "./linkIndex";
import { resolveNoteLink, rewriteIncomingNoteLinks, rewriteOutgoingNoteLinks } from "./noteLinks";
import { registerOpenDocument } from "./openDocument";
import type { SyncQueue } from "./syncQueue";
import { childrenKey } from "./treeCache";
import type { VaultDocument } from "./vaultDocuments";
import type { VaultNote } from "./wikilinks";

const doc = (id: string, name: string, path: string[], text: string): VaultDocument => ({
  id,
  name,
  path,
  folderId: path.join("/") || "root",
  text,
  revision: `rev-${id}`,
});

const DOCS = [
  doc("target", "Plan.md", ["Work"], "# Plan\nlinks to [[Plan]] itself\n"),
  doc("other-plan", "Plan.md", ["Home"], "home plan"),
  doc("a", "Alpha.md", [], "- see [[Work/Plan|the plan]]\n- [[Home/Plan]]\n"),
  doc("b", "Beta.md", ["Work"], "Intro\r\n  * [[plan#Risks]] matters\r\n"),
  doc("c", "Gamma.md", [], "`[[Work/Plan]]` only in code"),
];

/** The ids of the notes the Markdown links of `text` resolve to. */
const linkedNotes = (text: string, notes: readonly VaultNote[], dir: readonly string[]) =>
  findMarkdownDestinations(text, text, "link").map(({ rawDest }) => {
    const link = resolveNoteLink(rawDest, notes, dir);
    return link.status === "resolved" ? link.note.id : link.status;
  });

describe("findBacklinks", () => {
  it("lists every other note linking to the target with the linking lines", () => {
    const links = findBacklinks("target", DOCS, DOCS);
    expect(links.map((l) => [l.note.id, l.contexts])).toEqual([
      ["a", [{ line: 1, text: "- see [[Work/Plan|the plan]]" }]],
      ["b", [{ line: 2, text: "* [[plan#Risks]] matters" }]],
    ]);
  });

  it("compares each link only with the notes that share the target's name", () => {
    let nameReads = 0;
    const others = Array.from({ length: 100 }, (_, i) => ({
      id: `other-${i}`,
      get name() {
        nameReads += 1;
        return `Other ${i}.md`;
      },
      path: [],
    }));
    const links = Array.from({ length: 50 }, (_, i) => `[[Other ${i}]] and [[Work/Plan]]`);
    const docs = [...DOCS, doc("many", "Many.md", [], links.join("\n"))];

    const found = findBacklinks("target", docs, [...DOCS, ...others]);
    expect(found.find((link) => link.note.id === "many")?.contexts).toHaveLength(50);
    expect(nameReads).toBeLessThanOrEqual(2 * others.length);
  });
});

describe("planLinkRewrites", () => {
  it("rewrites links resolving to the renamed note, byte for byte elsewhere", () => {
    const edits = planLinkRewrites("target", "Roadmap.md", DOCS, DOCS);
    expect(edits.map((e) => [e.doc.id, e.text])).toEqual([
      ["a", "- see [[Work/Roadmap|the plan]]\n- [[Home/Plan]]\n"],
      ["b", "Intro\r\n  * [[Roadmap#Risks]] matters\r\n"],
    ]);
  });

  it("rewrites relative note links and combines wikilinks + relative links into a single edit", () => {
    const docs = [
      doc("target", "Plan.md", ["Work"], "# Plan\n"),
      doc("other-plan", "Plan.md", ["Home"], "# Home plan\n"),
      doc(
        "only-md",
        "Notes.md",
        ["Home"],
        [
          '- [work](../Work/Plan.md#Risks "Important")',
          "- [rooted](/Work/Plan.md)",
          "- [home](Plan.md)",
          "- `[code](../Work/Plan.md)`",
          "```",
          "[fenced](../Work/Plan.md)",
          "```",
        ].join("\n"),
      ),
      doc(
        "both",
        "Mixed.md",
        [],
        "See [[Work/Plan|the plan]] and [md link](Work/Plan.md#Intro).\r\n",
      ),
    ];

    const edits = planLinkRewrites("target", "My Roadmap.md", docs, docs);
    expect(edits.map((e) => [e.doc.id, e.text])).toEqual([
      [
        "only-md",
        [
          '- [work](<../Work/My Roadmap.md#Risks> "Important")',
          "- [rooted](</Work/My Roadmap.md>)",
          "- [home](Plan.md)",
          "- `[code](../Work/Plan.md)`",
          "```",
          "[fenced](../Work/Plan.md)",
          "```",
        ].join("\n"),
      ],
      ["both", "See [[Work/My Roadmap|the plan]] and [md link](<Work/My Roadmap.md#Intro>).\r\n"],
    ]);
  });
});

describe("links to names with reserved URL characters (#226)", () => {
  const before = [
    doc("target", "Old.md", ["Work"], "# Old\n"),
    doc("a", "A.md", [], "[x](Work/Old.md#Intro) [y](/Work/Old.md)\n"),
  ];

  it.each(["C# notes.md", "Why?.md", "50%25.md", "a%20b.md", "a#b?c%d<e>.md", "Re: plan.md"])(
    "still resolves rewritten links after a rename to %s",
    (name) => {
      const after = before.map((d) => (d.id === "target" ? { ...d, name } : d));
      const [edit] = planLinkRewrites("target", name, before, before);
      expect(linkedNotes(edit.text, after, [])).toEqual(["target", "target"]);
      expect(edit.text).toContain("#Intro");
    },
  );

  it("still resolves a link in the same folder after a rename to a name that starts like a URL", () => {
    const notes = [doc("target", "Old.md", [], ""), doc("a", "A.md", [], "[x](Old.md)\n")];
    const [edit] = planLinkRewrites("target", "Re: plan.md", notes, notes);
    const after = notes.map((d) => (d.id === "target" ? { ...d, name: "Re: plan.md" } : d));
    expect(linkedNotes(edit.text, after, [])).toEqual(["target"]);
  });

  it.each(["C# notes.md", "a|b.md", "a[b.md", "a]b.md"])(
    "leaves wikilinks alone after a rename to %s, which they cannot name",
    (name) => {
      const notes = [
        doc("target", "Old.md", [], ""),
        doc("wiki", "W.md", [], "[[Old]]\n"),
        doc("both", "B.md", [], "[[Old#Intro]] [x](Old.md)\n"),
      ];
      const edits = planLinkRewrites("target", name, notes, notes);
      expect(edits.map((edit) => edit.doc.id)).toEqual(["both"]);
      expect(edits[0].text).toMatch(/^\[\[Old#Intro\]\] \[x\]\(/);
    },
  );

  it("still resolves links inside a note moved away from a folder and a note with such names", () => {
    const notes = [
      doc("target", "C#.md", ["50%25 done?"], ""),
      doc("moved", "M.md", ["50%25 done?"], "[x](C%23.md)\n"),
    ];
    const { text, count } = rewriteOutgoingNoteLinks(notes[1].text, {
      noteId: "moved",
      fromDir: notes[1].path,
      toDir: ["Other"],
      notes,
    });
    expect(count).toBe(1);
    expect(linkedNotes(text, notes, ["Other"])).toEqual(["target"]);
  });
});

describe("planMoveLinkRewrites", () => {
  it("rewrites incoming relative and rooted note links when a note moves between folders", () => {
    const docsBefore = [
      doc("target", "Plan.md", ["Work"], "# Plan\n"),
      doc("other-plan", "Plan.md", ["Home"], "# Home plan\n"),
      doc(
        "sibling",
        "Sibling.md",
        ["Work"],
        "See [plan](Plan.md#Top) and [home](../Home/Plan.md).\n",
      ),
      doc("home", "Index.md", ["Home"], "See [work](../Work/Plan.md) and [root](/Work/Plan.md).\n"),
      doc("code", "Code.md", ["Work"], "`[plan](Plan.md)`"),
    ];
    const notesAfter = docsBefore.map((d) =>
      d.id === "target" ? { ...d, path: ["Archive", "2026"] } : d,
    );

    const edits = planMoveLinkRewrites("target", docsBefore, docsBefore, notesAfter);
    expect(edits.map((e) => [e.doc.id, e.text])).toEqual([
      ["sibling", "See [plan](../Archive/2026/Plan.md#Top) and [home](../Home/Plan.md).\n"],
      ["home", "See [work](../Archive/2026/Plan.md) and [root](/Archive/2026/Plan.md).\n"],
    ]);
  });

  it("property: every relative note link still resolves to the same note after any move or rename", () => {
    const dirs: Array<readonly string[]> = [[], ["Alpha"], ["Alpha", "Deep"], ["Beta Notes"]];
    const baseNotes: VaultNote[] = [
      { id: "n-root", name: "Index.md", path: [] },
      { id: "n-alpha", name: "Plan.md", path: ["Alpha"] },
      { id: "n-beta", name: "Plan.md", path: ["Beta Notes"] },
      { id: "n-spaced", name: "My Spec.md", path: ["Alpha", "Deep"] },
      { id: "n-solo", name: "Solo.md", path: ["Beta Notes"] },
    ];

    const extractHref = (md: string): string => {
      const m = /^\[[^\]]*\]\((<[^>]+>|(?:[^\s()]|\([^()\s]*\))+)(?:\s+"[^"]*")?\)$/.exec(
        md.trim(),
      );
      if (m === null) {
        throw new Error(`Unexpected markdown link: ${md}`);
      }
      return m[1];
    };

    const buildCandidates = (fromDir: readonly string[], target: VaultNote): string[] => {
      const segs = [...target.path, target.name];
      const rel = relativeReference(fromDir, segs);
      const rooted = `/${segs.join("/")}`;
      const encodedRel = rel.split("/").map(encodeURIComponent).join("/");
      return [
        `[x](${formatDestination(rel)})`,
        `[x](${formatDestination(`${rel}#Sec`)} "title")`,
        `[x](${encodedRel})`,
        `[x](${formatDestination(rooted)})`,
        `[x](${formatDestination(target.name)})`,
      ];
    };

    let checked = 0;

    // 1. Outgoing links when `source` moves to any folder.
    for (const source of baseNotes) {
      for (const target of baseNotes) {
        if (source.id === target.id) {
          continue;
        }
        for (const md of buildCandidates(source.path, target)) {
          const beforeHref = extractHref(md);
          const before = resolveNoteLink(beforeHref, baseNotes, source.path);
          if (before.status !== "resolved") {
            continue;
          }
          for (const toDir of dirs) {
            const collides = baseNotes.some(
              (other) =>
                other.id !== source.id &&
                other.name.toLowerCase() === source.name.toLowerCase() &&
                other.path.join("/").toLowerCase() === toDir.join("/").toLowerCase(),
            );
            if (collides) {
              continue;
            }
            const notesAfter = baseNotes.map((n) =>
              n.id === source.id ? { ...n, path: toDir } : n,
            );
            const rewritten = rewriteOutgoingNoteLinks(md, {
              noteId: source.id,
              fromDir: source.path,
              toDir,
              notes: notesAfter,
            });
            const after = resolveNoteLink(extractHref(rewritten.text), notesAfter, toDir);
            expect(
              after,
              `outgoing move ${source.id} -> ${toDir.join("/")} md=${md} out=${rewritten.text}`,
            ).toMatchObject({
              status: "resolved",
              note: { id: before.note.id },
              heading: before.heading,
            });
            checked += 1;
          }
        }
      }
    }

    // 2. Incoming links when `target` moves to any non-colliding folder.
    for (const target of baseNotes) {
      for (const toDir of dirs) {
        const collides = baseNotes.some(
          (other) =>
            other.id !== target.id &&
            other.name.toLowerCase() === target.name.toLowerCase() &&
            other.path.join("/").toLowerCase() === toDir.join("/").toLowerCase(),
        );
        if (collides) {
          continue;
        }
        const notesAfter = baseNotes.map((n) => (n.id === target.id ? { ...n, path: toDir } : n));
        for (const source of baseNotes) {
          if (source.id === target.id) {
            continue;
          }
          for (const md of buildCandidates(source.path, target)) {
            const before = resolveNoteLink(extractHref(md), baseNotes, source.path);
            if (before.status !== "resolved" || before.note.id !== target.id) {
              continue;
            }
            const rewritten = rewriteIncomingNoteLinks(md, {
              targetId: target.id,
              docDir: source.path,
              notesBefore: baseNotes,
              notesAfter,
            });
            const after = resolveNoteLink(extractHref(rewritten.text), notesAfter, source.path);
            expect(
              after,
              `incoming move ${target.id} -> ${toDir.join("/")} from=${source.id} md=${md} out=${rewritten.text}`,
            ).toMatchObject({
              status: "resolved",
              note: { id: target.id },
              heading: before.heading,
            });
            checked += 1;
          }
        }
      }
    }

    // 3. Incoming links when `target` is renamed.
    const newNames = ["Renamed.md", "New Title (v2).md"];
    for (const target of baseNotes) {
      for (const newName of newNames) {
        const notesAfter = baseNotes.map((n) => (n.id === target.id ? { ...n, name: newName } : n));
        for (const source of baseNotes) {
          if (source.id === target.id) {
            continue;
          }
          for (const md of buildCandidates(source.path, target)) {
            const before = resolveNoteLink(extractHref(md), baseNotes, source.path);
            if (before.status !== "resolved" || before.note.id !== target.id) {
              continue;
            }
            const rewritten = rewriteIncomingNoteLinks(md, {
              targetId: target.id,
              docDir: source.path,
              notesBefore: baseNotes,
              notesAfter,
            });
            const after = resolveNoteLink(extractHref(rewritten.text), notesAfter, source.path);
            expect(
              after,
              `incoming rename ${target.id} -> ${newName} from=${source.id} md=${md} out=${rewritten.text}`,
            ).toMatchObject({
              status: "resolved",
              note: { id: target.id },
              heading: before.heading,
            });
            checked += 1;
          }
        }
      }
    }

    expect(checked).toBeGreaterThan(400);
  });
});

describe("links in an open note (#226)", () => {
  /** An open note at the root, holding `draft` over the cached "[[Old]]", and its sibling `target`. */
  const openNote = (draft: string) => {
    const queryClient = new QueryClient();
    const node = (id: string, name: string, kind: DriveNode["kind"] = "markdown"): DriveNode => ({
      id,
      name,
      kind,
      modifiedTime: "2026-01-01T00:00:00.000Z",
    });
    queryClient.setQueryData(["root"], node("root", "Notes", "folder"));
    queryClient.setQueryData(childrenKey("root"), [node("target", "New.md"), node("a", "A.md")]);
    queryClient.setQueryData(["files", "a", "content"], { text: "[[Old]]", revision: '"r1"' });
    const handle = { text: draft };
    onTestFinished(
      registerOpenDocument("a", {
        getText: () => handle.text,
        applyRewrite: (next) => {
          handle.text = next;
        },
      }),
    );
    const enqueueSave = vi.fn();
    return { queryClient, handle, enqueueSave, queue: { enqueueSave } as unknown as SyncQueue };
  };

  it("updates links in the unsaved draft after a rename, and keeps the rest of it", async () => {
    const { queryClient, handle, enqueueSave, queue } = openNote("typed [[Old]] more");
    expect(await updateLinksAfterRename(queryClient, queue, "target", "Old.md", "New.md")).toEqual({
      updated: 1,
      unnameable: 0,
    });
    expect(handle.text).toBe("typed [[New]] more");
    expect(enqueueSave).not.toHaveBeenCalled();
  });

  it("counts the notes whose wikilinks cannot name the renamed note", async () => {
    const { queryClient, handle, queue } = openNote("[[Old]]");
    expect(await updateLinksAfterRename(queryClient, queue, "target", "Old.md", "C#.md")).toEqual({
      updated: 0,
      unnameable: 1,
    });
    expect(handle.text).toBe("[[Old]]");
  });

  it("updates a link that only the draft has after a move", async () => {
    const { queryClient, handle, enqueueSave, queue } = openNote("typed [x](Work/New.md)");
    const count = await updateNoteLinksAfterMove(
      queryClient,
      queue,
      "target",
      "New.md",
      ["Work"],
      [],
    );
    expect(count).toBe(1);
    expect(handle.text).toBe("typed [x](New.md)");
    expect(enqueueSave).not.toHaveBeenCalled();
  });
});

describe("findHeading", () => {
  it("finds a heading by text, ignoring case and code fences", () => {
    const text = "# Plan\n```\n## Risks\n```\n## risks \n### Next\n";
    expect(findHeading(text, "Risks")).toMatchObject({ line: 5, index: 1 });
    expect(findHeading(text, "missing")).toBeUndefined();
  });
});
