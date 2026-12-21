// Storage-agnostic route scenarios (AC1): save, conflict, create collision, rename, move,
// folders, and vault index run identically against FakeGoogle (Drive) and FakeS3 (S3).
// Assertions compare HTTP statuses, error codes, names, kinds, and contents — never raw IDs.

import { describe, expect, it } from "vite-plus/test";

import { base64UrlNoPad, utf8 } from "../src/domain/encoding.ts";
import { FakeS3 } from "./support/fake-s3.ts";
import {
  EMAIL,
  FakeGoogle,
  get,
  json,
  NOW,
  oidcCookieHeader,
  on,
  request,
  s3Env,
  send,
  signedInCookie,
  storedSession,
  testEnv,
  type Route,
  type SendOptions,
} from "./support/harness.ts";

type Backend = "drive" | "s3";

const FOLDER_MIME = "application/vnd.google-apps.folder";
const V3 = "https://fake.test/drive/v3/files/";
const V2 = "https://fake.test/drive/v2/files/";
const UPLOAD_V2 = "https://fake.test/upload/drive/v2/files/";
const PREFIX = `vaults/${EMAIL}`;

const s3Id = (relPath: string): string => base64UrlNoPad(utf8(relPath));

interface BackendHarness {
  readonly cookie: string;
  readonly rootId: string;
  readonly subId: string;
  readonly noteId: string;
  readonly initialEtag: string;
  readonly send: (req: Request) => Promise<Response>;
}

const makeS3Harness = async (
  options: {
    readonly rootAsAccountRoot?: boolean;
    readonly maxKeysCap?: number;
  } = {},
): Promise<BackendHarness & { readonly s3: FakeS3 }> => {
  const s3 = new FakeS3({ maxKeysCap: options.maxKeysCap });
  const base = options.rootAsAccountRoot === true ? "" : "Vault";
  const rel = (p: string) => (base === "" ? p : `${base}/${p}`);

  if (base !== "") await s3.seed(`${PREFIX}/${base}/`, "");
  await s3.seed(`${PREFIX}/${rel("Archive")}/`, "");
  const note = await s3.seed(`${PREFIX}/${rel("note.md")}`, "# hello", {
    contentType: "text/markdown",
  });
  await s3.seed(`${PREFIX}/${rel("Archive/existing.md")}`, "# archived", {
    contentType: "text/markdown",
  });

  const rootId = base === "" ? "root" : s3Id(base);
  const cookie = await oidcCookieHeader({ email: EMAIL, rootFolderId: rootId, iat: NOW, ep: 0 });
  const opts: SendOptions = { env: s3Env(), upstream: s3 };
  return {
    s3,
    cookie,
    rootId,
    subId: s3Id(rel("Archive")),
    noteId: s3Id(rel("note.md")),
    initialEtag: note.etag,
    send: (req) => send(req, opts),
  };
};

const makeDriveHarness = async (routes: ReadonlyArray<Route>): Promise<BackendHarness> => {
  const google = new FakeGoogle(routes);
  const cookie = await signedInCookie({ ...storedSession(NOW + 3600), rootFolderId: "vault-root" });
  const opts: SendOptions = { env: testEnv(), google };
  return {
    cookie,
    rootId: "vault-root",
    subId: "folder-archive",
    noteId: "doc-note",
    initialEtag: '"v1"',
    send: (req) => send(req, opts),
  };
};

