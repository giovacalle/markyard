import { describe, expect, it } from "vite-plus/test";
import {
  PLUGIN_MANIFEST_FIELDS,
  PLUGIN_STATUSES,
  buildPluginCatalog,
  hashPlugin,
  parsePluginNote,
  type PluginNoteInput,
} from "./pluginCatalog";

function pluginNote(
  overrides: {
    id?: string;
    name?: string;
    frontmatter?: string;
    body?: string;
  } = {},
): PluginNoteInput {
  const fm =
    overrides.frontmatter ??
    [
      "name: Chart",
      "kind: fence",
      "language: chart",
      "aliases: [graph]",
      "surfaces: [preview]",
      "capabilities: [source]",
      "version: 1.0.0",
      "description: Renders charts",
    ].join("\n");
  const body =
    overrides.body ??
    [
      "```js",
      "export default function render(root, { source }) {",
      "  root.textContent = source;",
      "}",
      "```",
    ].join("\n");
  return {
    id: overrides.id ?? "note-1",
    name: overrides.name ?? "chart.md",
    text: `---\n${fm}\n---\n\n${body}\n`,
  };
}

describe("pluginCatalog", () => {
  it("an approved plugin whose code changed is reported as changed and not enabled", async () => {
    const v1 = pluginNote({
      id: "p1",
      name: "chart.md",
      body: "```js\nexport default (root) => { root.textContent = 'v1'; };\n```",
    });
    const parsedV1 = parsePluginNote(v1.text);
    expect(parsedV1.ok).toBe(true);
    if (!parsedV1.ok) return;
    const hashV1 = await hashPlugin(parsedV1.manifest, parsedV1.code);

    const v2 = pluginNote({
      id: "p1",
      name: "chart.md",
      body: "```js\nexport default (root) => { root.textContent = 'v2'; };\n```",
    });
    const catalog = await buildPluginCatalog({
      notes: [v2],
      approvedHashes: [hashV1],
      seenApprovedByNoteId: { p1: hashV1 },
      masterEnabled: true,
      disabledByQuery: false,
    });

    expect(catalog).toHaveLength(1);
    expect(catalog[0]).toMatchObject({
      id: "p1",
      fileName: "chart.md",
      status: "changed",
      approved: false,
    });
    expect(catalog.filter((entry) => entry.status === "enabled")).toEqual([]);
  });

  it("exports manifest fields and statuses for docs verification", () => {
    expect(PLUGIN_MANIFEST_FIELDS).toEqual([
      "name",
      "kind",
      "language",
      "aliases",
      "surfaces",
      "capabilities",
      "version",
      "description",
    ]);
    expect(PLUGIN_STATUSES).toEqual([
      "invalid",
      "needs-approval",
      "enabled",
      "changed",
      "shadowed",
      "conflict",
      "off",
    ]);
  });

  describe("parsePluginNote", () => {
    it("parses valid frontmatter (block and flow lists) and a single js fence", () => {
      const text = [
        "---",
        "name: Timeline",
        "kind: fence",
        "language: Timeline",
        "aliases:",
        "  - TL",
        "  - timeline",
        "surfaces:",
        "  - preview",
        "capabilities:",
        "  - source",
        "  - rewrite-own-fence",
        "version: 0.2.0",
        "description: Interactive timeline",
        "---",
        "",
        "Some prose describing the plugin.",
        "",
        "````markdown",
        "```js",
        "// nested example fence must be ignored",
        "```",
        "````",
        "",
        "```js",
        "export default (root, ctx) => { root.textContent = ctx.source; };",
        "```",
      ].join("\n");

      const parsed = parsePluginNote(text);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.manifest).toEqual({
        name: "Timeline",
        kind: "fence",
        language: "timeline",
        aliases: ["tl"],
        surfaces: ["preview"],
        capabilities: ["source", "rewrite-own-fence"],
        version: "0.2.0",
        description: "Interactive timeline",
      });
      expect(parsed.code).toBe("export default (root, ctx) => { root.textContent = ctx.source; };");
      expect(parsed.warnings).toEqual([]);
    });

    it("accepts tilde js fences at column 0 and ignores indented fences", () => {
      const text = [
        "---",
        "name: Tilde",
        "kind: fence",
        "language: tilde",
        "---",
        "",
        "  ```js",
        "  // indented fence is ignored",
        "  ```",
        "",
        "~~~js",
        "export default () => {};",
        "~~~",
      ].join("\n");
      const parsed = parsePluginNote(text);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.code).toBe("export default () => {};");
      expect(parsed.manifest.surfaces).toEqual(["preview"]);
      expect(parsed.manifest.capabilities).toEqual(["source"]);
    });

    it("reports invalid with reason for missing or bad frontmatter", () => {
      const noFm = parsePluginNote("```js\nexport default () => {};\n```");
      expect(noFm.ok).toBe(false);
      if (!noFm.ok) expect(noFm.reason).toMatch(/frontmatter/i);

      const unclosedFm = parsePluginNote("---\nname: X\nkind: fence\nlanguage: x\n");
      expect(unclosedFm.ok).toBe(false);
      if (!unclosedFm.ok) expect(unclosedFm.reason).toMatch(/frontmatter/i);

      const garbageFm = parsePluginNote(
        "---\nname: X\nnot a yaml entry\nkind: fence\nlanguage: x\n---\n```js\nexport default () => {};\n```",
      );
      expect(garbageFm.ok).toBe(false);
      if (!garbageFm.ok) expect(garbageFm.reason).toMatch(/frontmatter/i);

      const complexFm = parsePluginNote(
        "---\nname: X\nkind: fence\nlanguage: x\naliases: [unclosed\n---\n```js\nexport default () => {};\n```",
      );
      expect(complexFm.ok).toBe(false);
      if (!complexFm.ok) expect(complexFm.reason).toMatch(/frontmatter|aliases/i);
    });

    it("reports invalid for missing name, kind, language or non-fence kind", () => {
      const missingName = parsePluginNote(
        "---\nkind: fence\nlanguage: x\n---\n```js\nexport default () => {};\n```",
      );
      expect(missingName.ok).toBe(false);
      if (!missingName.ok) expect(missingName.reason).toMatch(/name/i);

      const missingKind = parsePluginNote(
        "---\nname: X\nlanguage: x\n---\n```js\nexport default () => {};\n```",
      );
      expect(missingKind.ok).toBe(false);
      if (!missingKind.ok) expect(missingKind.reason).toMatch(/kind/i);

      const wrongKind = parsePluginNote(
        "---\nname: X\nkind: command\nlanguage: x\n---\n```js\nexport default () => {};\n```",
      );
      expect(wrongKind.ok).toBe(false);
      if (!wrongKind.ok) expect(wrongKind.reason).toMatch(/fence/i);

      const missingLang = parsePluginNote(
        "---\nname: X\nkind: fence\n---\n```js\nexport default () => {};\n```",
      );
      expect(missingLang.ok).toBe(false);
      if (!missingLang.ok) expect(missingLang.reason).toMatch(/language/i);
    });

    it("reports invalid for unsupported capabilities", () => {
      const parsed = parsePluginNote(
        "---\nname: X\nkind: fence\nlanguage: x\ncapabilities: [source, vault-read]\n---\n```js\nexport default () => {};\n```",
      );
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.reason).toMatch(/vault-read/i);
    });

    it("reports invalid for zero, multiple, or unclosed js fences", () => {
      const zero = parsePluginNote("---\nname: X\nkind: fence\nlanguage: x\n---\nNo code here.");
      expect(zero.ok).toBe(false);
      if (!zero.ok) expect(zero.reason).toMatch(/js/i);

      const several = parsePluginNote(
        "---\nname: X\nkind: fence\nlanguage: x\n---\n```js\n1\n```\n```js\n2\n```",
      );
      expect(several.ok).toBe(false);
      if (!several.ok) expect(several.reason).toMatch(/2|one/i);

      const unclosed = parsePluginNote(
        "---\nname: X\nkind: fence\nlanguage: x\n---\n```js\nexport default () => {};",
      );
      expect(unclosed.ok).toBe(false);
      if (!unclosed.ok) expect(unclosed.reason).toMatch(/unclosed/i);
    });

    it("accepts an unsupported surface with a warning", () => {
      const parsed = parsePluginNote(
        "---\nname: Future\nkind: fence\nlanguage: future\nsurfaces: [preview, live-preview]\n---\n```js\nexport default () => {};\n```",
      );
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.manifest.surfaces).toEqual(["preview", "live-preview"]);
      expect(parsed.warnings).toEqual([
        "Surface “live-preview” is ignored; approved plugins render in the editor.",
      ]);
    });
  });

  describe("hashPlugin", () => {
    it("is stable across frontmatter key order and note path, and changes when code changes", async () => {
      const a = pluginNote({
        id: "id-a",
        name: "a.md",
        frontmatter: [
          "description: Desc",
          "version: 1.0",
          "capabilities: [source]",
          "surfaces: [preview]",
          "aliases: [g]",
          "language: chart",
          "kind: fence",
          "name: Chart",
        ].join("\n"),
      });
      const b = pluginNote({
        id: "id-b",
        name: "renamed/chart-moved.md",
        frontmatter: [
          "name: Chart",
          "kind: fence",
          "language: chart",
          "aliases: [g]",
          "surfaces: [preview]",
          "capabilities: [source]",
          "version: 1.0",
          "description: Desc",
        ].join("\n"),
      });
      const c = pluginNote({
        id: "id-c",
        name: "a.md",
        frontmatter: [
          "name: Chart",
          "kind: fence",
          "language: chart",
          "aliases: [g]",
          "surfaces: [preview]",
          "capabilities: [source]",
          "version: 1.0",
          "description: Desc",
        ].join("\n"),
        body: "```js\nexport default () => { /* changed */ };\n```",
      });

      const pa = parsePluginNote(a.text);
      const pb = parsePluginNote(b.text);
      const pc = parsePluginNote(c.text);
      expect(pa.ok && pb.ok && pc.ok).toBe(true);
      if (!pa.ok || !pb.ok || !pc.ok) return;

      const hashA = await hashPlugin(pa.manifest, pa.code);
      const hashB = await hashPlugin(pb.manifest, pb.code);
      const hashC = await hashPlugin(pc.manifest, pc.code);

      expect(hashA).toMatch(/^[0-9a-f]{64}$/);
      expect(hashA).toBe(hashB);
      expect(hashA).not.toBe(hashC);

      // Verify exact canonical JSON serialization order against crypto.subtle independently.
      const expectedPayload = JSON.stringify({
        manifest: {
          name: "Chart",
          kind: "fence",
          language: "chart",
          aliases: ["g"],
          surfaces: ["preview"],
          capabilities: ["source"],
          version: "1.0",
          description: "Desc",
        },
        code: pa.code,
      });
      const expectedDigest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(expectedPayload),
      );
      const expectedHex = Array.from(new Uint8Array(expectedDigest), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
      expect(hashA).toBe(expectedHex);
    });
  });

  describe("buildPluginCatalog statuses", () => {
    it("reports needs-approval before approval and enabled after approval (and keeps approval across rename/move)", async () => {
      const note = pluginNote({ id: "p1", name: "chart.md" });
      const parsed = parsePluginNote(note.text);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      const hash = await hashPlugin(parsed.manifest, parsed.code);

      const unapproved = await buildPluginCatalog({
        notes: [note],
        approvedHashes: [],
        masterEnabled: true,
        disabledByQuery: false,
      });
      expect(unapproved[0]).toMatchObject({ status: "needs-approval", approved: false, hash });

      const approved = await buildPluginCatalog({
        notes: [{ ...note, id: "p-moved", name: "renamed-chart.md" }],
        approvedHashes: [hash],
        masterEnabled: true,
        disabledByQuery: false,
      });
      expect(approved[0]).toMatchObject({
        id: "p-moved",
        fileName: "renamed-chart.md",
        status: "enabled",
        approved: true,
        hash,
      });
    });

    it("marks plugins claiming a built-in language or alias as shadowed", async () => {
      const directBuiltIn = pluginNote({
        id: "p-mermaid",
        name: "my-mermaid.md",
        frontmatter: "name: My Mermaid\nkind: fence\nlanguage: MERMAID",
      });
      const aliasBuiltIn = pluginNote({
        id: "p-alias",
        name: "my-board.md",
        frontmatter: "name: My Board\nkind: fence\nlanguage: board\naliases: [Kanban]",
      });
      const customBuiltInAlias = pluginNote({
        id: "p-custom",
        name: "my-custom.md",
        frontmatter: "name: My Custom\nkind: fence\nlanguage: custom-alias",
      });

      const hashes = await Promise.all(
        [directBuiltIn, aliasBuiltIn, customBuiltInAlias].map(async (n) => {
          const p = parsePluginNote(n.text);
          if (!p.ok) throw new Error("expected valid");
          return hashPlugin(p.manifest, p.code);
        }),
      );

      const catalog = await buildPluginCatalog({
        notes: [directBuiltIn, aliasBuiltIn],
        approvedHashes: hashes,
        masterEnabled: true,
        disabledByQuery: false,
      });
      expect(catalog.map((e) => ({ id: e.id, status: e.status }))).toEqual([
        { id: "p-alias", status: "shadowed" },
        { id: "p-mermaid", status: "shadowed" },
      ]);

      const withBuiltInAlias = await buildPluginCatalog({
        notes: [customBuiltInAlias],
        approvedHashes: hashes,
        masterEnabled: true,
        disabledByQuery: false,
        builtInLanguages: ["mermaid", "custom-alias"],
      });
      expect(withBuiltInAlias[0]).toMatchObject({ id: "p-custom", status: "shadowed" });
    });

    it("flags two approved user plugins claiming the same language or alias as conflict (both off)", async () => {
      const a = pluginNote({
        id: "p-a",
        name: "a.md",
        frontmatter: "name: Plugin A\nkind: fence\nlanguage: chart\naliases: [viz]",
        body: "```js\nexport default () => 'a';\n```",
      });
      const b = pluginNote({
        id: "p-b",
        name: "b.md",
        frontmatter: "name: Plugin B\nkind: fence\nlanguage: viz",
        body: "```js\nexport default () => 'b';\n```",
      });
      const pa = parsePluginNote(a.text);
      const pb = parsePluginNote(b.text);
      if (!pa.ok || !pb.ok) throw new Error("expected valid");
      const hashA = await hashPlugin(pa.manifest, pa.code);
      const hashB = await hashPlugin(pb.manifest, pb.code);

      // Only A approved -> A is enabled, B is needs-approval (no conflict).
      const onlyA = await buildPluginCatalog({
        notes: [a, b],
        approvedHashes: [hashA],
        masterEnabled: true,
        disabledByQuery: false,
      });
      expect(onlyA.find((e) => e.id === "p-a")?.status).toBe("enabled");
      expect(onlyA.find((e) => e.id === "p-b")?.status).toBe("needs-approval");

      // Both approved -> both are conflict and neither is enabled.
      const both = await buildPluginCatalog({
        notes: [a, b],
        approvedHashes: [hashA, hashB],
        masterEnabled: true,
        disabledByQuery: false,
      });
      expect(both.find((e) => e.id === "p-a")?.status).toBe("conflict");
      expect(both.find((e) => e.id === "p-b")?.status).toBe("conflict");
      expect(both.filter((e) => e.status === "enabled")).toEqual([]);
    });

    it("makes nothing enabled when master switch is off or ?noplugins=1 while keeping other statuses", async () => {
      const approvedNote = pluginNote({ id: "p-ok", name: "a-ok.md" });
      const unapprovedNote = pluginNote({
        id: "p-new",
        name: "b-new.md",
        frontmatter: "name: New\nkind: fence\nlanguage: newlang",
      });
      const invalidNote: PluginNoteInput = {
        id: "p-bad",
        name: "c-bad.md",
        text: "no frontmatter",
      };
      const parsedOk = parsePluginNote(approvedNote.text);
      if (!parsedOk.ok) throw new Error("expected valid");
      const hashOk = await hashPlugin(parsedOk.manifest, parsedOk.code);

      for (const flags of [
        { masterEnabled: false, disabledByQuery: false },
        { masterEnabled: true, disabledByQuery: true },
      ]) {
        const catalog = await buildPluginCatalog({
          notes: [approvedNote, unapprovedNote, invalidNote],
          approvedHashes: [hashOk],
          ...flags,
        });
        expect(catalog.filter((e) => e.status === "enabled")).toEqual([]);
        expect(catalog.find((e) => e.id === "p-ok")).toMatchObject({
          status: "off",
          approved: true,
        });
        expect(catalog.find((e) => e.id === "p-new")?.status).toBe("needs-approval");
        expect(catalog.find((e) => e.id === "p-bad")?.status).toBe("invalid");
      }
    });
  });
});
