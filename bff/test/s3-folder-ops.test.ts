// Route tests for S3 trash, hidden folders (`.trash`, `.markyard`), and batched folder operations (#118).

import { describe, expect, it } from "vite-plus/test";

import { ATTACHMENT_SIDECAR_NAME } from "../src/domain/attachments.ts";
import { base64UrlNoPad, hex, utf8 } from "../src/domain/encoding.ts";
import { claimedTrashFolderName, isValidTrashFolderName } from "../src/domain/vault-paths.ts";
import { FakeS3 } from "./support/fake-s3.ts";
import { EMAIL, get, NOW, oidcCookieHeader, request, s3Env, send } from "./support/harness.ts";

const PREFIX = `vaults/${EMAIL}`;
const pathId = (relPath: string): string => base64UrlNoPad(utf8(relPath));
const claimFor = async (key: string, sourceRel: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", utf8(sourceRel) as BufferSource);
  return `${key}.${hex(new Uint8Array(digest, 0, 16))}`;
};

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

  it("bounds_trash_listing_within_50_subrequests_and_picks_non_colliding_name_when_incomplete", async () => {
    const s3 = new FakeS3({ maxKeysCap: 1 });
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/Projects/`, "");
    await s3.seed(`${PREFIX}/Vault/Projects/note.md`, "# fresh note", {
      contentType: "text/markdown",
    });

    const seeded = new Map<string, string>();
    const seedTrash = async (name: string, body: string) => {
      const key = `${PREFIX}/Vault/.trash/Projects/${name}`;
      seeded.set(key, body);
      await s3.seed(key, body, { contentType: "text/markdown" });
    };
    await seedTrash("note.md", "# existing-0");
    for (let i = 1; i <= 45; i++) {
      await seedTrash(`note ${i}.md`, `# existing-${i}`);
    }

    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });

    const prevCalls = s3.calls.length;
    const del = await send(
      request("DELETE", `/api/files/${pathId("Vault/Projects/note.md")}`, { cookie }),
      { env: s3Env(), upstream: s3 },
    );
    expect(del.status).toBe(204);
    // Budget: 50 subrequests - 3 reserved caller overhead - 2 HEADs - 3 finalize calls = 42 LIST pages.
    // The caller spends only 1 of its 3 reserved calls (the getItem HEAD), so the request makes
    // 48 calls: 1 caller HEAD + 2 HEADs + 42 LIST pages + 3 finalize calls.
    const callsMade = s3.calls.slice(prevCalls);
    const listPages = callsMade.filter(
      (c) => c.method === "GET" && new URL(c.url).searchParams.get("list-type") === "2",
    );
    expect(listPages).toHaveLength(42);
    expect(callsMade.length).toBe(48);
    expect(s3.objects.has(`${PREFIX}/Vault/Projects/note.md`)).toBe(false);

    // Every previously trashed file remains byte-identical.
    for (const [key, expectedBody] of seeded) {
      expect(new TextDecoder().decode(s3.objects.get(key)?.bytes)).toBe(expectedBody);
    }

    // Exactly one new `.md` object landed in `.trash/Projects/` with the fresh note's bytes.
    const trashPrefix = `${PREFIX}/Vault/.trash/Projects/`;
    const newKeys = [...s3.objects.keys()].filter(
      (k) => k.startsWith(trashPrefix) && !seeded.has(k),
    );
    expect(newKeys).toHaveLength(1);
    const landedName = newKeys[0]!.slice(trashPrefix.length);
    expect(landedName.startsWith("note ")).toBe(true);
    expect(landedName.endsWith(".md")).toBe(true);
    expect(new TextDecoder().decode(s3.objects.get(newKeys[0]!)!.bytes)).toBe("# fresh note");
  });

  it("refuses_to_overwrite_a_raced_file_trash_destination_with_502", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/Projects/`, "");
    await s3.seed(`${PREFIX}/Vault/Projects/note.md`, "# fresh note", {
      contentType: "text/markdown",
    });
    await s3.seed(`${PREFIX}/Vault/.trash/Projects/note.md`, "# existing-0", {
      contentType: "text/markdown",
    });

    // Simulate a concurrent writer creating `note 1.md` right after the trash folder listing.
    let raced = false;
    const racingUpstream = {
      fetch: async (req: Request): Promise<Response> => {
        const res = await s3.fetch(req);
        if (
          !raced &&
          req.method === "GET" &&
          new URL(req.url).searchParams.get("list-type") === "2"
        ) {
          raced = true;
          await s3.seed(`${PREFIX}/Vault/.trash/Projects/note 1.md`, "# concurrent", {
            contentType: "text/markdown",
          });
        }
        return res;
      },
    };

    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });

    const del = await send(
      request("DELETE", `/api/files/${pathId("Vault/Projects/note.md")}`, { cookie }),
      { env: s3Env(), upstream: racingUpstream },
    );
    expect(del.status).toBe(502);
    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/Projects/note 1.md`)!.bytes),
    ).toBe("# concurrent");
    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/Projects/note.md`)!.bytes),
    ).toBe("# fresh note");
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

describe("S3 batched folder operations (#118)", () => {
  it("moves_and_renames_a_large_folder_into_a_deep_markerless_destination_within_50_subrequests", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/Big/`, "");
    await s3.seed(`${PREFIX}/Vault/Big/EmptySub/`, "");
    const expectedFiles = new Map<string, string>();
    for (let i = 1; i <= 42; i++) {
      const name = `nested/note-${String(i).padStart(2, "0")}.md`;
      const body = `# Note ${i}\nbody-${i}`;
      expectedFiles.set(name, body);
      await s3.seed(`${PREFIX}/Vault/Big/${name}`, body, { contentType: "text/markdown" });
    }
    // 5-level-deep destination with markerless ancestor folders L1..L5.
    await s3.seed(`${PREFIX}/Vault/L1/L2/L3/L4/L5/existing.md`, "# existing");

    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const sourceId = pathId("Vault/Big");
    const destParentId = pathId("Vault/L1/L2/L3/L4/L5");
    const patchBody = JSON.stringify({ parentId: destParentId, name: "MovedBig" });

    // Plan step (no cursor)
    let prevCalls = s3.calls.length;
    let res = await send(
      request("PATCH", `/api/folders/${sourceId}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: patchBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(res.status).toBe(202);
    expect(s3.calls.length - prevCalls).toBeLessThanOrEqual(50);
    let batch = (await res.json()) as { cursor: string; processed: number };
    expect(batch.cursor).toBeTruthy();
    expect(batch.processed).toBe(0);

    let rounds = 0;
    let lastProcessed = 0;
    let finalNode: { id: string; name: string; kind: string } | undefined;
    while (rounds < 20) {
      rounds++;
      prevCalls = s3.calls.length;
      res = await send(
        request("PATCH", `/api/folders/${sourceId}?cursor=${encodeURIComponent(batch.cursor)}`, {
          cookie,
          headers: { "content-type": "application/json" },
          body: patchBody,
        }),
        { env: s3Env(), upstream: s3 },
      );
      expect(s3.calls.length - prevCalls).toBeLessThanOrEqual(50);
      if (res.status === 200) {
        finalNode = (await res.json()) as { id: string; name: string; kind: string };
        break;
      }
      expect(res.status).toBe(202);
      batch = (await res.json()) as { cursor: string; processed: number };
      expect(batch.processed).toBeGreaterThan(lastProcessed);
      lastProcessed = batch.processed;
    }

    expect(rounds).toBeGreaterThan(2);
    expect(finalNode).toMatchObject({
      id: pathId("Vault/L1/L2/L3/L4/L5/MovedBig"),
      name: "MovedBig",
      kind: "folder",
    });

    // Source prefix is completely empty.
    const remainingSrc = [...s3.objects.keys()].filter((k) => k.startsWith(`${PREFIX}/Vault/Big/`));
    expect(remainingSrc).toEqual([]);

    // Empty subfolder marker and all 42 files are at the destination with original bytes.
    expect(s3.objects.has(`${PREFIX}/Vault/L1/L2/L3/L4/L5/MovedBig/EmptySub/`)).toBe(true);
    for (const [name, content] of expectedFiles) {
      const destObj = s3.objects.get(`${PREFIX}/Vault/L1/L2/L3/L4/L5/MovedBig/${name}`);
      expect(destObj, name).toBeDefined();
      expect(new TextDecoder().decode(destObj!.bytes)).toBe(content);
    }
  });

  it("resumes_an_interrupted_batch_after_failed_delete_without_duplicates_or_loss", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/Src/`, "");
    for (let i = 1; i <= 15; i++) {
      const name = `file-${String(i).padStart(2, "0")}.md`;
      await s3.seed(`${PREFIX}/Vault/Src/${name}`, `content-${i}`);
    }
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const srcId = pathId("Vault/Src");
    const body = JSON.stringify({ name: "Dst" });

    // Plan step
    const planRes = await send(
      request("PATCH", `/api/folders/${srcId}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(planRes.status).toBe(202);
    let cursor = ((await planRes.json()) as { cursor: string }).cursor;

    // Fail DELETE on file-03.md right after it was copied to Dst.
    s3.failOnceOn = {
      method: "DELETE",
      key: `${PREFIX}/Vault/Src/file-03.md`,
      status: 500,
    };
    const failedBatch = await send(
      request("PATCH", `/api/folders/${srcId}?cursor=${encodeURIComponent(cursor)}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(failedBatch.status).toBe(502);
    // Both copies exist mid-failure.
    expect(s3.objects.has(`${PREFIX}/Vault/Src/file-03.md`)).toBe(true);
    expect(s3.objects.has(`${PREFIX}/Vault/Dst/file-03.md`)).toBe(true);

    // Retry with the exact same cursor until completion.
    let done = false;
    for (let i = 0; i < 10; i++) {
      const res = await send(
        request("PATCH", `/api/folders/${srcId}?cursor=${encodeURIComponent(cursor)}`, {
          cookie,
          headers: { "content-type": "application/json" },
          body,
        }),
        { env: s3Env(), upstream: s3 },
      );
      if (res.status === 200) {
        done = true;
        break;
      }
      expect(res.status).toBe(202);
      cursor = ((await res.json()) as { cursor: string }).cursor;
    }
    expect(done).toBe(true);

    const srcKeys = [...s3.objects.keys()].filter((k) => k.startsWith(`${PREFIX}/Vault/Src/`));
    expect(srcKeys).toEqual([]);
    const dstFiles = [...s3.objects.keys()]
      .filter((k) => k.startsWith(`${PREFIX}/Vault/Dst/`) && !k.endsWith("/"))
      .map((k) => k.slice(`${PREFIX}/Vault/Dst/`.length))
      .sort();
    expect(dstFiles).toEqual(
      Array.from({ length: 15 }, (_, i) => `file-${String(i + 1).padStart(2, "0")}.md`),
    );
    expect(new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/Dst/file-03.md`)!.bytes)).toBe(
      "content-3",
    );
  });

  it("refuses_to_delete_source_when_existing_destination_object_has_different_content", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/Src/`, "");
    await s3.seed(`${PREFIX}/Vault/Src/a.md`, "source-version");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const srcId = pathId("Vault/Src");
    const body = JSON.stringify({ name: "Dst" });

    const planRes = await send(
      request("PATCH", `/api/folders/${srcId}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(planRes.status).toBe(202);
    const { cursor } = (await planRes.json()) as { cursor: string };

    // Simulate a concurrent writer creating a different object at destination.
    await s3.seed(`${PREFIX}/Vault/Dst/a.md`, "different-concurrent-version");

    const res = await send(
      request("PATCH", `/api/folders/${srcId}?cursor=${encodeURIComponent(cursor)}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(res.status).toBe(412);
    // Source is preserved — no data loss.
    expect(new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/Src/a.md`)!.bytes)).toBe(
      "source-version",
    );
  });

  it("answers_final_success_when_a_completed_batch_cursor_is_replayed", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/Small/`, "");
    await s3.seed(`${PREFIX}/Vault/Small/one.md`, "# one");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });

    // PATCH rename: complete then replay last cursor.
    const smallId = pathId("Vault/Small");
    const body = JSON.stringify({ name: "Renamed" });
    const planRes = await send(
      request("PATCH", `/api/folders/${smallId}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(planRes.status).toBe(202);
    const { cursor } = (await planRes.json()) as { cursor: string };

    const finishRes = await send(
      request("PATCH", `/api/folders/${smallId}?cursor=${encodeURIComponent(cursor)}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(finishRes.status).toBe(200);

    const replayRes = await send(
      request("PATCH", `/api/folders/${smallId}?cursor=${encodeURIComponent(cursor)}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(replayRes.status).toBe(200);
    expect(await replayRes.json()).toMatchObject({
      id: pathId("Vault/Renamed"),
      name: "Renamed",
      kind: "folder",
    });

    // DELETE folder: complete then replay last cursor.
    const renamedId = pathId("Vault/Renamed");
    const delPlan = await send(request("DELETE", `/api/folders/${renamedId}`, { cookie }), {
      env: s3Env(),
      upstream: s3,
    });
    expect(delPlan.status).toBe(202);
    const delCursor = ((await delPlan.json()) as { cursor: string }).cursor;

    const delFinish = await send(
      request("DELETE", `/api/folders/${renamedId}?cursor=${encodeURIComponent(delCursor)}`, {
        cookie,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(delFinish.status).toBe(204);

    const delReplay = await send(
      request("DELETE", `/api/folders/${renamedId}?cursor=${encodeURIComponent(delCursor)}`, {
        cookie,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(delReplay.status).toBe(204);
  });

  it("trashes_a_folder_in_batches_and_gives_unique_destination_names_on_repeated_delete", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/Archive/`, "");
    for (let i = 1; i <= 14; i++) {
      await s3.seed(`${PREFIX}/Vault/Archive/n-${i}.md`, `first-${i}`);
    }
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const folderId = pathId("Vault/Archive");

    const runDelete = async () => {
      let prevCalls = s3.calls.length;
      let res = await send(request("DELETE", `/api/folders/${folderId}`, { cookie }), {
        env: s3Env(),
        upstream: s3,
      });
      expect(res.status).toBe(202);
      expect(s3.calls.length - prevCalls).toBeLessThanOrEqual(50);
      let cursor = ((await res.json()) as { cursor: string }).cursor;
      for (let i = 0; i < 10; i++) {
        prevCalls = s3.calls.length;
        res = await send(
          request("DELETE", `/api/folders/${folderId}?cursor=${encodeURIComponent(cursor)}`, {
            cookie,
          }),
          { env: s3Env(), upstream: s3 },
        );
        expect(s3.calls.length - prevCalls).toBeLessThanOrEqual(50);
        if (res.status === 204) return;
        expect(res.status).toBe(202);
        cursor = ((await res.json()) as { cursor: string }).cursor;
      }
      throw new Error("delete did not finish");
    };

    await runDelete();
    expect([...s3.objects.keys()].filter((k) => k.startsWith(`${PREFIX}/Vault/Archive/`))).toEqual(
      [],
    );
    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/Archive/n-1.md`)!.bytes),
    ).toBe("first-1");
    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/Archive/n-14.md`)!.bytes),
    ).toBe("first-14");

    // Recreate Archive with overlapping file name and delete again -> goes to a derived `.trash/Archive <n>/` slot.
    await s3.seed(`${PREFIX}/Vault/Archive/`, "");
    await s3.seed(`${PREFIX}/Vault/Archive/n-1.md`, "second-1");
    await s3.seed(`${PREFIX}/Vault/Archive/new.md`, "second-new");

    await runDelete();
    expect([...s3.objects.keys()].filter((k) => k.startsWith(`${PREFIX}/Vault/Archive/`))).toEqual(
      [],
    );
    // First trashed copy is untouched.
    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/Archive/n-1.md`)!.bytes),
    ).toBe("first-1");
    // Second trashed copy lands under a single derived `Archive <n>` slot.
    const secondTrashPrefix = `${PREFIX}/Vault/.trash/`;
    const derivedSlots = [...s3.objects.keys()]
      .filter((k) => k.startsWith(`${secondTrashPrefix}Archive `) && k.endsWith("/"))
      .map((k) => k.slice(secondTrashPrefix.length, -1));
    expect(derivedSlots).toHaveLength(1);
    const secondSlot = derivedSlots[0]!;
    expect(isValidTrashFolderName(secondSlot, "Archive")).toBe(true);
    expect(
      new TextDecoder().decode(s3.objects.get(`${secondTrashPrefix}${secondSlot}/n-1.md`)!.bytes),
    ).toBe("second-1");
    expect(
      new TextDecoder().decode(s3.objects.get(`${secondTrashPrefix}${secondSlot}/new.md`)!.bytes),
    ).toBe("second-new");
  });

  it("rejects_forged_or_malformed_cursors_with_400_and_zero_writes", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/Work/`, "");
    await s3.seed(`${PREFIX}/Vault/Work/doc.md`, "# work");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const workId = pathId("Vault/Work");

    const forgedPatchCursor = base64UrlNoPad(utf8(JSON.stringify({ d: "Vault/OtherDest", p: 0 })));
    const badPatch = await send(
      request("PATCH", `/api/folders/${workId}?cursor=${forgedPatchCursor}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Renamed" }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(badPatch.status).toBe(400);
    expect((await badPatch.json()) as { code: string }).toMatchObject({
      code: "invalid_request",
    });

    const malformed = await send(
      request("PATCH", `/api/folders/${workId}?cursor=not-valid-json!`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Renamed" }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(malformed.status).toBe(400);

    const forgedDeleteCursor = base64UrlNoPad(
      utf8(JSON.stringify({ d: "Vault/OutsideTrash", p: 0 })),
    );
    const badDel1 = await send(
      request("DELETE", `/api/folders/${workId}?cursor=${forgedDeleteCursor}`, { cookie }),
      { env: s3Env(), upstream: s3 },
    );
    expect(badDel1.status).toBe(400);

    const wrongNameDeleteCursor = base64UrlNoPad(
      utf8(JSON.stringify({ d: "Vault/.trash/DifferentFolder", p: 0 })),
    );
    const badDel2 = await send(
      request("DELETE", `/api/folders/${workId}?cursor=${wrongNameDeleteCursor}`, { cookie }),
      { env: s3Env(), upstream: s3 },
    );
    expect(badDel2.status).toBe(400);

    // Old cursor format without claim field must be rejected even when destRel matches.
    const oldFormatCursor = base64UrlNoPad(utf8(JSON.stringify({ d: "Vault/Renamed", p: 0 })));
    const badOldCursor = await send(
      request("PATCH", `/api/folders/${workId}?cursor=${oldFormatCursor}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Renamed" }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(badOldCursor.status).toBe(400);

    // Zero writes or deletes happened.
    expect(s3.calls.filter((c) => c.method === "PUT" || c.method === "DELETE")).toEqual([]);
  });

  it("stays_within_50_subrequests_even_when_list_objects_omits_etag", async () => {
    const s3 = new FakeS3({ omitListEtag: true });
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/NoEtag/`, "");
    for (let i = 1; i <= 15; i++) {
      await s3.seed(`${PREFIX}/Vault/NoEtag/f-${i}.md`, `v-${i}`);
    }
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const srcId = pathId("Vault/NoEtag");
    const body = JSON.stringify({ name: "MovedNoEtag" });

    let prev = s3.calls.length;
    let res = await send(
      request("PATCH", `/api/folders/${srcId}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(res.status).toBe(202);
    expect(s3.calls.length - prev).toBeLessThanOrEqual(50);
    let cursor = ((await res.json()) as { cursor: string }).cursor;

    let done = false;
    for (let i = 0; i < 10; i++) {
      prev = s3.calls.length;
      res = await send(
        request("PATCH", `/api/folders/${srcId}?cursor=${encodeURIComponent(cursor)}`, {
          cookie,
          headers: { "content-type": "application/json" },
          body,
        }),
        { env: s3Env(), upstream: s3 },
      );
      expect(s3.calls.length - prev).toBeLessThanOrEqual(50);
      if (res.status === 200) {
        done = true;
        break;
      }
      expect(res.status).toBe(202);
      cursor = ((await res.json()) as { cursor: string }).cursor;
    }
    expect(done).toBe(true);
    expect(s3.objects.has(`${PREFIX}/Vault/MovedNoEtag/f-15.md`)).toBe(true);
  });

  it("rejects_cycles_and_name_collisions_on_plan_step", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    await s3.seed(`${PREFIX}/Vault/A/Child/`, "");
    await s3.seed(`${PREFIX}/Vault/B/`, "");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });

    const cycle = await send(
      request("PATCH", `/api/folders/${pathId("Vault/A")}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parentId: pathId("Vault/A/Child") }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(cycle.status).toBe(400);
    expect((await cycle.json()) as { code: string }).toMatchObject({ code: "invalid_move" });

    const collision = await send(
      request("PATCH", `/api/folders/${pathId("Vault/A")}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "B" }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(collision.status).toBe(409);
    expect((await collision.json()) as { code: string }).toMatchObject({ code: "name_exists" });
  });

  it("replays_plan_step_idempotently_for_patch_rename_move_and_delete_without_orphans", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    await s3.seed(`${PREFIX}/Vault/A/n.md`, "# note");
    await s3.seed(`${PREFIX}/Vault/Dest/`, "");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });

    // 1. Replay PATCH rename plan step (simulating lost first 202 response).
    const aId = pathId("Vault/A");
    const renameBody = JSON.stringify({ name: "B" });
    const renameKey = "replay-rename-key-1";
    const renamePlan1 = await send(
      request("PATCH", `/api/folders/${aId}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": renameKey },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(renamePlan1.status).toBe(202);
    const cursor1 = ((await renamePlan1.json()) as { cursor: string; processed: number }).cursor;
    expect(s3.objects.get(`${PREFIX}/Vault/B/`)?.metadata).toEqual({
      "markyard-claim": await claimFor(renameKey, "Vault/A"),
    });

    const renamePlan2 = await send(
      request("PATCH", `/api/folders/${aId}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": renameKey },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(renamePlan2.status).toBe(202);
    expect(await renamePlan2.json()).toEqual({ cursor: cursor1, processed: 0 });

    const renameFinish = await send(
      request("PATCH", `/api/folders/${aId}?cursor=${encodeURIComponent(cursor1)}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": renameKey },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(renameFinish.status).toBe(200);
    expect(s3.objects.has(`${PREFIX}/Vault/A/`)).toBe(false);
    expect(s3.objects.get(`${PREFIX}/Vault/B/`)?.metadata).toEqual({});
    expect(new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/B/n.md`)!.bytes)).toBe(
      "# note",
    );

    // 2. Replay PATCH move plan step.
    const bId = pathId("Vault/B");
    const moveBody = JSON.stringify({ parentId: pathId("Vault/Dest") });
    const moveKey = "replay-move-key-1";
    const movePlan1 = await send(
      request("PATCH", `/api/folders/${bId}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": moveKey },
        body: moveBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(movePlan1.status).toBe(202);
    const moveCursor = ((await movePlan1.json()) as { cursor: string }).cursor;
    expect(s3.objects.get(`${PREFIX}/Vault/Dest/B/`)?.metadata).toEqual({
      "markyard-claim": await claimFor(moveKey, "Vault/B"),
    });

    const movePlan2 = await send(
      request("PATCH", `/api/folders/${bId}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": moveKey },
        body: moveBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(movePlan2.status).toBe(202);
    expect(await movePlan2.json()).toEqual({ cursor: moveCursor, processed: 0 });

    const moveFinish = await send(
      request("PATCH", `/api/folders/${bId}?cursor=${encodeURIComponent(moveCursor)}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": moveKey },
        body: moveBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(moveFinish.status).toBe(200);
    expect(s3.objects.has(`${PREFIX}/Vault/B/`)).toBe(false);
    expect(s3.objects.get(`${PREFIX}/Vault/Dest/B/`)?.metadata).toEqual({});
    expect(new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/Dest/B/n.md`)!.bytes)).toBe(
      "# note",
    );

    // 3. Replay DELETE folder plan step: must return the same trash cursor and leave no orphan.
    const movedBId = pathId("Vault/Dest/B");
    const deleteKey = "replay-delete-key-1";
    const delPlan1 = await send(
      request("DELETE", `/api/folders/${movedBId}`, {
        cookie,
        headers: { "idempotency-key": deleteKey },
      }),
      {
        env: s3Env(),
        upstream: s3,
      },
    );
    expect(delPlan1.status).toBe(202);
    const delCursor = ((await delPlan1.json()) as { cursor: string }).cursor;
    expect(s3.objects.get(`${PREFIX}/Vault/.trash/Dest/B/`)?.metadata).toEqual({
      "markyard-claim": await claimFor(deleteKey, "Vault/Dest/B"),
    });

    const delPlan2 = await send(
      request("DELETE", `/api/folders/${movedBId}`, {
        cookie,
        headers: { "idempotency-key": deleteKey },
      }),
      {
        env: s3Env(),
        upstream: s3,
      },
    );
    expect(delPlan2.status).toBe(202);
    expect(await delPlan2.json()).toEqual({ cursor: delCursor, processed: 0 });

    const delFinish = await send(
      request("DELETE", `/api/folders/${movedBId}?cursor=${encodeURIComponent(delCursor)}`, {
        cookie,
        headers: { "idempotency-key": deleteKey },
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(delFinish.status).toBe(204);
    expect(s3.objects.get(`${PREFIX}/Vault/.trash/Dest/B/`)?.metadata).toEqual({});
    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/Dest/B/n.md`)!.bytes),
    ).toBe("# note");
    expect(
      [...s3.objects.keys()].filter((k) => k.startsWith(`${PREFIX}/Vault/.trash/Dest/B `)),
    ).toEqual([]);
  });

  it("renames_and_deletes_an_empty_folder", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/Empty/`, "");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });

    const emptyId = pathId("Vault/Empty");
    const body = JSON.stringify({ name: "StillEmpty" });
    const planRes = await send(
      request("PATCH", `/api/folders/${emptyId}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(planRes.status).toBe(202);
    const { cursor } = (await planRes.json()) as { cursor: string };

    const doneRes = await send(
      request("PATCH", `/api/folders/${emptyId}?cursor=${encodeURIComponent(cursor)}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(doneRes.status).toBe(200);
    expect(s3.objects.has(`${PREFIX}/Vault/Empty/`)).toBe(false);
    expect(s3.objects.has(`${PREFIX}/Vault/StillEmpty/`)).toBe(true);

    const stillEmptyId = pathId("Vault/StillEmpty");
    const delPlan = await send(request("DELETE", `/api/folders/${stillEmptyId}`, { cookie }), {
      env: s3Env(),
      upstream: s3,
    });
    expect(delPlan.status).toBe(202);
    const delCursor = ((await delPlan.json()) as { cursor: string }).cursor;
    const delDone = await send(
      request("DELETE", `/api/folders/${stillEmptyId}?cursor=${encodeURIComponent(delCursor)}`, {
        cookie,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(delDone.status).toBe(204);
    expect(s3.objects.has(`${PREFIX}/Vault/StillEmpty/`)).toBe(false);
    expect(s3.objects.has(`${PREFIX}/Vault/.trash/StillEmpty/`)).toBe(true);
  });

  it("blocks_interleaved_renames_to_the_same_destination_and_leaves_second_source_untouched", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    await s3.seed(`${PREFIX}/Vault/A/a.md`, "from-a");
    await s3.seed(`${PREFIX}/Vault/C/`, "");
    await s3.seed(`${PREFIX}/Vault/C/c.md`, "from-c");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const renameBody = JSON.stringify({ name: "B" });

    const planA = await send(
      request("PATCH", `/api/folders/${pathId("Vault/A")}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(planA.status).toBe(202);
    const cursorA = ((await planA.json()) as { cursor: string }).cursor;

    const planC = await send(
      request("PATCH", `/api/folders/${pathId("Vault/C")}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(planC.status).toBe(409);
    expect((await planC.json()) as { code: string }).toMatchObject({ code: "name_exists" });

    const batchA = await send(
      request("PATCH", `/api/folders/${pathId("Vault/A")}?cursor=${encodeURIComponent(cursorA)}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(batchA.status).toBe(200);

    const vaultKeys = [...s3.objects.keys()]
      .filter((k) => k.startsWith(`${PREFIX}/Vault/`) && k !== `${PREFIX}/Vault/`)
      .map((k) => k.slice(`${PREFIX}/Vault/`.length))
      .sort();
    expect(vaultKeys).toEqual(["B/", "B/a.md", "C/", "C/c.md"]);
    expect(new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/B/a.md`)!.bytes)).toBe(
      "from-a",
    );
    expect(new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/C/c.md`)!.bytes)).toBe(
      "from-c",
    );
  });

  it("rejects_batch_with_409_when_destination_marker_does_not_carry_its_claim", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    await s3.seed(`${PREFIX}/Vault/A/a.md`, "from-a");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const renameBody = JSON.stringify({ name: "B" });

    const planA = await send(
      request("PATCH", `/api/folders/${pathId("Vault/A")}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(planA.status).toBe(202);
    const cursorA = ((await planA.json()) as { cursor: string }).cursor;

    // Simulate device 2 creating folder B independently without device 1's claim.
    s3.objects.delete(`${PREFIX}/Vault/B/`);
    await s3.seed(`${PREFIX}/Vault/B/`, "");

    const batchA = await send(
      request("PATCH", `/api/folders/${pathId("Vault/A")}?cursor=${encodeURIComponent(cursorA)}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(batchA.status).toBe(409);
    expect((await batchA.json()) as { code: string }).toMatchObject({ code: "name_exists" });
    expect(s3.objects.has(`${PREFIX}/Vault/A/a.md`)).toBe(true);
    expect(s3.objects.has(`${PREFIX}/Vault/B/a.md`)).toBe(false);
  });

  it("resumes_without_cursor_after_a_partial_batch_until_all_files_are_moved", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    for (let i = 1; i <= 25; i++) {
      const name = `f-${String(i).padStart(2, "0")}.md`;
      await s3.seed(`${PREFIX}/Vault/A/${name}`, `body-${i}`);
    }
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const aId = pathId("Vault/A");
    const renameBody = JSON.stringify({ name: "B" });

    // Plan + first batch moves 10 of 25 files.
    const partialKey = "partial-resume-key-1";
    const planRes = await send(
      request("PATCH", `/api/folders/${aId}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": partialKey },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(planRes.status).toBe(202);
    const cursor0 = ((await planRes.json()) as { cursor: string }).cursor;

    const batch1 = await send(
      request("PATCH", `/api/folders/${aId}?cursor=${encodeURIComponent(cursor0)}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": partialKey },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(batch1.status).toBe(202);
    expect(s3.objects.has(`${PREFIX}/Vault/B/f-01.md`)).toBe(true);
    expect(s3.objects.has(`${PREFIX}/Vault/A/f-25.md`)).toBe(true);

    // Retry WITHOUT cursor using the same Idempotency-Key -> resumes cleanly instead of 409.
    const retryPlan = await send(
      request("PATCH", `/api/folders/${aId}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": partialKey },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(retryPlan.status).toBe(202);
    let cursor = ((await retryPlan.json()) as { cursor: string }).cursor;

    let done = false;
    for (let i = 0; i < 10; i++) {
      const res = await send(
        request("PATCH", `/api/folders/${aId}?cursor=${encodeURIComponent(cursor)}`, {
          cookie,
          headers: { "content-type": "application/json", "idempotency-key": partialKey },
          body: renameBody,
        }),
        { env: s3Env(), upstream: s3 },
      );
      if (res.status === 200) {
        done = true;
        break;
      }
      expect(res.status).toBe(202);
      cursor = ((await res.json()) as { cursor: string }).cursor;
    }
    expect(done).toBe(true);

    expect([...s3.objects.keys()].filter((k) => k.startsWith(`${PREFIX}/Vault/A/`))).toEqual([]);
    const movedFiles = [...s3.objects.keys()]
      .filter((k) => k.startsWith(`${PREFIX}/Vault/B/`) && !k.endsWith("/"))
      .map((k) => k.slice(`${PREFIX}/Vault/B/`.length))
      .sort();
    expect(movedFiles).toEqual(
      Array.from({ length: 25 }, (_, i) => `f-${String(i + 1).padStart(2, "0")}.md`),
    );
  });

  it("clears_claim_on_completion_and_rejects_markerless_destination_prefixes", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    await s3.seed(`${PREFIX}/Vault/A/first.md`, "first");
    // Marker-less destination created by another tool (no `ToolDir/` marker).
    await s3.seed(`${PREFIX}/Vault/ToolDir/ext.md`, "external");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });

    // Renaming A onto a marker-less prefix must fail 409 without creating a marker.
    const markerlessCollision = await send(
      request("PATCH", `/api/folders/${pathId("Vault/A")}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "ToolDir" }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(markerlessCollision.status).toBe(409);
    expect(s3.objects.has(`${PREFIX}/Vault/ToolDir/`)).toBe(false);

    // Complete A -> B.
    const renameBody = JSON.stringify({ name: "B" });
    const plan1 = await send(
      request("PATCH", `/api/folders/${pathId("Vault/A")}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(plan1.status).toBe(202);
    const cursor1 = ((await plan1.json()) as { cursor: string }).cursor;
    const finish1 = await send(
      request("PATCH", `/api/folders/${pathId("Vault/A")}?cursor=${encodeURIComponent(cursor1)}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(finish1.status).toBe(200);

    // Confirm a claim-clearing PUT without x-amz-meta-markyard-claim happened at completion.
    const destMarkerPuts = s3.calls.filter(
      (c) => c.method === "PUT" && c.key === `${PREFIX}/Vault/B/`,
    );
    expect(destMarkerPuts.length).toBeGreaterThanOrEqual(2);
    expect(destMarkerPuts[0]!.headers.get("x-amz-meta-markyard-claim")).toBeTruthy();
    expect(
      destMarkerPuts[destMarkerPuts.length - 1]!.headers.get("x-amz-meta-markyard-claim"),
    ).toBe(null);

    // Create a brand new folder A and try renaming to B -> must fail 409 (not mistaken for replay).
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    await s3.seed(`${PREFIX}/Vault/A/second.md`, "second");
    const conflictRes = await send(
      request("PATCH", `/api/folders/${pathId("Vault/A")}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(conflictRes.status).toBe(409);
    expect((await conflictRes.json()) as { code: string }).toMatchObject({ code: "name_exists" });
    expect(s3.objects.has(`${PREFIX}/Vault/B/second.md`)).toBe(false);

    // Marker-less source folder also clears claim on completion.
    await s3.seed(`${PREFIX}/Vault/NoMarker/m.md`, "markerless-src");
    const mlPlan = await send(
      request("PATCH", `/api/folders/${pathId("Vault/NoMarker")}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Target" }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(mlPlan.status).toBe(202);
    const mlCursor = ((await mlPlan.json()) as { cursor: string }).cursor;
    const mlDone = await send(
      request(
        "PATCH",
        `/api/folders/${pathId("Vault/NoMarker")}?cursor=${encodeURIComponent(mlCursor)}`,
        {
          cookie,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "Target" }),
        },
      ),
      { env: s3Env(), upstream: s3 },
    );
    expect(mlDone.status).toBe(200);
    const targetPuts = s3.calls.filter(
      (c) => c.method === "PUT" && c.key === `${PREFIX}/Vault/Target/`,
    );
    expect(targetPuts[targetPuts.length - 1]!.headers.get("x-amz-meta-markyard-claim")).toBe(null);
  });

  it("separates_interleaved_folder_trashes_targeting_the_same_trash_slot_and_resumes_replayed_plan", async () => {
    const s3 = new FakeS3();
    const trashKeyA = "interleaved-trash-a";
    const trashKeyB = "interleaved-trash-b";
    const claimA = await claimFor(trashKeyA, "Vault/Archive");
    const slotA = claimedTrashFolderName("Archive", claimA);
    const claimB = await claimFor(trashKeyB, `Vault/${slotA}`);
    const slotB = claimedTrashFolderName(slotA, claimB);

    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/.trash/Archive/`, "");
    await s3.seed(`${PREFIX}/Vault/.trash/Archive/old.md`, "old");
    await s3.seed(`${PREFIX}/Vault/Archive/`, "");
    await s3.seed(`${PREFIX}/Vault/Archive/a.md`, "from-archive");
    await s3.seed(`${PREFIX}/Vault/${slotA}/`, "");
    await s3.seed(`${PREFIX}/Vault/${slotA}/b.md`, "from-slot-a");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });

    // Plan trash for Archive -> `.trash/Archive/` is taken, so it claims `.trash/<slotA>/`.
    const planA1 = await send(
      request("DELETE", `/api/folders/${pathId("Vault/Archive")}`, {
        cookie,
        headers: { "idempotency-key": trashKeyA },
      }),
      {
        env: s3Env(),
        upstream: s3,
      },
    );
    expect(planA1.status).toBe(202);
    const cursorA1 = ((await planA1.json()) as { cursor: string }).cursor;

    // Replay plan for Archive with the same key -> resumes `.trash/<slotA>/` (no second folder).
    const planA2 = await send(
      request("DELETE", `/api/folders/${pathId("Vault/Archive")}`, {
        cookie,
        headers: { "idempotency-key": trashKeyA },
      }),
      {
        env: s3Env(),
        upstream: s3,
      },
    );
    expect(planA2.status).toBe(202);
    expect(((await planA2.json()) as { cursor: string }).cursor).toBe(cursorA1);

    // Interleaved: plan trash for `<slotA>` -> plain `.trash/<slotA>/` is claimed by A, gets `.trash/<slotB>/`.
    const planB = await send(
      request("DELETE", `/api/folders/${pathId(`Vault/${slotA}`)}`, {
        cookie,
        headers: { "idempotency-key": trashKeyB },
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(planB.status).toBe(202);
    const cursorB = ((await planB.json()) as { cursor: string }).cursor;
    expect(cursorB).not.toBe(cursorA1);

    // Complete both trashes.
    const doneA = await send(
      request(
        "DELETE",
        `/api/folders/${pathId("Vault/Archive")}?cursor=${encodeURIComponent(cursorA1)}`,
        { cookie, headers: { "idempotency-key": trashKeyA } },
      ),
      { env: s3Env(), upstream: s3 },
    );
    expect(doneA.status).toBe(204);

    const doneB = await send(
      request(
        "DELETE",
        `/api/folders/${pathId(`Vault/${slotA}`)}?cursor=${encodeURIComponent(cursorB)}`,
        { cookie, headers: { "idempotency-key": trashKeyB } },
      ),
      { env: s3Env(), upstream: s3 },
    );
    expect(doneB.status).toBe(204);

    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/Archive/old.md`)!.bytes),
    ).toBe("old");
    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/${slotA}/a.md`)!.bytes),
    ).toBe("from-archive");
    expect(s3.objects.has(`${PREFIX}/Vault/.trash/${slotA}/b.md`)).toBe(false);
    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/${slotB}/b.md`)!.bytes),
    ).toBe("from-slot-a");
  });

  it("rejects_new_rename_with_different_key_after_lost_plan_202_and_user_file_in_orphan_destination", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    await s3.seed(`${PREFIX}/Vault/A/from-a.md`, "from-a");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const aId = pathId("Vault/A");
    const body = JSON.stringify({ name: "B" });

    // Plan 1 claims B/ with key-1, but its 202 response is lost.
    const lostPlan = await send(
      request("PATCH", `/api/folders/${aId}`, {
        cookie,
        headers: {
          "content-type": "application/json",
          "idempotency-key": "op-key-first-1111",
        },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(lostPlan.status).toBe(202);

    // User puts a file into the visible orphan B/.
    await s3.seed(`${PREFIX}/Vault/B/user.md`, "user-content");

    // Later, a new rename A -> B with a DIFFERENT key must fail 409 (no silent merge).
    const newRename = await send(
      request("PATCH", `/api/folders/${aId}`, {
        cookie,
        headers: {
          "content-type": "application/json",
          "idempotency-key": "op-key-second-2222",
        },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(newRename.status).toBe(409);
    expect((await newRename.json()) as { code: string }).toMatchObject({ code: "name_exists" });
    expect(s3.objects.has(`${PREFIX}/Vault/B/from-a.md`)).toBe(false);
    expect(new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/B/user.md`)!.bytes)).toBe(
      "user-content",
    );
    expect(new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/A/from-a.md`)!.bytes)).toBe(
      "from-a",
    );
  });

  it("resumes_lost_plan_202_with_same_key_and_completes_without_orphan", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    await s3.seed(`${PREFIX}/Vault/A/doc.md`, "doc-body");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const aId = pathId("Vault/A");
    const body = JSON.stringify({ name: "B" });
    const key = "op-key-replay-1234";

    const lostPlan = await send(
      request("PATCH", `/api/folders/${aId}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": key },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(lostPlan.status).toBe(202);
    expect(s3.objects.get(`${PREFIX}/Vault/B/`)?.metadata).toEqual({
      "markyard-claim": await claimFor(key, "Vault/A"),
    });

    const replayPlan = await send(
      request("PATCH", `/api/folders/${aId}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": key },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(replayPlan.status).toBe(202);
    const { cursor } = (await replayPlan.json()) as { cursor: string; processed: number };

    const done = await send(
      request("PATCH", `/api/folders/${aId}?cursor=${encodeURIComponent(cursor)}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": key },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(done.status).toBe(200);
    expect([...s3.objects.keys()].filter((k) => k.startsWith(`${PREFIX}/Vault/A/`))).toEqual([]);
    expect(s3.objects.get(`${PREFIX}/Vault/B/`)?.metadata).toEqual({});
    expect(new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/B/doc.md`)!.bytes)).toBe(
      "doc-body",
    );
  });

  it("returns_409_not_412_when_clearing_put_failed_and_new_folder_A_is_renamed_to_B_with_new_key", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    await s3.seed(`${PREFIX}/Vault/A/note.md`, "original-version");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const aId = pathId("Vault/A");
    const body = JSON.stringify({ name: "B" });

    const plan1 = await send(
      request("PATCH", `/api/folders/${aId}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": "op-key-stale-1111" },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(plan1.status).toBe(202);
    const { cursor } = (await plan1.json()) as { cursor: string };

    // Fail the claim-clearing PUT on `Vault/B/` at completion.
    s3.failOnceOn = { method: "PUT", key: `${PREFIX}/Vault/B/`, status: 502 };
    const failedClear = await send(
      request("PATCH", `/api/folders/${aId}?cursor=${encodeURIComponent(cursor)}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": "op-key-stale-1111" },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(failedClear.status).toBe(502);
    // Source A is gone, B holds the moved file and still carries the stale claim.
    expect(s3.objects.has(`${PREFIX}/Vault/A/`)).toBe(false);
    expect(s3.objects.get(`${PREFIX}/Vault/B/`)?.metadata).toEqual({
      "markyard-claim": await claimFor("op-key-stale-1111", "Vault/A"),
    });

    // Cursorless replay with the ORIGINAL key after completion clears the claim and returns 200.
    // First test that a NEW folder A renamed to B with a NEW key fails cleanly with 409.
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    await s3.seed(`${PREFIX}/Vault/A/note.md`, "new-a-version");
    const newOp = await send(
      request("PATCH", `/api/folders/${aId}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": "op-key-fresh-2222" },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(newOp.status).toBe(409);
    expect((await newOp.json()) as { code: string }).toMatchObject({ code: "name_exists" });
    // B is intact and new A is completely untouched.
    expect(new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/B/note.md`)!.bytes)).toBe(
      "original-version",
    );
    expect(new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/A/note.md`)!.bytes)).toBe(
      "new-a-version",
    );
  });

  it("completes_cursorless_plan_replay_with_same_key_when_source_is_empty_after_failed_clear_put", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    await s3.seed(`${PREFIX}/Vault/A/note.md`, "moved-body");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const aId = pathId("Vault/A");
    const body = JSON.stringify({ name: "B" });
    const key = "op-key-clear-replay-1";

    const plan = await send(
      request("PATCH", `/api/folders/${aId}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": key },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(plan.status).toBe(202);
    const { cursor } = (await plan.json()) as { cursor: string };

    s3.failOnceOn = { method: "PUT", key: `${PREFIX}/Vault/B/`, status: 502 };
    const failedClear = await send(
      request("PATCH", `/api/folders/${aId}?cursor=${encodeURIComponent(cursor)}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": key },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(failedClear.status).toBe(502);

    // Cursorless replay with the same key completes and clears the stale claim.
    const replay = await send(
      request("PATCH", `/api/folders/${aId}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": key },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      id: pathId("Vault/B"),
      name: "B",
      kind: "folder",
    });
    expect(s3.objects.get(`${PREFIX}/Vault/B/`)?.metadata).toEqual({});
  });

  it("validates_idempotency_key_headers_and_cursor_key_matching", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    await s3.seed(`${PREFIX}/Vault/A/a.md`, "a");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const aId = pathId("Vault/A");
    const body = JSON.stringify({ name: "B" });

    // Malformed headers -> 400 invalid_request with zero S3 writes.
    for (const badKey of ["short", "bad key with spaces!", "", "a".repeat(65)]) {
      const badPatch = await send(
        request("PATCH", `/api/folders/${aId}`, {
          cookie,
          headers: { "content-type": "application/json", "idempotency-key": badKey },
          body,
        }),
        { env: s3Env(), upstream: s3 },
      );
      expect(badPatch.status, `PATCH badKey=${JSON.stringify(badKey)}`).toBe(400);
      expect((await badPatch.json()) as { code: string }).toMatchObject({
        code: "invalid_request",
      });

      const badDel = await send(
        request("DELETE", `/api/folders/${aId}`, {
          cookie,
          headers: { "idempotency-key": badKey },
        }),
        { env: s3Env(), upstream: s3 },
      );
      expect(badDel.status, `DELETE badKey=${JSON.stringify(badKey)}`).toBe(400);
      expect((await badDel.json()) as { code: string }).toMatchObject({
        code: "invalid_request",
      });
    }
    expect(s3.calls).toEqual([]);

    // Valid plan with key-1.
    const plan = await send(
      request("PATCH", `/api/folders/${aId}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": "valid-key-1111" },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(plan.status).toBe(202);
    const { cursor } = (await plan.json()) as { cursor: string };

    // Batch with header key differing from cursor key -> 400.
    const headerMismatch = await send(
      request("PATCH", `/api/folders/${aId}?cursor=${encodeURIComponent(cursor)}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": "other-key-2222" },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(headerMismatch.status).toBe(400);
    expect((await headerMismatch.json()) as { code: string }).toMatchObject({
      code: "invalid_request",
    });

    // Batch whose cursor key mismatches the destination marker's claim -> 409.
    const cursorForDifferentKey = base64UrlNoPad(
      utf8(
        JSON.stringify({
          d: "Vault/B",
          p: 0,
          c: await claimFor("other-key-2222", "Vault/A"),
        }),
      ),
    );
    const markerMismatch = await send(
      request("PATCH", `/api/folders/${aId}?cursor=${encodeURIComponent(cursorForDifferentKey)}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": "other-key-2222" },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(markerMismatch.status).toBe(409);
    expect((await markerMismatch.json()) as { code: string }).toMatchObject({
      code: "name_exists",
    });
  });

  it("completes_a_plan_without_idempotency_key_header_using_a_server_nonce", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/Legacy/`, "");
    await s3.seed(`${PREFIX}/Vault/Legacy/n.md`, "legacy");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const id = pathId("Vault/Legacy");
    const body = JSON.stringify({ name: "RenamedLegacy" });

    const plan = await send(
      request("PATCH", `/api/folders/${id}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(plan.status).toBe(202);
    const claim = s3.objects.get(`${PREFIX}/Vault/RenamedLegacy/`)?.metadata["markyard-claim"];
    expect(claim).toMatch(/^[A-Za-z0-9_-]{8,64}\.[0-9a-f]{32}$/);
    expect(claim).not.toBe(pathId("Vault/Legacy"));
    const { cursor } = (await plan.json()) as { cursor: string };

    // A second headerless plan does NOT share the server nonce -> fails 409 safely.
    const secondPlan = await send(
      request("PATCH", `/api/folders/${id}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(secondPlan.status).toBe(409);

    // Completing with the cursor finishes cleanly.
    const done = await send(
      request("PATCH", `/api/folders/${id}?cursor=${encodeURIComponent(cursor)}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(done.status).toBe(200);
    expect(s3.objects.get(`${PREFIX}/Vault/RenamedLegacy/`)?.metadata).toEqual({});
    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/RenamedLegacy/n.md`)!.bytes),
    ).toBe("legacy");
  });

  it("replays_large_trash_plan_without_listing_and_separates_different_keys_within_50_subrequests", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    // Marker-less source folder forces 3 S3 calls in liveFolder().
    await s3.seed(`${PREFIX}/Vault/Huge/doc.md`, "doc");
    // Seed 60 existing trash candidates (exceeding any sequential probe budget).
    await s3.seed(`${PREFIX}/Vault/.trash/Huge/`, "");
    for (let i = 1; i <= 59; i++) {
      await s3.seed(`${PREFIX}/Vault/.trash/Huge ${i}/`, "");
    }
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const hugeId = pathId("Vault/Huge");
    const key1 = "trash-budget-key-1";
    const key2 = "trash-budget-key-2";
    const claim1 = await claimFor(key1, "Vault/Huge");
    const claim2 = await claimFor(key2, "Vault/Huge");
    const slot1 = claimedTrashFolderName("Huge", claim1);
    const slot2 = claimedTrashFolderName("Huge", claim2);
    expect(slot1).not.toBe(slot2);

    // Plan with key1 claims exactly one derived slot `Huge <n(key1)>` within 50 calls.
    let prevCalls = s3.calls.length;
    const plan1 = await send(
      request("DELETE", `/api/folders/${hugeId}`, {
        cookie,
        headers: { "idempotency-key": key1 },
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(plan1.status).toBe(202);
    expect(s3.calls.length - prevCalls).toBeLessThanOrEqual(50);
    const cursor1 = ((await plan1.json()) as { cursor: string }).cursor;
    expect(s3.objects.get(`${PREFIX}/Vault/.trash/${slot1}/`)?.metadata).toEqual({
      "markyard-claim": claim1,
    });

    // Replay with the same key returns the exact same cursor within 50 calls and adds no slot.
    const countBeforeReplay = s3.objects.size;
    prevCalls = s3.calls.length;
    const replay = await send(
      request("DELETE", `/api/folders/${hugeId}`, {
        cookie,
        headers: { "idempotency-key": key1 },
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(replay.status).toBe(202);
    expect(s3.calls.length - prevCalls).toBeLessThanOrEqual(50);
    expect(((await replay.json()) as { cursor: string }).cursor).toBe(cursor1);
    expect(s3.objects.size).toBe(countBeforeReplay);

    // A different key claims a distinct derived slot `Huge <n(key2)>` within 50 calls.
    prevCalls = s3.calls.length;
    const plan2 = await send(
      request("DELETE", `/api/folders/${hugeId}`, {
        cookie,
        headers: { "idempotency-key": key2 },
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(plan2.status).toBe(202);
    expect(s3.calls.length - prevCalls).toBeLessThanOrEqual(50);
    const cursor2 = ((await plan2.json()) as { cursor: string }).cursor;
    expect(cursor2).not.toBe(cursor1);
    expect(s3.objects.get(`${PREFIX}/Vault/.trash/${slot2}/`)?.metadata).toEqual({
      "markyard-claim": claim2,
    });

    // Complete op 1 -> moves doc into `Huge <n(key1)>` and clears the claim metadata.
    const done1 = await send(
      request("DELETE", `/api/folders/${hugeId}?cursor=${encodeURIComponent(cursor1)}`, {
        cookie,
        headers: { "idempotency-key": key1 },
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(done1.status).toBe(204);
    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/${slot1}/doc.md`)!.bytes),
    ).toBe("doc");
    expect(s3.objects.get(`${PREFIX}/Vault/.trash/${slot1}/`)?.metadata).toEqual({});

    // Simulate lost final 204 (source already gone, claim still on derived marker): replay finishes 204 in <= 50 calls.
    await s3.seed(`${PREFIX}/Vault/.trash/${slot1}/`, "", {
      metadata: { "markyard-claim": claim1 },
    });
    prevCalls = s3.calls.length;
    const missingReplay = await send(
      request("DELETE", `/api/folders/${hugeId}`, {
        cookie,
        headers: { "idempotency-key": key1 },
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(missingReplay.status).toBe(204);
    expect(s3.calls.length - prevCalls).toBeLessThanOrEqual(50);
    expect(s3.objects.get(`${PREFIX}/Vault/.trash/${slot1}/`)?.metadata).toEqual({});
  });

  it("skips_file_and_markerless_trash_collisions_and_fails_409_when_both_slots_are_foreign", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/Blocked/`, "");
    await s3.seed(`${PREFIX}/Vault/Blocked/a.md`, "a");
    // A plain file occupies `.trash/Blocked`.
    await s3.seed(`${PREFIX}/Vault/.trash/Blocked`, "plain-file");

    await s3.seed(`${PREFIX}/Vault/Markerless/`, "");
    await s3.seed(`${PREFIX}/Vault/Markerless/b.md`, "b");
    // A marker-less prefix occupies `.trash/Markerless/`.
    await s3.seed(`${PREFIX}/Vault/.trash/Markerless/old.md`, "old");

    const fullKey = "trash-both-taken-1";
    const fullClaim = await claimFor(fullKey, "Vault/Full");
    const fullSlot = claimedTrashFolderName("Full", fullClaim);
    await s3.seed(`${PREFIX}/Vault/Full/`, "");
    await s3.seed(`${PREFIX}/Vault/Full/c.md`, "c");
    await s3.seed(`${PREFIX}/Vault/.trash/Full/`, "");
    await s3.seed(`${PREFIX}/Vault/.trash/${fullSlot}/`, "");

    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });

    const blockedKey = "trash-blocked-key-1";
    const blockedSlot = claimedTrashFolderName(
      "Blocked",
      await claimFor(blockedKey, "Vault/Blocked"),
    );
    const blockedPlan = await send(
      request("DELETE", `/api/folders/${pathId("Vault/Blocked")}`, {
        cookie,
        headers: { "idempotency-key": blockedKey },
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(blockedPlan.status).toBe(202);
    expect(s3.objects.has(`${PREFIX}/Vault/.trash/${blockedSlot}/`)).toBe(true);
    expect(new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/Blocked`)!.bytes)).toBe(
      "plain-file",
    );

    const markerlessKey = "trash-markerless-1";
    const markerlessSlot = claimedTrashFolderName(
      "Markerless",
      await claimFor(markerlessKey, "Vault/Markerless"),
    );
    const markerlessPlan = await send(
      request("DELETE", `/api/folders/${pathId("Vault/Markerless")}`, {
        cookie,
        headers: { "idempotency-key": markerlessKey },
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(markerlessPlan.status).toBe(202);
    expect(s3.objects.has(`${PREFIX}/Vault/.trash/${markerlessSlot}/`)).toBe(true);
    expect(s3.objects.has(`${PREFIX}/Vault/.trash/Markerless/`)).toBe(false);

    const fullPlan = await send(
      request("DELETE", `/api/folders/${pathId("Vault/Full")}`, {
        cookie,
        headers: { "idempotency-key": fullKey },
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(fullPlan.status).toBe(409);
    expect((await fullPlan.json()) as { code: string }).toMatchObject({ code: "name_exists" });
  });

  it("rejects_same_key_from_different_source_to_same_destination_after_partial_batch", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    for (let i = 1; i <= 15; i++) {
      await s3.seed(`${PREFIX}/Vault/A/a-${String(i).padStart(2, "0")}.md`, `a-body-${i}`);
    }
    await s3.seed(`${PREFIX}/Vault/C/`, "");
    await s3.seed(`${PREFIX}/Vault/C/c-01.md`, "c-body-1");
    await s3.seed(`${PREFIX}/Vault/C/c-02.md`, "c-body-2");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const aId = pathId("Vault/A");
    const cId = pathId("Vault/C");
    const renameBody = JSON.stringify({ name: "B" });
    const sharedKey = "shared-key-p1b-1";

    // Plan A -> B and run one partial batch (10 of 15 files moved into B).
    const planA = await send(
      request("PATCH", `/api/folders/${aId}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": sharedKey },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(planA.status).toBe(202);
    const cursorA0 = ((await planA.json()) as { cursor: string }).cursor;

    const batchA1 = await send(
      request("PATCH", `/api/folders/${aId}?cursor=${encodeURIComponent(cursorA0)}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": sharedKey },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(batchA1.status).toBe(202);
    const cursorA1 = ((await batchA1.json()) as { cursor: string }).cursor;
    expect(s3.objects.has(`${PREFIX}/Vault/B/a-01.md`)).toBe(true);
    expect(s3.objects.has(`${PREFIX}/Vault/A/a-15.md`)).toBe(true);

    // Planning C -> B with the same Idempotency-Key must fail 409 without touching B or C.
    const planC = await send(
      request("PATCH", `/api/folders/${cId}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": sharedKey },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(planC.status).toBe(409);
    expect((await planC.json()) as { code: string }).toMatchObject({ code: "name_exists" });
    expect(s3.objects.has(`${PREFIX}/Vault/B/c-01.md`)).toBe(false);
    expect(s3.objects.has(`${PREFIX}/Vault/B/c-02.md`)).toBe(false);
    expect(new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/C/c-01.md`)!.bytes)).toBe(
      "c-body-1",
    );
    expect(new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/C/c-02.md`)!.bytes)).toBe(
      "c-body-2",
    );

    // A's own continuation still completes cleanly.
    const batchA2 = await send(
      request("PATCH", `/api/folders/${aId}?cursor=${encodeURIComponent(cursorA1)}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": sharedKey },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(batchA2.status).toBe(200);
    expect([...s3.objects.keys()].filter((k) => k.startsWith(`${PREFIX}/Vault/A/`))).toEqual([]);
    expect(s3.objects.get(`${PREFIX}/Vault/B/`)?.metadata).toEqual({});
    const bFiles = [...s3.objects.keys()]
      .filter((k) => k.startsWith(`${PREFIX}/Vault/B/`) && !k.endsWith("/"))
      .map((k) => k.slice(`${PREFIX}/Vault/B/`.length))
      .sort();
    expect(bFiles).toEqual(
      Array.from({ length: 15 }, (_, i) => `a-${String(i + 1).padStart(2, "0")}.md`),
    );
    expect(s3.objects.has(`${PREFIX}/Vault/C/c-01.md`)).toBe(true);
    expect(s3.objects.has(`${PREFIX}/Vault/C/c-02.md`)).toBe(true);
  });

  it("rejects_cursor_replayed_against_a_different_source_folder_with_or_without_key", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    await s3.seed(`${PREFIX}/Vault/A/a.md`, "from-a");
    await s3.seed(`${PREFIX}/Vault/C/`, "");
    await s3.seed(`${PREFIX}/Vault/C/c.md`, "from-c");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const aId = pathId("Vault/A");
    const cId = pathId("Vault/C");
    const renameBody = JSON.stringify({ name: "B" });
    const key = "shared-key-p3-11";

    const planA = await send(
      request("PATCH", `/api/folders/${aId}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(planA.status).toBe(202);
    const { cursor: cursorA } = (await planA.json()) as { cursor: string };

    // Replaying A's cursor on C with A's key -> 409, nothing moved.
    const replayWithKey = await send(
      request("PATCH", `/api/folders/${cId}?cursor=${encodeURIComponent(cursorA)}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(replayWithKey.status).toBe(409);
    expect((await replayWithKey.json()) as { code: string }).toMatchObject({
      code: "name_exists",
    });

    // Replaying A's cursor on C without an Idempotency-Key header -> 409, nothing moved.
    const replayWithoutKey = await send(
      request("PATCH", `/api/folders/${cId}?cursor=${encodeURIComponent(cursorA)}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(replayWithoutKey.status).toBe(409);
    expect((await replayWithoutKey.json()) as { code: string }).toMatchObject({
      code: "name_exists",
    });

    expect(s3.objects.has(`${PREFIX}/Vault/C/c.md`)).toBe(true);
    expect(s3.objects.has(`${PREFIX}/Vault/B/c.md`)).toBe(false);
    expect(s3.objects.has(`${PREFIX}/Vault/A/a.md`)).toBe(true);
    expect(s3.objects.has(`${PREFIX}/Vault/B/a.md`)).toBe(false);
  });

  it("does_not_resume_another_source_folders_trash_slot_when_reusing_same_key", async () => {
    const s3 = new FakeS3();
    const sharedKey = "shared-trash-key-1";
    const claimA = await claimFor(sharedKey, "Vault/Archive");
    const slotA = claimedTrashFolderName("Archive", claimA);
    const claimB = await claimFor(sharedKey, `Vault/${slotA}`);
    const slotB = claimedTrashFolderName(slotA, claimB);

    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/.trash/Archive/`, "");
    await s3.seed(`${PREFIX}/Vault/.trash/Archive/old.md`, "old");
    await s3.seed(`${PREFIX}/Vault/Archive/`, "");
    await s3.seed(`${PREFIX}/Vault/Archive/a.md`, "from-archive");
    await s3.seed(`${PREFIX}/Vault/${slotA}/`, "");
    await s3.seed(`${PREFIX}/Vault/${slotA}/b.md`, "from-slot-a");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const archiveId = pathId("Vault/Archive");
    const slotAId = pathId(`Vault/${slotA}`);

    // Plan trash for Archive -> claims `.trash/<slotA>/`.
    const planA = await send(
      request("DELETE", `/api/folders/${archiveId}`, {
        cookie,
        headers: { "idempotency-key": sharedKey },
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(planA.status).toBe(202);
    const cursorA = ((await planA.json()) as { cursor: string }).cursor;

    // Plan trash for `<slotA>` with the SAME key must NOT resume `.trash/<slotA>/`.
    const planB = await send(
      request("DELETE", `/api/folders/${slotAId}`, {
        cookie,
        headers: { "idempotency-key": sharedKey },
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(planB.status).toBe(202);
    const cursorB = ((await planB.json()) as { cursor: string }).cursor;
    expect(cursorB).not.toBe(cursorA);
    expect(s3.objects.has(`${PREFIX}/Vault/.trash/${slotB}/`)).toBe(true);

    // Replaying Archive's cursor on `<slotA>` must fail 409 without moving anything.
    const crossBatch = await send(
      request("DELETE", `/api/folders/${slotAId}?cursor=${encodeURIComponent(cursorA)}`, {
        cookie,
        headers: { "idempotency-key": sharedKey },
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(crossBatch.status).toBe(409);
    expect((await crossBatch.json()) as { code: string }).toMatchObject({ code: "name_exists" });
    expect(s3.objects.has(`${PREFIX}/Vault/${slotA}/b.md`)).toBe(true);
    expect(s3.objects.has(`${PREFIX}/Vault/.trash/${slotA}/b.md`)).toBe(false);

    // Both trashes complete cleanly into their own distinct slots.
    const doneA = await send(
      request("DELETE", `/api/folders/${archiveId}?cursor=${encodeURIComponent(cursorA)}`, {
        cookie,
        headers: { "idempotency-key": sharedKey },
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(doneA.status).toBe(204);

    const doneB = await send(
      request("DELETE", `/api/folders/${slotAId}?cursor=${encodeURIComponent(cursorB)}`, {
        cookie,
        headers: { "idempotency-key": sharedKey },
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(doneB.status).toBe(204);

    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/Archive/old.md`)!.bytes),
    ).toBe("old");
    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/${slotA}/a.md`)!.bytes),
    ).toBe("from-archive");
    expect(s3.objects.has(`${PREFIX}/Vault/.trash/${slotA}/b.md`)).toBe(false);
    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/${slotB}/b.md`)!.bytes),
    ).toBe("from-slot-a");
  });
});

describe("S3 folder claim release (#145)", () => {
  const noS3Writes = (s3: FakeS3, since: number) =>
    s3.calls.slice(since).filter((c) => c.method === "PUT" || c.method === "DELETE");

  it("releases_an_empty_ghost_destination_left_by_a_lost_plan_202", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    await s3.seed(`${PREFIX}/Vault/A/from-a.md`, "from-a");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const aId = pathId("Vault/A");
    const key = "op-key-ghost-1111";
    const body = JSON.stringify({ name: "B" });

    // Plan claims B/ with key, but its 202 response is lost.
    const lostPlan = await send(
      request("PATCH", `/api/folders/${aId}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": key },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(lostPlan.status).toBe(202);
    expect(s3.objects.has(`${PREFIX}/Vault/B/`)).toBe(true);

    const callsBefore = s3.calls.length;
    const release = await send(
      request("POST", `/api/folders/${aId}/release-claim`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": key },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(release.status).toBe(204);
    expect(s3.calls.length - callsBefore).toBeLessThanOrEqual(3);
    expect(s3.objects.has(`${PREFIX}/Vault/B/`)).toBe(false);
    expect(new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/A/from-a.md`)!.bytes)).toBe(
      "from-a",
    );
  });

  it("releases_an_empty_ghost_destination_for_a_move_body", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    await s3.seed(`${PREFIX}/Vault/A/doc.md`, "doc");
    await s3.seed(`${PREFIX}/Vault/Dest/`, "");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const aId = pathId("Vault/A");
    const destParentId = pathId("Vault/Dest");
    const key = "op-key-move-1111";
    const body = JSON.stringify({ parentId: destParentId });

    const lostPlan = await send(
      request("PATCH", `/api/folders/${aId}`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": key },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(lostPlan.status).toBe(202);
    expect(s3.objects.has(`${PREFIX}/Vault/Dest/A/`)).toBe(true);

    const callsBefore = s3.calls.length;
    const release = await send(
      request("POST", `/api/folders/${aId}/release-claim`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": key },
        body,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(release.status).toBe(204);
    expect(s3.calls.length - callsBefore).toBeLessThanOrEqual(3);
    expect(s3.objects.has(`${PREFIX}/Vault/Dest/A/`)).toBe(false);
    expect(s3.objects.has(`${PREFIX}/Vault/Dest/`)).toBe(true);
    expect(new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/A/doc.md`)!.bytes)).toBe("doc");
  });

  it("keeps_unclaimed_empty_user_folder_untouched", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    await s3.seed(`${PREFIX}/Vault/B/`, "");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const callsBefore = s3.calls.length;
    const release = await send(
      request("POST", `/api/folders/${pathId("Vault/A")}/release-claim`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": "op-key-unclaimed-1" },
        body: JSON.stringify({ name: "B" }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(release.status).toBe(204);
    expect(noS3Writes(s3, callsBefore)).toEqual([]);
    expect(s3.objects.has(`${PREFIX}/Vault/B/`)).toBe(true);
  });

  it("keeps_destination_untouched_when_key_does_not_match", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    await s3.seed(`${PREFIX}/Vault/B/`, "", {
      metadata: { "markyard-claim": await claimFor("op-key-owner-1111", "Vault/A") },
    });
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const callsBefore = s3.calls.length;
    const release = await send(
      request("POST", `/api/folders/${pathId("Vault/A")}/release-claim`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": "op-key-other-2222" },
        body: JSON.stringify({ name: "B" }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(release.status).toBe(204);
    expect(noS3Writes(s3, callsBefore)).toEqual([]);
    expect(s3.objects.has(`${PREFIX}/Vault/B/`)).toBe(true);
  });

  it("keeps_destination_untouched_when_same_key_belongs_to_another_source", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    await s3.seed(`${PREFIX}/Vault/Other/`, "");
    await s3.seed(`${PREFIX}/Vault/B/`, "", {
      metadata: { "markyard-claim": await claimFor("op-key-shared-1111", "Vault/Other") },
    });
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const callsBefore = s3.calls.length;
    const release = await send(
      request("POST", `/api/folders/${pathId("Vault/A")}/release-claim`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": "op-key-shared-1111" },
        body: JSON.stringify({ name: "B" }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(release.status).toBe(204);
    expect(noS3Writes(s3, callsBefore)).toEqual([]);
    expect(s3.objects.has(`${PREFIX}/Vault/B/`)).toBe(true);
  });

  it("keeps_non_empty_destination_untouched", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    await s3.seed(`${PREFIX}/Vault/B/`, "", {
      metadata: { "markyard-claim": await claimFor("op-key-nonempty-1", "Vault/A") },
    });
    await s3.seed(`${PREFIX}/Vault/B/user.md`, "important");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const callsBefore = s3.calls.length;
    const release = await send(
      request("POST", `/api/folders/${pathId("Vault/A")}/release-claim`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": "op-key-nonempty-1" },
        body: JSON.stringify({ name: "B" }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(release.status).toBe(204);
    expect(noS3Writes(s3, callsBefore)).toEqual([]);
    expect(s3.objects.has(`${PREFIX}/Vault/B/`)).toBe(true);
    expect(new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/B/user.md`)!.bytes)).toBe(
      "important",
    );
  });

  it("never_touches_matching_claim_under_another_account_prefix", async () => {
    const s3 = new FakeS3();
    const otherPrefix = "vaults/other@example.com";
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    await s3.seed(`${otherPrefix}/Vault/B/`, "", {
      metadata: { "markyard-claim": await claimFor("op-key-cross-1111", "Vault/A") },
    });
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const callsBefore = s3.calls.length;
    const release = await send(
      request("POST", `/api/folders/${pathId("Vault/A")}/release-claim`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": "op-key-cross-1111" },
        body: JSON.stringify({ name: "B" }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(release.status).toBe(204);
    expect(noS3Writes(s3, callsBefore)).toEqual([]);
    expect(s3.objects.has(`${otherPrefix}/Vault/B/`)).toBe(true);
  });

  it("rejects_root_folder_rename_and_move_without_s3_writes", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/Sub/`, "");
    const rootId = pathId("Vault");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: rootId,
      iat: NOW,
      ep: 0,
    });

    const renameRoot = await send(
      request("POST", `/api/folders/${rootId}/release-claim`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": "op-key-root-1111" },
        body: JSON.stringify({ name: "Renamed" }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(renameRoot.status).toBe(400);
    expect((await renameRoot.json()) as { code: string }).toMatchObject({
      code: "invalid_request",
    });

    const moveRoot = await send(
      request("POST", `/api/folders/${rootId}/release-claim`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": "op-key-root-1111" },
        body: JSON.stringify({ parentId: pathId("Vault/Sub") }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(moveRoot.status).toBe(400);
    expect((await moveRoot.json()) as { code: string }).toMatchObject({ code: "invalid_move" });
    expect(noS3Writes(s3, 0)).toEqual([]);
  });

  it("rejects_hidden_destinations_with_404_and_no_s3_writes", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const aId = pathId("Vault/A");

    for (const body of [
      JSON.stringify({ name: ".trash" }),
      JSON.stringify({ name: ".markyard" }),
      JSON.stringify({ parentId: pathId("Vault/.trash") }),
      JSON.stringify({ parentId: pathId("Vault/.markyard/sub") }),
    ]) {
      const res = await send(
        request("POST", `/api/folders/${aId}/release-claim`, {
          cookie,
          headers: { "content-type": "application/json", "idempotency-key": "op-key-hidden-1" },
          body,
        }),
        { env: s3Env(), upstream: s3 },
      );
      expect(res.status, body).toBe(404);
      expect((await res.json()) as { code: string }).toMatchObject({ code: "not_found" });
    }
    expect(noS3Writes(s3, 0)).toEqual([]);
  });

  it("rejects_same_path_and_cycle_destinations_with_400_invalid_move_and_no_s3_writes", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    await s3.seed(`${PREFIX}/Vault/A/Sub/`, "");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const aId = pathId("Vault/A");

    const samePath = await send(
      request("POST", `/api/folders/${aId}/release-claim`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": "op-key-same-1111" },
        body: JSON.stringify({ name: "A" }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(samePath.status).toBe(400);
    expect((await samePath.json()) as { code: string }).toMatchObject({ code: "invalid_move" });

    const underSelf = await send(
      request("POST", `/api/folders/${aId}/release-claim`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": "op-key-cycle-111" },
        body: JSON.stringify({ parentId: pathId("Vault/A/Sub") }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(underSelf.status).toBe(400);
    expect((await underSelf.json()) as { code: string }).toMatchObject({ code: "invalid_move" });
    expect(noS3Writes(s3, 0)).toEqual([]);
  });

  it("rejects_invalid_id_missing_or_invalid_key_and_bad_body_without_s3_writes", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/A/`, "");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const aId = pathId("Vault/A");

    const badId = await send(
      request("POST", "/api/folders/bad!id/release-claim", {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": "op-key-valid-111" },
        body: JSON.stringify({ name: "B" }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(badId.status).toBe(404);

    const missingKey = await send(
      request("POST", `/api/folders/${aId}/release-claim`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "B" }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(missingKey.status).toBe(400);
    expect((await missingKey.json()) as { code: string }).toMatchObject({
      code: "invalid_request",
    });

    const invalidKey = await send(
      request("POST", `/api/folders/${aId}/release-claim`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": "bad key!" },
        body: JSON.stringify({ name: "B" }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(invalidKey.status).toBe(400);
    expect((await invalidKey.json()) as { code: string }).toMatchObject({
      code: "invalid_request",
    });

    const badBody = await send(
      request("POST", `/api/folders/${aId}/release-claim`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": "op-key-valid-111" },
        body: "{not-json",
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(badBody.status).toBe(400);
    expect((await badBody.json()) as { code: string }).toMatchObject({
      code: "invalid_request",
    });

    const badMoveBody = await send(
      request("POST", `/api/folders/${aId}/release-claim`, {
        cookie,
        headers: { "content-type": "application/json", "idempotency-key": "op-key-valid-111" },
        body: JSON.stringify({ parentId: 123 }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(badMoveBody.status).toBe(400);
    expect((await badMoveBody.json()) as { code: string }).toMatchObject({
      code: "invalid_request",
    });

    expect(noS3Writes(s3, 0)).toEqual([]);
  });
});

describe("S3 attachments folder relocate (#160)", () => {
  /** Runs a folder PATCH through its plan and every batch; answers the final status and body. */
  const patchFolder = async (
    s3: FakeS3,
    cookie: string,
    id: string,
    body: Record<string, string>,
  ): Promise<{ status: number; node?: { id: string; name: string; kind: string } }> => {
    const init = {
      cookie,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    };
    let res = await send(request("PATCH", `/api/folders/${id}`, init), {
      env: s3Env(),
      upstream: s3,
    });
    for (let rounds = 0; res.status === 202 && rounds < 20; rounds++) {
      const { cursor } = (await res.json()) as { cursor: string };
      res = await send(
        request("PATCH", `/api/folders/${id}?cursor=${encodeURIComponent(cursor)}`, init),
        { env: s3Env(), upstream: s3 },
      );
    }
    return res.status === 200
      ? { status: 200, node: (await res.json()) as { id: string; name: string; kind: string } }
      : { status: res.status };
  };

  it("answers_the_new_id_on_move_so_only_that_id_renames_into_a_new_nested_path", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/_attachments/`, "");
    const files = ["cat.png", "dog.jpg", ATTACHMENT_SIDECAR_NAME];
    for (const name of files) {
      await s3.seed(`${PREFIX}/Vault/_attachments/${name}`, `bytes-of-${name}`);
    }
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });

    const created = await send(
      request("POST", `/api/folders/${pathId("Vault")}/folders`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Assets" }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(created.status).toBe(201);
    const assets = (await created.json()) as { id: string };

    const oldId = pathId("Vault/_attachments");
    const moved = await patchFolder(s3, cookie, oldId, { parentId: assets.id });
    expect(moved).toEqual({
      status: 200,
      node: expect.objectContaining({
        id: pathId("Vault/Assets/_attachments"),
        name: "_attachments",
      }),
    });

    // The id the client held before the move is stale now: renaming it is the 404 of #160.
    expect((await patchFolder(s3, cookie, oldId, { name: "Images" })).status).toBe(404);

    const renamed = await patchFolder(s3, cookie, moved.node!.id, { name: "Images" });
    expect(renamed).toEqual({
      status: 200,
      node: expect.objectContaining({ id: pathId("Vault/Assets/Images"), name: "Images" }),
    });
    for (const name of files) {
      const object = s3.objects.get(`${PREFIX}/Vault/Assets/Images/${name}`);
      expect(new TextDecoder().decode(object?.bytes), name).toBe(`bytes-of-${name}`);
    }
    const leftovers = [...s3.objects.keys()].filter(
      (key) =>
        key.startsWith(`${PREFIX}/Vault/_attachments/`) ||
        key.startsWith(`${PREFIX}/Vault/Assets/_attachments/`),
    );
    expect(leftovers).toEqual([]);
  });
});
