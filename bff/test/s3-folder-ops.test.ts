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

    // Recreate Archive with overlapping file name and delete again -> goes to `.trash/Archive 1/`.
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
    // Second trashed copy lands under `Archive 1`.
    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/Archive 1/n-1.md`)!.bytes),
    ).toBe("second-1");
    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/Archive 1/new.md`)!.bytes),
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
    const renamePlan1 = await send(
      request("PATCH", `/api/folders/${aId}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(renamePlan1.status).toBe(202);
    const cursor1 = ((await renamePlan1.json()) as { cursor: string; processed: number }).cursor;
    expect(s3.objects.get(`${PREFIX}/Vault/B/`)?.metadata).toEqual({
      "markyard-claim": pathId("Vault/A"),
    });

    const renamePlan2 = await send(
      request("PATCH", `/api/folders/${aId}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(renamePlan2.status).toBe(202);
    expect(await renamePlan2.json()).toEqual({ cursor: cursor1, processed: 0 });

    const renameFinish = await send(
      request("PATCH", `/api/folders/${aId}?cursor=${encodeURIComponent(cursor1)}`, {
        cookie,
        headers: { "content-type": "application/json" },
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
    const movePlan1 = await send(
      request("PATCH", `/api/folders/${bId}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: moveBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(movePlan1.status).toBe(202);
    const moveCursor = ((await movePlan1.json()) as { cursor: string }).cursor;
    expect(s3.objects.get(`${PREFIX}/Vault/Dest/B/`)?.metadata).toEqual({
      "markyard-claim": pathId("Vault/B"),
    });

    const movePlan2 = await send(
      request("PATCH", `/api/folders/${bId}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: moveBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(movePlan2.status).toBe(202);
    expect(await movePlan2.json()).toEqual({ cursor: moveCursor, processed: 0 });

    const moveFinish = await send(
      request("PATCH", `/api/folders/${bId}?cursor=${encodeURIComponent(moveCursor)}`, {
        cookie,
        headers: { "content-type": "application/json" },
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
    const delPlan1 = await send(request("DELETE", `/api/folders/${movedBId}`, { cookie }), {
      env: s3Env(),
      upstream: s3,
    });
    expect(delPlan1.status).toBe(202);
    const delCursor = ((await delPlan1.json()) as { cursor: string }).cursor;
    expect(s3.objects.get(`${PREFIX}/Vault/.trash/Dest/B/`)?.metadata).toEqual({
      "markyard-claim": pathId("Vault/Dest/B"),
    });

    const delPlan2 = await send(request("DELETE", `/api/folders/${movedBId}`, { cookie }), {
      env: s3Env(),
      upstream: s3,
    });
    expect(delPlan2.status).toBe(202);
    expect(await delPlan2.json()).toEqual({ cursor: delCursor, processed: 0 });

    const delFinish = await send(
      request("DELETE", `/api/folders/${movedBId}?cursor=${encodeURIComponent(delCursor)}`, {
        cookie,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(delFinish.status).toBe(204);
    expect(s3.objects.get(`${PREFIX}/Vault/.trash/Dest/B/`)?.metadata).toEqual({});
    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/Dest/B/n.md`)!.bytes),
    ).toBe("# note");
    expect(
      [...s3.objects.keys()].filter((k) => k.startsWith(`${PREFIX}/Vault/.trash/Dest/B 1`)),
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
    const planRes = await send(
      request("PATCH", `/api/folders/${aId}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(planRes.status).toBe(202);
    const cursor0 = ((await planRes.json()) as { cursor: string }).cursor;

    const batch1 = await send(
      request("PATCH", `/api/folders/${aId}?cursor=${encodeURIComponent(cursor0)}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: renameBody,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(batch1.status).toBe(202);
    expect(s3.objects.has(`${PREFIX}/Vault/B/f-01.md`)).toBe(true);
    expect(s3.objects.has(`${PREFIX}/Vault/A/f-25.md`)).toBe(true);

    // Retry WITHOUT cursor -> resumes cleanly instead of 409.
    const retryPlan = await send(
      request("PATCH", `/api/folders/${aId}`, {
        cookie,
        headers: { "content-type": "application/json" },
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
          headers: { "content-type": "application/json" },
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
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/.trash/Archive/`, "");
    await s3.seed(`${PREFIX}/Vault/.trash/Archive/old.md`, "old");
    await s3.seed(`${PREFIX}/Vault/Archive/`, "");
    await s3.seed(`${PREFIX}/Vault/Archive/a.md`, "from-archive");
    await s3.seed(`${PREFIX}/Vault/Archive 1/`, "");
    await s3.seed(`${PREFIX}/Vault/Archive 1/b.md`, "from-archive-1");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });

    // Plan trash for Archive -> claims `.trash/Archive 1/`.
    const planA1 = await send(
      request("DELETE", `/api/folders/${pathId("Vault/Archive")}`, { cookie }),
      {
        env: s3Env(),
        upstream: s3,
      },
    );
    expect(planA1.status).toBe(202);
    const cursorA1 = ((await planA1.json()) as { cursor: string }).cursor;

    // Replay plan for Archive -> resumes the exact same `.trash/Archive 1/` (no second folder).
    const planA2 = await send(
      request("DELETE", `/api/folders/${pathId("Vault/Archive")}`, { cookie }),
      {
        env: s3Env(),
        upstream: s3,
      },
    );
    expect(planA2.status).toBe(202);
    expect(((await planA2.json()) as { cursor: string }).cursor).toBe(cursorA1);

    // Interleaved: plan trash for `Archive 1` -> cannot take `.trash/Archive 1/`, gets distinct slot.
    const planB = await send(
      request("DELETE", `/api/folders/${pathId("Vault/Archive 1")}`, { cookie }),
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
        { cookie },
      ),
      { env: s3Env(), upstream: s3 },
    );
    expect(doneA.status).toBe(204);

    const doneB = await send(
      request(
        "DELETE",
        `/api/folders/${pathId("Vault/Archive 1")}?cursor=${encodeURIComponent(cursorB)}`,
        { cookie },
      ),
      { env: s3Env(), upstream: s3 },
    );
    expect(doneB.status).toBe(204);

    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/Archive/old.md`)!.bytes),
    ).toBe("old");
    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/Archive 1/a.md`)!.bytes),
    ).toBe("from-archive");
    expect(s3.objects.has(`${PREFIX}/Vault/.trash/Archive 1/b.md`)).toBe(false);
    expect(
      new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/.trash/Archive 1 1/b.md`)!.bytes),
    ).toBe("from-archive-1");
  });
});
