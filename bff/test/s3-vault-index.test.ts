// `GET /api/vault/index` on S3: the tree is read with flat list pages, not one list per folder.

import { describe, expect, it } from "vite-plus/test";

import { base64UrlNoPad, utf8 } from "../src/domain/encoding.ts";
import { MAX_WALK_PAGES } from "../src/infrastructure/s3-vault-store.ts";
import { FakeS3 } from "./support/fake-s3.ts";
import { EMAIL, get, NOW, oidcCookieHeader, s3Env, send } from "./support/harness.ts";

const ROOT = `vaults/${EMAIL}/Vault/`;
const pathId = (relPath: string): string => base64UrlNoPad(utf8(relPath));

interface Entry {
  readonly id: string;
  readonly name: string;
  readonly parentId: string;
}
interface Index {
  readonly folders: ReadonlyArray<Entry>;
  readonly files: ReadonlyArray<Entry>;
  readonly images: ReadonlyArray<Entry>;
  readonly truncated: boolean;
}

const cookieFor = (rootFolderId: string) =>
  oidcCookieHeader({ email: EMAIL, rootFolderId, iat: NOW, ep: 0 });

const index = async (s3: FakeS3, rootFolderId = pathId("Vault")): Promise<Index> => {
  s3.calls.length = 0;
  const res = await send(get("/api/vault/index", { cookie: await cookieFor(rootFolderId) }), {
    env: s3Env(),
    upstream: s3,
  });
  expect(res.status).toBe(200);
  return (await res.json()) as Index;
};

/** The index as the folder listings give it: level by level, one `children` request per folder. */
const indexByFolder = async (s3: FakeS3): Promise<ReadonlyArray<string>> => {
  const cookie = await cookieFor(pathId("Vault"));
  const found: Array<string> = [];
  const queue = [pathId("Vault")];
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    const res = await send(get(`/api/folders/${id}/children`, { cookie }), {
      env: s3Env(),
      upstream: s3,
    });
    const { nodes } = (await res.json()) as {
      nodes: Array<{ id: string; name: string; kind: string }>;
    };
    for (const node of nodes) {
      if (node.kind === "folder") queue.push(node.id);
      if (node.kind !== "other") found.push(`${node.kind} ${id} ${node.id} ${node.name}`);
    }
  }
  return found.sort();
};

const flat = ({ folders, files }: Index): ReadonlyArray<string> =>
  [
    ...folders.map((f) => `folder ${f.parentId} ${f.id} ${f.name}`),
    ...files.map((f) => `markdown ${f.parentId} ${f.id} ${f.name}`),
  ].sort();

describe("GET /api/vault/index on S3", () => {
  it("answers_the_folder_listings_with_one_list_call_per_1000_keys", async () => {
    const s3 = new FakeS3();
    await s3.seed(ROOT, "");
    for (let i = 0; i < 100; i++) {
      const folder = i % 2 === 0 ? `Area ${i}` : `Area ${i - 1}/Nested ${i}`;
      // Every third folder has no marker object: only its notes tell that it exists.
      if (i % 3 !== 0) await s3.seed(`${ROOT}${folder}/`, "");
      for (let n = 0; n < 4; n++) await s3.seed(`${ROOT}${folder}/note ${n}.md`, "x");
    }
    await s3.seed(`${ROOT}Area 0/shot.png`, "x");
    await s3.seed(`${ROOT}Area 0/paper.pdf`, "x");
    await s3.seed(`${ROOT}Empty/`, "");

    const whole = await index(s3);
    expect(s3.calls).toHaveLength(1);
    expect(whole.folders).toHaveLength(101);
    expect(whole.files).toHaveLength(400);
    expect(whole.images.map((i) => [i.parentId, i.name])).toEqual([
      [pathId("Vault/Area 0"), "shot.png"],
    ]);
    expect(whole.truncated).toBe(false);
    expect(flat(whole)).toEqual(await indexByFolder(s3));
  });

  it("answers_the_same_index_across_pages_and_from_the_account_root", async () => {
    const s3 = new FakeS3();
    const paged = new FakeS3({ maxKeysCap: 2 });
    for (const store of [s3, paged])
      for (const path of ["", "b/", "b/x.md", "b/c/deep/y.md", "b.md", "z.md"])
        await store.seed(`${ROOT}${path}`, "x");
    expect(await index(paged)).toEqual(await index(s3));

    const account = await index(s3, "root");
    expect(account.folders.map((f) => [f.parentId, f.name])).toEqual([
      ["root", "Vault"],
      [pathId("Vault"), "b"],
      [pathId("Vault/b"), "c"],
      [pathId("Vault/b/c"), "deep"],
    ]);
  });

  it("lists_a_key_that_is_both_an_object_and_a_prefix_as_the_object", async () => {
    const s3 = new FakeS3();
    for (const path of ["", "a.md", "a.md/inside.md", "plain", "plain/inside.md"])
      await s3.seed(`${ROOT}${path}`, "x");
    const whole = await index(s3);
    expect(whole.folders).toEqual([]);
    expect(whole.files.map((f) => f.name)).toEqual(["a.md"]);
  });

  it("leaves_out_keys_whose_path_is_not_a_valid_folder", async () => {
    const s3 = new FakeS3();
    for (const path of ["", "a//lost.md", "../up.md", "a/./dot.md", "a/ok.md"])
      await s3.seed(`${ROOT}${path}`, "x");
    const whole = await index(s3);
    expect(whole.folders.map((f) => f.name)).toEqual(["a"]);
    expect(whole.files.map((f) => f.name)).toEqual(["ok.md"]);
  });

  describe("with_a_large_trash", () => {
    const seeded = async (): Promise<FakeS3> => {
      const s3 = new FakeS3({ maxKeysCap: 10 });
      await s3.seed(ROOT, "");
      for (let i = 0; i < 200; i++) await s3.seed(`${ROOT}.trash/Old/note ${i}.md`, "x");
      await s3.seed(`${ROOT}Kept/note.md`, "x");
      return s3;
    };

    it("does_not_page_through_it", async () => {
      const s3 = await seeded();
      const whole = await index(s3);
      expect(whole.folders.map((f) => f.name)).toEqual(["Kept"]);
      expect(whole.files.map((f) => f.name)).toEqual(["note.md"]);
      expect(s3.calls).toHaveLength(2);
    });

    it("still_ends_on_a_store_that_ignores_start_after", async () => {
      const s3 = await seeded();
      s3.ignoreStartAfter = true;
      const whole = await index(s3);
      expect(whole.files.map((f) => f.name)).toEqual(["note.md"]);
      expect(whole.truncated).toBe(false);
    });
  });

  it("says_truncated_when_the_vault_needs_more_pages_than_one_walk_reads", async () => {
    const s3 = new FakeS3({ maxKeysCap: 2 });
    for (let i = 0; i <= 2 * MAX_WALK_PAGES; i++) await s3.seed(`${ROOT}note ${i}.md`, "x");
    const whole = await index(s3);
    expect(s3.calls).toHaveLength(MAX_WALK_PAGES);
    expect(whole.files).toHaveLength(2 * MAX_WALK_PAGES);
    expect(whole.truncated).toBe(true);
  });
});
