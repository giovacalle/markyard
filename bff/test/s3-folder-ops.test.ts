// Route tests for S3 trash, hidden folders (`.trash`, `.markyard`), and batched folder operations (#118).

import { describe, expect, it } from "vite-plus/test";

import { base64UrlNoPad, utf8 } from "../src/domain/encoding.ts";
import { FakeS3 } from "./support/fake-s3.ts";
import { EMAIL, get, NOW, oidcCookieHeader, request, s3Env, send } from "./support/harness.ts";

const PREFIX = `vaults/${EMAIL}`;
const pathId = (relPath: string): string => base64UrlNoPad(utf8(relPath));

describe("S3 trash and hidden folders (#118)", () => {
  it("moves_a_deleted_note_into_vault_root_trash_and_suffixes_collisions", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/Projects/`, "");
    await s3.seed(`${PREFIX}/Vault/Projects/note.md`, "# first version", {
      contentType: "text/markdown",
    });
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });

    const del1 = await send(
      request("DELETE", `/api/files/${pathId("Vault/Projects/note.md")}`, { cookie }),
      { env: s3Env(), upstream: s3 },
    );
    expect(del1.status).toBe(204);
    expect(s3.objects.has(`${PREFIX}/Vault/Projects/note.md`)).toBe(false);
    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/Projects/note.md`)?.bytes),
    ).toBe("# first version");

    // Recreate a note with the same path and delete it again -> gets " 1" suffix.
    await s3.seed(`${PREFIX}/Vault/Projects/note.md`, "# second version", {
      contentType: "text/markdown",
    });
    const del2 = await send(
      request("DELETE", `/api/files/${pathId("Vault/Projects/note.md")}`, { cookie }),
      { env: s3Env(), upstream: s3 },
    );
    expect(del2.status).toBe(204);
    expect(s3.objects.has(`${PREFIX}/Vault/Projects/note.md`)).toBe(false);
    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/Projects/note.md`)?.bytes),
    ).toBe("# first version");
    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/Projects/note 1.md`)?.bytes),
    ).toBe("# second version");
  });

  it("moves_a_deleted_note_into_account_root_trash_when_no_vault_root_is_set", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Scratch/idea.md`, "# idea", { contentType: "text/markdown" });
    const cookie = await oidcCookieHeader({ email: EMAIL, iat: NOW, ep: 0 });

    const del = await send(
      request("DELETE", `/api/files/${pathId("Scratch/idea.md")}`, { cookie }),
      { env: s3Env(), upstream: s3 },
    );
    expect(del.status).toBe(204);
    expect(s3.objects.has(`${PREFIX}/Scratch/idea.md`)).toBe(false);
    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/.trash/Scratch/idea.md`)?.bytes),
    ).toBe("# idea");
  });

  it("hides_trash_and_markyard_from_children_vault_index_and_direct_access", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/visible.md`, "# visible");
    await s3.seed(`${PREFIX}/Vault/.trash/`, "");
    await s3.seed(`${PREFIX}/Vault/.trash/deleted.md`, "# deleted");
    await s3.seed(`${PREFIX}/Vault/.markyard/probe`, "1");
    await s3.seed(`${PREFIX}/Vault/Sub/nested/.trash/secret.md`, "# nested trash");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });

    const childrenRes = await send(get(`/api/folders/${pathId("Vault")}/children`, { cookie }), {
      env: s3Env(),
      upstream: s3,
    });
    expect(childrenRes.status).toBe(200);
    const children = (await childrenRes.json()) as { nodes: Array<{ name: string }> };
    expect(children.nodes.map((n) => n.name)).toEqual(["Sub", "visible.md"]);

    const indexRes = await send(get("/api/vault/index", { cookie }), {
      env: s3Env(),
      upstream: s3,
    });
    expect(indexRes.status).toBe(200);
    const index = (await indexRes.json()) as {
      folders: Array<{ name: string }>;
      files: Array<{ name: string }>;
    };
    expect(index.folders.map((f) => f.name)).toEqual(["Sub", "nested"]);
    expect(index.files.map((f) => f.name)).toEqual(["visible.md"]);

    const trashFolderRes = await send(
      get(`/api/folders/${pathId("Vault/.trash")}/children`, { cookie }),
      { env: s3Env(), upstream: s3 },
    );
    expect(trashFolderRes.status).toBe(404);

    const trashFileRes = await send(
      get(`/api/files/${pathId("Vault/.trash/deleted.md")}/content`, { cookie }),
      { env: s3Env(), upstream: s3 },
    );
    expect(trashFileRes.status).toBe(404);

    const markyardRes = await send(
      get(`/api/files/${pathId("Vault/.markyard/probe")}/content`, { cookie }),
      { env: s3Env(), upstream: s3 },
    );
    expect(markyardRes.status).toBe(404);
  });
});
