// `GET /api/vault/index`: every live folder and Markdown file under the root folder, listed with
// bounded concurrency, cycle-safe, and capped.

import { describe, expect, it } from "vite-plus/test";

import { FakeGoogle, get, json, on, send, signedInCookie } from "./support/harness.ts";
import { MAX_INDEX_FILES, MAX_INDEX_FOLDERS } from "../src/application/vault.ts";

const FOLDER_MIME = "application/vnd.google-apps.folder";

const item = (id: string, name: string, mimeType: string, createdTime?: string) => ({
  id,
  name,
  mimeType,
  modifiedTime: "2026-11-20T10:00:00.000Z",
  ...(createdTime === undefined ? {} : { createdTime }),
});
const dir = (id: string, name: string) => item(id, name, FOLDER_MIME);
const md = (id: string, name: string, createdTime?: string) =>
  item(id, name, "text/markdown", createdTime);
const img = (id: string, name: string, mimeType = "image/png", createdTime?: string) =>
  item(id, name, mimeType, createdTime);

interface TreeOptions {
  readonly pageSize?: number;
  readonly hideParents?: boolean;
}
type Listing = Readonly<Record<string, ReadonlyArray<{ readonly id: string }>>>;

/**
 * A Drive answering `files.list` for the folders of `listing`, one or several per query, in pages
 * of `pageSize`. Like Drive, it names an item's `parents` only when the query asks for them.
 */
class FakeTree extends FakeGoogle {
  private readonly listing: Listing;
  private readonly options: TreeOptions;

  constructor(listing: Listing, options: TreeOptions = {}) {
    super();
    this.listing = listing;
    this.options = options;
  }

  override readonly fetch = async (request: Request): Promise<Response> => {
    this.calls.push({
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: new Uint8Array(),
      text: "",
    });
    const params = new URL(request.url).searchParams;
    const parents = [...params.get("q")!.matchAll(/'([^']+)' in parents/g)].map((m) => m[1]!);
    const unknown = parents.filter((id) => this.listing[id] === undefined);
    if (parents.length === 0 || unknown.length > 0) {
      this.unexpected.push(request.url);
      return new Response(null, { status: 500 });
    }
    const withParents =
      params.get("fields")!.includes("parents") && this.options.hideParents !== true;
    const items = parents.flatMap((id) =>
      this.listing[id]!.map((file) => (withParents ? { ...file, parents: [id] } : file)),
    );
    const start = Number(params.get("pageToken") ?? "0");
    const end = start + (this.options.pageSize ?? items.length);
    return Response.json({
      files: items.slice(start, end),
      ...(end < items.length ? { nextPageToken: String(end) } : {}),
    });
  };
}

const tree = (listing: Listing, options?: TreeOptions): FakeGoogle =>
  new FakeTree(listing, options);

const index = async (google: FakeGoogle): Promise<Response> =>
  send(get("/api/vault/index", { cookie: await signedInCookie() }), { google });

const body = async (res: Response): Promise<Record<string, unknown>> =>
  (await res.json()) as Record<string, unknown>;