describe.each<Backend>(["drive", "s3"])("storage-agnostic scenarios (%s)", (backend) => {
  it("reads_saves_with_if_match_and_returns_updated_content", async () => {
    const h =
      backend === "s3"
        ? await makeS3Harness()
        : await makeDriveHarness([
            on(
              "GET",
              `${V2}doc-note?fields=`,
              json(200, {
                etag: '"v1"',
                fileSize: "7",
                mimeType: "text/markdown",
                labels: { trashed: false },
              }),
              { once: true },
            ),
            on("GET", `${V3}doc-note?alt=media`, { status: 200, body: "# hello" }, { once: true }),
            on("PUT", `${UPLOAD_V2}doc-note?`, json(200, { etag: '"v2"' })),
            on(
              "GET",
              `${V2}doc-note?fields=`,
              json(200, {
                etag: '"v2"',
                fileSize: "9",
                mimeType: "text/markdown",
                labels: { trashed: false },
              }),
            ),
            on("GET", `${V3}doc-note?alt=media`, { status: 200, body: "# updated" }),
          ]);

    const read1 = await h.send(get(`/api/files/${h.noteId}/content`, { cookie: h.cookie }));
    expect(read1.status).toBe(200);
    expect(await read1.text()).toBe("# hello");
    const etag1 = read1.headers.get("etag")!;
    expect(etag1).toBe(h.initialEtag);

    const updatedBytes = utf8("# updated");
    const save = await h.send(
      request("PUT", `/api/files/${h.noteId}/content`, {
        cookie: h.cookie,
        headers: { "if-match": etag1, "content-length": String(updatedBytes.byteLength) },
        body: updatedBytes,
      }),
    );
    expect(save.status).toBe(204);
    const etag2 = save.headers.get("etag");
    expect(etag2).not.toBeNull();
    expect(etag2).not.toBe(etag1);

    const read2 = await h.send(get(`/api/files/${h.noteId}/content`, { cookie: h.cookie }));
    expect(read2.status).toBe(200);
    expect(read2.headers.get("etag")).toBe(etag2);
    expect(await read2.text()).toBe("# updated");
  });

  it("maps_stale_if_match_to_412_conflict_without_overwriting", async () => {
    const h =
      backend === "s3"
        ? await makeS3Harness()
        : await makeDriveHarness([
            on("PUT", `${UPLOAD_V2}doc-note?`, json(412, { error: { code: 412 } })),
            on(
              "GET",
              `${V2}doc-note?fields=`,
              json(200, {
                etag: '"v1"',
                fileSize: "7",
                mimeType: "text/markdown",
                labels: { trashed: false },
              }),
            ),
            on("GET", `${V3}doc-note?alt=media`, { status: 200, body: "# hello" }),
          ]);

    const staleBytes = utf8("# stale overwrite");
    const save = await h.send(
      request("PUT", `/api/files/${h.noteId}/content`, {
        cookie: h.cookie,
        headers: {
          "if-match": '"stale-etag-value"',
          "content-length": String(staleBytes.byteLength),
        },
        body: staleBytes,
      }),
    );
    expect(save.status).toBe(412);
    expect(await save.json()).toEqual({
      code: "conflict",
      message:
        backend === "s3"
          ? "The note changed in storage since it was opened."
          : "The note changed on Drive since it was opened.",
    });

    const read = await h.send(get(`/api/files/${h.noteId}/content`, { cookie: h.cookie }));
    expect(read.status).toBe(200);
    expect(await read.text()).toBe("# hello");
  });

  it("creates_a_note_and_rejects_name_collision_with_409", async () => {
    const h =
      backend === "s3"
        ? await makeS3Harness()
        : await makeDriveHarness([
            on(
              "GET",
              `${V3}vault-root?fields=`,
              json(200, {
                id: "vault-root",
                name: "Vault",
                mimeType: FOLDER_MIME,
                modifiedTime: "2026-11-20T10:00:00.000Z",
                trashed: false,
                parents: ["root"],
              }),
            ),
            on(
              "GET",
              "q=%27vault-root%27+in+parents",
              json(200, {
                files: [
                  {
                    id: "doc-note",
                    name: "note.md",
                    mimeType: "text/markdown",
                    modifiedTime: "2026-11-20T10:00:00.000Z",
                  },
                ],
              }),
              { contains: true, once: true },
            ),
            on(
              "POST",
              "https://fake.test/upload/drive/v2/files?uploadType=multipart",
              json(200, {
                id: "doc-fresh",
                title: "fresh.md",
                mimeType: "text/markdown",
                modifiedDate: "2026-11-20T10:01:00.000Z",
                etag: '"fresh-v1"',
              }),
            ),
            on(
              "GET",
              "q=%27vault-root%27+in+parents",
              json(200, {
                files: [
                  {
                    id: "doc-note",
                    name: "note.md",
                    mimeType: "text/markdown",
                    modifiedTime: "2026-11-20T10:00:00.000Z",
                  },
                  {
                    id: "doc-fresh",
                    name: "fresh.md",
                    mimeType: "text/markdown",
                    modifiedTime: "2026-11-20T10:01:00.000Z",
                  },
                ],
              }),
              { contains: true },
            ),
          ]);

    const created = await h.send(
      request("POST", `/api/folders/${h.rootId}/files`, {
        cookie: h.cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "fresh.md", content: "# fresh" }),
      }),
    );
    expect(created.status).toBe(201);
    expect(created.headers.get("etag")).not.toBeNull();
    const createdNode = (await created.json()) as { id: string; name: string; kind: string };
    expect({ name: createdNode.name, kind: createdNode.kind }).toEqual({
      name: "fresh.md",
      kind: "markdown",
    });

    const duplicate = await h.send(
      request("POST", `/api/folders/${h.rootId}/files`, {
        cookie: h.cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "fresh.md", content: "# duplicate" }),
      }),
    );
    expect(duplicate.status).toBe(409);
    expect((await duplicate.json()) as { code: string }).toMatchObject({ code: "name_exists" });
  });

  it("renames_a_note_and_serves_content_under_the_returned_id", async () => {
    const h =
      backend === "s3"
        ? await makeS3Harness()
        : await makeDriveHarness([
            on(
              "GET",
              `${V3}doc-note?fields=`,
              json(200, {
                id: "doc-note",
                name: "note.md",
                mimeType: "text/markdown",
                modifiedTime: "2026-11-20T10:00:00.000Z",
                trashed: false,
                parents: ["vault-root"],
              }),
            ),
            on(
              "GET",
              "q=%27vault-root%27+in+parents",
              json(200, {
                files: [
                  {
                    id: "doc-note",
                    name: "note.md",
                    mimeType: "text/markdown",
                    modifiedTime: "2026-11-20T10:00:00.000Z",
                  },
                ],
              }),
              { contains: true, once: true },
            ),
            on(
              "PATCH",
              `${V2}doc-note?`,
              json(200, {
                id: "doc-note",
                title: "renamed.md",
                mimeType: "text/markdown",
                modifiedDate: "2026-11-20T10:02:00.000Z",
                etag: '"v2"',
              }),
            ),
            on(
              "GET",
              `${V2}doc-note?fields=`,
              json(200, {
                etag: '"v2"',
                fileSize: "7",
                mimeType: "text/markdown",
                labels: { trashed: false },
              }),
            ),
            on("GET", `${V3}doc-note?alt=media`, { status: 200, body: "# hello" }),
            on(
              "GET",
              `${V3}vault-root?fields=`,
              json(200, {
                id: "vault-root",
                name: "Vault",
                mimeType: FOLDER_MIME,
                modifiedTime: "2026-11-20T10:00:00.000Z",
                trashed: false,
                parents: ["root"],
              }),
            ),
            on(
              "GET",
              "q=%27vault-root%27+in+parents",
              json(200, {
                files: [
                  {
                    id: "folder-archive",
                    name: "Archive",
                    mimeType: FOLDER_MIME,
                    modifiedTime: "2026-11-20T10:00:00.000Z",
                  },
                  {
                    id: "doc-note",
                    name: "renamed.md",
                    mimeType: "text/markdown",
                    modifiedTime: "2026-11-20T10:02:00.000Z",
                  },
                ],
              }),
              { contains: true },
            ),
          ]);

    const renamed = await h.send(
      request("PATCH", `/api/files/${h.noteId}`, {
        cookie: h.cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "renamed.md" }),
      }),
    );
    expect(renamed.status).toBe(200);
    expect(renamed.headers.get("etag")).not.toBeNull();
    const renamedNode = (await renamed.json()) as { id: string; name: string; kind: string };
    expect({ name: renamedNode.name, kind: renamedNode.kind }).toEqual({
      name: "renamed.md",
      kind: "markdown",
    });

    const content = await h.send(get(`/api/files/${renamedNode.id}/content`, { cookie: h.cookie }));
    expect(content.status).toBe(200);
    expect(await content.text()).toBe("# hello");

    const children = await h.send(get(`/api/folders/${h.rootId}/children`, { cookie: h.cookie }));
    expect(children.status).toBe(200);
    const list = (await children.json()) as { nodes: Array<{ name: string; kind: string }> };
    expect(
      list.nodes
        .map(({ name, kind }) => ({ name, kind }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    ).toEqual([
      { name: "Archive", kind: "folder" },
      { name: "renamed.md", kind: "markdown" },
    ]);
  });

  it("moves_a_note_into_another_folder_and_rejects_move_collision", async () => {
    const h =
      backend === "s3"
        ? await makeS3Harness()
        : await makeDriveHarness([
            on(
              "GET",
              `${V3}doc-note?fields=`,
              json(200, {
                id: "doc-note",
                name: "note.md",
                mimeType: "text/markdown",
                modifiedTime: "2026-11-20T10:00:00.000Z",
                trashed: false,
                parents: ["vault-root"],
              }),
            ),
            on(
              "GET",
              `${V3}folder-archive?fields=`,
              json(200, {
                id: "folder-archive",
                name: "Archive",
                mimeType: FOLDER_MIME,
                modifiedTime: "2026-11-20T10:00:00.000Z",
                trashed: false,
                parents: ["vault-root"],
              }),
            ),
            on(
              "GET",
              "q=%27folder-archive%27+in+parents",
              json(200, {
                files: [
                  {
                    id: "doc-existing",
                    name: "existing.md",
                    mimeType: "text/markdown",
                    modifiedTime: "2026-11-20T10:00:00.000Z",
                  },
                ],
              }),
              { contains: true, once: true },
            ),
            on(
              "GET",
              "q=%27folder-archive%27+in+parents",
              json(200, {
                files: [
                  {
                    id: "doc-existing",
                    name: "existing.md",
                    mimeType: "text/markdown",
                    modifiedTime: "2026-11-20T10:00:00.000Z",
                  },
                ],
              }),
              { contains: true, once: true },
            ),
            on(
              "PATCH",
              `${V2}doc-note?`,
              json(200, {
                id: "doc-note",
                title: "note.md",
                mimeType: "text/markdown",
                modifiedDate: "2026-11-20T10:03:00.000Z",
                etag: '"v2"',
              }),
            ),
            on(
              "GET",
              "q=%27folder-archive%27+in+parents",
              json(200, {
                files: [
                  {
                    id: "doc-existing",
                    name: "existing.md",
                    mimeType: "text/markdown",
                    modifiedTime: "2026-11-20T10:00:00.000Z",
                  },
                  {
                    id: "doc-note",
                    name: "note.md",
                    mimeType: "text/markdown",
                    modifiedTime: "2026-11-20T10:03:00.000Z",
                  },
                ],
              }),
              { contains: true },
            ),
          ]);

    // Attempting to move and rename onto an existing sibling fails with 409 name_exists.
    const collision = await h.send(
      request("PATCH", `/api/files/${h.noteId}`, {
        cookie: h.cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parentId: h.subId, name: "existing.md" }),
      }),
    );
    expect(collision.status).toBe(409);
    expect((await collision.json()) as { code: string }).toMatchObject({ code: "name_exists" });

    // Moving under a free name succeeds.
    const moved = await h.send(
      request("PATCH", `/api/files/${h.noteId}`, {
        cookie: h.cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parentId: h.subId }),
      }),
    );
    expect(moved.status).toBe(200);
    expect(moved.headers.get("etag")).not.toBeNull();
    const movedNode = (await moved.json()) as { id: string; name: string; kind: string };
    expect({ name: movedNode.name, kind: movedNode.kind }).toEqual({
      name: "note.md",
      kind: "markdown",
    });

    const destChildren = await h.send(
      get(`/api/folders/${h.subId}/children`, { cookie: h.cookie }),
    );
    expect(destChildren.status).toBe(200);
    const list = (await destChildren.json()) as { nodes: Array<{ name: string; kind: string }> };
    expect(
      list.nodes
        .map(({ name, kind }) => ({ name, kind }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    ).toEqual([
      { name: "existing.md", kind: "markdown" },
      { name: "note.md", kind: "markdown" },
    ]);
  });

  it("creates_a_subfolder_and_lists_folders_and_vault_index", async () => {
    const h =
      backend === "s3"
        ? await makeS3Harness()
        : await makeDriveHarness([
            on(
              "GET",
              `${V3}vault-root?fields=`,
              json(200, {
                id: "vault-root",
                name: "Vault",
                mimeType: FOLDER_MIME,
                modifiedTime: "2026-11-20T10:00:00.000Z",
                trashed: false,
                parents: ["root"],
              }),
            ),
            on(
              "GET",
              "q=%27vault-root%27+in+parents",
              json(200, {
                files: [
                  {
                    id: "folder-archive",
                    name: "Archive",
                    mimeType: FOLDER_MIME,
                    modifiedTime: "2026-11-20T10:00:00.000Z",
                  },
                  {
                    id: "doc-note",
                    name: "note.md",
                    mimeType: "text/markdown",
                    modifiedTime: "2026-11-20T10:00:00.000Z",
                  },
                ],
              }),
              { contains: true, once: true },
            ),
            on(
              "POST",
              "https://fake.test/drive/v3/files?fields=",
              json(200, {
                id: "folder-projects",
                name: "Projects",
                mimeType: FOLDER_MIME,
                modifiedTime: "2026-11-20T10:05:00.000Z",
              }),
            ),
            on(
              "GET",
              "q=%27vault-root%27+in+parents",
              json(200, {
                files: [
                  {
                    id: "folder-archive",
                    name: "Archive",
                    mimeType: FOLDER_MIME,
                    modifiedTime: "2026-11-20T10:00:00.000Z",
                  },
                  {
                    id: "folder-projects",
                    name: "Projects",
                    mimeType: FOLDER_MIME,
                    modifiedTime: "2026-11-20T10:05:00.000Z",
                  },
                  {
                    id: "doc-note",
                    name: "note.md",
                    mimeType: "text/markdown",
                    modifiedTime: "2026-11-20T10:00:00.000Z",
                  },
                ],
              }),
              { contains: true },
            ),
            on(
              "GET",
              "q=%27folder-archive%27+in+parents",
              json(200, {
                files: [
                  {
                    id: "doc-existing",
                    name: "existing.md",
                    mimeType: "text/markdown",
                    modifiedTime: "2026-11-20T10:00:00.000Z",
                  },
                ],
              }),
              { contains: true },
            ),
            on("GET", "q=%27folder-projects%27+in+parents", json(200, { files: [] }), {
              contains: true,
            }),
          ]);

    const created = await h.send(
      request("POST", `/api/folders/${h.rootId}/folders`, {
        cookie: h.cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Projects" }),
      }),
    );
    expect(created.status).toBe(201);
    const createdFolder = (await created.json()) as { name: string; kind: string };
    expect({ name: createdFolder.name, kind: createdFolder.kind }).toEqual({
      name: "Projects",
      kind: "folder",
    });

    const indexRes = await h.send(get("/api/vault/index", { cookie: h.cookie }));
    expect(indexRes.status).toBe(200);
    const index = (await indexRes.json()) as {
      rootId: string;
      folders: Array<{ id: string; name: string; parentId: string }>;
      files: Array<{ id: string; name: string; parentId: string }>;
      truncated: boolean;
    };
    const folderNameById = new Map<string, string>([
      [index.rootId, "<root>"],
      ...index.folders.map((f) => [f.id, f.name] as const),
    ]);
    expect(index.truncated).toBe(false);
    expect(
      index.folders
        .map((f) => ({ name: f.name, parent: folderNameById.get(f.parentId) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    ).toEqual([
      { name: "Archive", parent: "<root>" },
      { name: "Projects", parent: "<root>" },
    ]);
    expect(
      index.files
        .map((f) => ({ name: f.name, parent: folderNameById.get(f.parentId) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    ).toEqual([
      { name: "existing.md", parent: "Archive" },
      { name: "note.md", parent: "<root>" },
    ]);
  });

  it("trashes_a_note_and_removes_it_from_folder_children", async () => {
    const h =
      backend === "s3"
        ? await makeS3Harness()
        : await makeDriveHarness([
            on(
              "GET",
              `${V3}doc-note?fields=`,
              json(200, {
                id: "doc-note",
                name: "note.md",
                mimeType: "text/markdown",
                modifiedTime: "2026-11-20T10:00:00.000Z",
                trashed: false,
                parents: ["vault-root"],
              }),
            ),
            on("PATCH", `${V3}doc-note`, json(200, {})),
            on(
              "GET",
              `${V3}vault-root?fields=`,
              json(200, {
                id: "vault-root",
                name: "Vault",
                mimeType: FOLDER_MIME,
                modifiedTime: "2026-11-20T10:00:00.000Z",
                trashed: false,
                parents: ["root"],
              }),
            ),
            on(
              "GET",
              "q=%27vault-root%27+in+parents",
              json(200, {
                files: [
                  {
                    id: "folder-archive",
                    name: "Archive",
                    mimeType: FOLDER_MIME,
                    modifiedTime: "2026-11-20T10:00:00.000Z",
                  },
                ],
              }),
              { contains: true },
            ),
          ]);

    const deleted = await h.send(request("DELETE", `/api/files/${h.noteId}`, { cookie: h.cookie }));
    expect(deleted.status).toBe(204);

    const childrenRes = await h.send(
      get(`/api/folders/${h.rootId}/children`, { cookie: h.cookie }),
    );
    expect(childrenRes.status).toBe(200);
    const list = (await childrenRes.json()) as { nodes: Array<{ name: string; kind: string }> };
    expect(list.nodes.map(({ name, kind }) => ({ name, kind }))).toEqual([
      { name: "Archive", kind: "folder" },
    ]);
  });
});

describe("S3-specific folder & root edge cases", () => {
  it("lists_markerless_prefixes_as_folders_and_paginates_list_objects_v2", async () => {
    const h = await makeS3Harness({ maxKeysCap: 2 });
    // Implicit folder without a trailing-slash marker (created by another tool such as rclone).
    await h.s3.seed(`${PREFIX}/Vault/External/from-rclone.md`, "# external");
    await h.s3.seed(`${PREFIX}/Vault/extra-1.md`, "1");
    await h.s3.seed(`${PREFIX}/Vault/extra-2.md`, "2");

    const childrenRes = await h.send(
      get(`/api/folders/${h.rootId}/children`, { cookie: h.cookie }),
    );
    expect(childrenRes.status).toBe(200);
    const children = (await childrenRes.json()) as {
      nodes: Array<{ id: string; name: string; kind: string }>;
    };
    expect(children.nodes.map(({ name, kind }) => ({ name, kind }))).toEqual([
      { name: "Archive", kind: "folder" },
      { name: "External", kind: "folder" },
      { name: "extra-1.md", kind: "markdown" },
      { name: "extra-2.md", kind: "markdown" },
      { name: "note.md", kind: "markdown" },
    ]);

    const externalId = children.nodes.find((n) => n.name === "External")!.id;
    const extChildren = await h.send(
      get(`/api/folders/${externalId}/children`, { cookie: h.cookie }),
    );
    expect(extChildren.status).toBe(200);
    expect(
      ((await extChildren.json()) as { nodes: Array<{ name: string; kind: string }> }).nodes.map(
        ({ name, kind }) => ({ name, kind }),
      ),
    ).toEqual([{ name: "from-rclone.md", kind: "markdown" }]);
  });

  it("moves_a_note_when_vault_root_is_the_account_root_alias", async () => {
    const h = await makeS3Harness({ rootAsAccountRoot: true });

    const moved = await h.send(
      request("PATCH", `/api/files/${h.noteId}`, {
        cookie: h.cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parentId: h.subId }),
      }),
    );
    expect(moved.status).toBe(200);
    const node = (await moved.json()) as { id: string; name: string };
    expect(node.id).toBe(s3Id("Archive/note.md"));
    expect(node.name).toBe("note.md");
    expect(h.s3.objects.has(`${PREFIX}/note.md`)).toBe(false);
    expect(h.s3.objects.has(`${PREFIX}/Archive/note.md`)).toBe(true);
  });
});
