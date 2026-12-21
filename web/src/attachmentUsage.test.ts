import { describe, expect, it } from "vite-plus/test";
import type { VaultIndex } from "./api";
import { attachmentUsage } from "./attachmentUsage";
import type { VaultDocument } from "./vaultDocuments";

const T = "2026-11-01T10:00:00.000Z";
const entry = (id: string, name: string, parentId: string) => ({
  id,
  name,
  parentId,
  modifiedTime: T,
});

// root/
//   _attachments/x.png, _attachments/My Photo.png
//   Work/Plan.md, Work/local.png
//   Work/2026/Deep.md
//   Root.md
const INDEX: VaultIndex = {
  rootId: "root",
  folders: [
    entry("f-att", "_attachments", "root"),
    entry("f-work", "Work", "root"),
    entry("f-2026", "2026", "f-work"),
  ],
  files: [
    entry("n-root", "Root.md", "root"),
    entry("n-plan", "Plan.md", "f-work"),
    entry("n-deep", "Deep.md", "f-2026"),
  ],
  images: [
    entry("img-x", "x.png", "f-att"),
    entry("img-photo", "My Photo.png", "f-att"),
    entry("img-local", "local.png", "f-work"),
  ],
  truncated: false,
};

const FOLDER_OF: Record<string, { folderId: string; path: string[] }> = {
  "n-root": { folderId: "root", path: [] },
  "n-plan": { folderId: "f-work", path: ["Work"] },
  "n-deep": { folderId: "f-2026", path: ["Work", "2026"] },
};

const doc = (id: string, text: string): VaultDocument => ({
  id,
  name: INDEX.files.find((file) => file.id === id)?.name ?? `${id}.md`,
  ...(FOLDER_OF[id] ?? { folderId: "root", path: [] }),
  text,
  revision: "r",
});

const options = { index: INDEX, attachmentsFolder: "_attachments" };
const usedBy = (usage: Map<string, VaultDocument[]>, id: string) =>
  (usage.get(id) ?? []).map((note) => note.id);

describe("attachmentUsage", () => {
  it("resolves relative references from notes at different folder depths", () => {
    const usage = attachmentUsage(
      [
        doc("n-root", "![x](_attachments/x.png)"),
        doc("n-plan", "![x](../_attachments/x.png)"),
        doc("n-deep", "![x](../../_attachments/x.png)"),
      ],
      options,
    );
    expect(usedBy(usage, "img-x")).toEqual(["n-root", "n-plan", "n-deep"]);
  });

  it("resolves `./` and sibling references against the note's own folder", () => {
    const usage = attachmentUsage(
      [
        doc("n-root", "![x](./_attachments/x.png)"),
        doc("n-plan", "![l](./local.png) ![l](local.png)"),
      ],
      options,
    );
    expect(usedBy(usage, "img-x")).toEqual(["n-root"]);
    expect(usedBy(usage, "img-local")).toEqual(["n-plan"]);
  });

  it("resolves URL-encoded and angle-bracketed names", () => {
    const usage = attachmentUsage(
      [
        doc("n-plan", "![p](../_attachments/My%20Photo.png)"),
        doc("n-deep", '![p](<../../_attachments/My Photo.png> "title")'),
      ],
      options,
    );
    expect(usedBy(usage, "img-photo")).toEqual(["n-plan", "n-deep"]);
  });

  it("counts Obsidian image embeds and vault-rooted references", () => {
    const usage = attachmentUsage(
      [doc("n-deep", "![[x.png]]"), doc("n-plan", "![p](/_attachments/My%20Photo.png)")],
      options,
    );
    expect(usedBy(usage, "img-x")).toEqual(["n-deep"]);
    expect(usedBy(usage, "img-photo")).toEqual(["n-plan"]);
  });

  it("keeps counting legacy blob URLs, in images, links and bare text", () => {
    const usage = attachmentUsage(
      [doc("n-root", "![a](/api/files/img-x/blob) [b](/api/files/img-photo/blob)")],
      { index: undefined, attachmentsFolder: "_attachments" },
    );
    expect(usedBy(usage, "img-x")).toEqual(["n-root"]);
    expect(usedBy(usage, "img-photo")).toEqual(["n-root"]);
  });

  it("ignores references that resolve to no attachment, or sit in code", () => {
    const usage = attachmentUsage(
      [
        doc("n-plan", "![m](../_attachments/missing.png)\n![w](https://example.com/x.png)"),
        doc("n-deep", "```\n![x](../../_attachments/x.png)\n```\n`![x](../../_attachments/x.png)`"),
      ],
      options,
    );
    expect([...usage.keys()]).toEqual([]);
  });

  it("does not resolve relative references before the vault index is known", () => {
    const usage = attachmentUsage([doc("n-plan", "![x](../_attachments/x.png)")], {
      index: undefined,
      attachmentsFolder: "_attachments",
    });
    expect(usage.size).toBe(0);
  });

  it("lists each note once per attachment, in `docs` order", () => {
    const plan = doc("n-plan", "![x](../_attachments/x.png)\n![x](/api/files/img-x/blob)");
    const root = doc("n-root", "![x](_attachments/x.png)");
    expect(usedBy(attachmentUsage([plan, root], options), "img-x")).toEqual(["n-plan", "n-root"]);
  });
});