describe("GET /api/vault/index", () => {
  it("lists_nested_folders_markdown_files_and_allowlisted_images_with_their_parents", async () => {
    const google = tree({
      "root-id": [
        dir("f-a", "Areas"),
        dir("f-att", "_attachments"),
        md("n-1", "Inbox.md", "2026-01-01T00:00:00.000Z"),
        item("p-1", "a.pdf", "application/pdf"),
        item("s-1", "icon.svg", "image/svg+xml"),
        item("g-img", "drawing.png", "application/vnd.google-apps.drawing"),
      ],
      "f-a": [
        dir("f-b", "Health"),
        md("n-2", "Goals.MD"),
        item("g-1", "Doc.md", "application/vnd.google-apps.document"),
        img("i-1", "Hero.JPG", "image/jpeg", "2026-02-01T09:00:00.000Z"),
      ],
      "f-att": [
        img("i-2", "shot.png", "image/png", "2026-01-05T12:00:00.000Z"),
        img("i-3", "anim.GIF", "image/gif"),
        img("i-4", "photo.jpeg", "image/jpeg"),
        img("i-5", "modern.webp", "image/webp"),
      ],
      "f-b": [md("n-3", "Run.md")],
    });
    const res = await index(google);

    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({
      rootId: "root-id",
      folders: [
        { id: "f-a", name: "Areas", parentId: "root-id", modifiedTime: "2026-11-20T10:00:00.000Z" },
        {
          id: "f-att",
          name: "_attachments",
          parentId: "root-id",
          modifiedTime: "2026-11-20T10:00:00.000Z",
        },
        { id: "f-b", name: "Health", parentId: "f-a", modifiedTime: "2026-11-20T10:00:00.000Z" },
      ],
      files: [
        {
          id: "n-1",
          name: "Inbox.md",
          parentId: "root-id",
          modifiedTime: "2026-11-20T10:00:00.000Z",
        },
        { id: "n-2", name: "Goals.MD", parentId: "f-a", modifiedTime: "2026-11-20T10:00:00.000Z" },
        { id: "n-3", name: "Run.md", parentId: "f-b", modifiedTime: "2026-11-20T10:00:00.000Z" },
      ],
      images: [
        {
          id: "i-1",
          name: "Hero.JPG",
          parentId: "f-a",
          modifiedTime: "2026-11-20T10:00:00.000Z",
          createdTime: "2026-02-01T09:00:00.000Z",
        },
        {
          id: "i-2",
          name: "shot.png",
          parentId: "f-att",
          modifiedTime: "2026-11-20T10:00:00.000Z",
          createdTime: "2026-01-05T12:00:00.000Z",
        },
        {
          id: "i-3",
          name: "anim.GIF",
          parentId: "f-att",
          modifiedTime: "2026-11-20T10:00:00.000Z",
        },
        {
          id: "i-4",
          name: "photo.jpeg",
          parentId: "f-att",
          modifiedTime: "2026-11-20T10:00:00.000Z",
        },
        {
          id: "i-5",
          name: "modern.webp",
          parentId: "f-att",
          modifiedTime: "2026-11-20T10:00:00.000Z",
        },
      ],
      truncated: false,
    });
    expect(google.unexpected).toEqual([]);
    const q = new URL(google.calls[0]!.url).searchParams.get("q");
    expect(q).toBe("'root-id' in parents and trashed=false");
  });

  it("an_empty_root_is_an_empty_index", async () => {
    const res = await index(tree({ "root-id": [] }));
    expect(await body(res)).toEqual({
      rootId: "root-id",
      folders: [],
      files: [],
      images: [],
      truncated: false,
    });
  });

  /** 100 folders, two levels deep, with a note each. */
  const hundredFolders = (): Listing => {
    const listing: Record<string, ReadonlyArray<{ readonly id: string }>> = {};
    const at = (ids: ReadonlyArray<string>) => ids.map((id) => dir(id, id.toUpperCase()));
    const top = Array.from({ length: 50 }, (_, i) => `top-${i}`);
    listing["root-id"] = at(top);
    for (const id of top) {
      listing[id] = [...at([`${id}-sub`]), md(`${id}-note`, "Note.md")];
      listing[`${id}-sub`] = [md(`${id}-deep`, "Deep.md")];
    }
    return listing;
  };

  it("lists_several_drive_folders_per_query_and_follows_their_pages", async () => {
    const google = tree(hundredFolders());
    const whole = await body(await index(google));
    const parentOf = Object.fromEntries(
      (whole["files"] as Array<{ id: string; parentId: string }>).map((f) => [f.id, f.parentId]),
    );

    expect(whole["folders"]).toHaveLength(100);
    expect(whole["files"]).toHaveLength(100);
    expect(parentOf["top-7-note"]).toBe("top-7");
    expect(parentOf["top-7-deep"]).toBe("top-7-sub");
    // One query for the root, then two of 25 folders for each level.
    expect(google.calls).toHaveLength(5);

    expect(await body(await index(tree(hundredFolders(), { pageSize: 7 })))).toEqual(whole);
  });

  it("asks_folder_by_folder_when_drive_does_not_name_the_parents", async () => {
    const whole = await body(await index(tree(hundredFolders())));
    const hidden = await index(tree(hundredFolders(), { hideParents: true }));
    expect(await body(hidden)).toEqual(whole);
  });

  it("is_safe_against_folder_cycles", async () => {
    const google = tree({
      "root-id": [dir("f-a", "A")],
      "f-a": [dir("f-b", "B"), dir("root-id", "Root again")],
      "f-b": [dir("f-a", "A again")],
    });
    const res = await index(google);
    const out = await body(res);

    expect(res.status).toBe(200);
    expect((out["folders"] as Array<{ id: string }>).map((f) => f.id)).toEqual(["f-a", "f-b"]);
    expect(google.calls).toHaveLength(3);
  });

  it("caps_folders_and_files_plus_images_at_10000_and_sets_truncated", async () => {
    expect(MAX_INDEX_FILES).toBe(10_000);
    const manyDirs = Array.from({ length: MAX_INDEX_FOLDERS + 3 }, (_, i) =>
      dir(`d-${i}`, `D${i}`),
    );
    const listing: Record<string, ReadonlyArray<{ readonly id: string }>> = { "root-id": manyDirs };
    for (let i = 0; i < MAX_INDEX_FOLDERS; i++) listing[`d-${i}`] = [];
    const folders = await body(await index(tree(listing)));
    expect(folders["folders"]).toHaveLength(MAX_INDEX_FOLDERS);
    expect(folders["truncated"]).toBe(true);

    const manyFiles = Array.from({ length: MAX_INDEX_FILES + 1 }, (_, i) =>
      md(`n-${i}`, `${i}.md`),
    );
    const files = await body(await index(tree({ "root-id": manyFiles })));
    expect(files["files"]).toHaveLength(MAX_INDEX_FILES);
    expect(files["truncated"]).toBe(true);

    const halfNotes = Array.from({ length: MAX_INDEX_FILES - 2 }, (_, i) =>
      md(`m-${i}`, `${i}.md`),
    );
    const extraImages = [img("img-0", "0.png"), img("img-1", "1.png"), img("img-2", "2.png")];
    const mixed = await body(await index(tree({ "root-id": [...halfNotes, ...extraImages] })));
    expect(mixed["files"]).toHaveLength(MAX_INDEX_FILES - 2);
    expect(mixed["images"]).toHaveLength(2);
    expect(mixed["truncated"]).toBe(true);
  });

  it("without_session_is_401_and_a_drive_failure_fails_the_index", async () => {
    const google = new FakeGoogle();
    expect((await send(get("/api/vault/index"), { google })).status).toBe(401);
    expect(google.calls).toHaveLength(0);

    const failing = new FakeGoogle([
      on("GET", "q=%27root-id%27", json(200, { files: [dir("f-a", "A")] }), { contains: true }),
      on("GET", "q=%27f-a%27", json(429, {}, { "retry-after": "3" }), { contains: true }),
    ]);
    const res = await index(failing);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("3");
  });
});
