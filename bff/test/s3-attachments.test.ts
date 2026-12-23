// S3 attachment route tests (#117): upload, collision suffix, Content-Length refusal,
// unbuffered streaming, blob serving and thumbnail fallback, sidecar tags, 412 conflict retry,
// date-range listing, rename/move upkeep, and vault-index visibility.

import { describe, expect, it } from "vite-plus/test";

import { MAX_ATTACHMENT_BYTES } from "../src/domain/attachments.ts";
import { base64UrlNoPad, utf8 } from "../src/domain/encoding.ts";
import { FakeS3 } from "./support/fake-s3.ts";
import {
  droppedAfter,
  EMAIL,
  get,
  NOW,
  oidcCookieHeader,
  request,
  s3Env,
  send,
  type SendOptions,
} from "./support/harness.ts";

const PREFIX = `vaults/${EMAIL}`;
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

const pathId = (relPath: string): string => base64UrlNoPad(utf8(relPath));

const vaultCookie = (rootFolderId: string = pathId("Vault")): Promise<string> =>
  oidcCookieHeader({ email: EMAIL, rootFolderId, iat: NOW, ep: 0 });

const s3Opts = (
  upstream: { readonly fetch: (request: Request) => Promise<Response> },
  now = NOW,
): SendOptions => ({ env: s3Env(), upstream, now });

describe("S3 attachment upload and serving (#117)", () => {
  it("uploads_into_a_created_attachments_folder_and_answers_201", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    const cookie = await vaultCookie();

    const res = await send(
      request("POST", "/api/attachments", {
        cookie,
        headers: {
          "content-type": "image/png",
          "content-length": String(PNG.length),
          "x-filename": "shot.png",
        },
        body: PNG,
      }),
      s3Opts(s3),
    );

    const expectedId = pathId("Vault/_attachments/shot.png");
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      id: expectedId,
      name: "shot.png",
      mimeType: "image/png",
      size: PNG.length,
      url: `/api/files/${expectedId}/blob`,
    });
    expect(s3.objects.has(`${PREFIX}/Vault/_attachments/`)).toBe(true);
    const stored = s3.objects.get(`${PREFIX}/Vault/_attachments/shot.png`);
    expect(stored?.bytes).toEqual(PNG);
    expect(stored?.contentType).toBe("image/png");
  });

  it("refuses_svg_empty_and_oversized_uploads_like_drive", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    const cookie = await vaultCookie();

    const svg = await send(
      request("POST", "/api/attachments", {
        cookie,
        headers: { "content-type": "image/svg+xml", "content-length": "5" },
        body: "<svg>",
      }),
      s3Opts(s3),
    );
    expect(svg.status).toBe(400);
    expect((await svg.json()) as { code: string }).toMatchObject({ code: "invalid_request" });

    const empty = await send(
      request("POST", "/api/attachments", {
        cookie,
        headers: { "content-type": "image/png", "content-length": "0" },
        body: new Uint8Array(0),
      }),
      s3Opts(s3),
    );
    expect(empty.status).toBe(400);
    expect((await empty.json()) as { code: string }).toMatchObject({ code: "invalid_request" });

    let pulled = 0;
    const neverRead = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled++;
          controller.enqueue(new Uint8Array(1024));
        },
      },
      { highWaterMark: 0 },
    );
    const oversized = await send(
      request("POST", "/api/attachments", {
        cookie,
        headers: {
          "content-type": "image/png",
          "content-length": String(MAX_ATTACHMENT_BYTES + 1),
        },
        body: neverRead,
      }),
      s3Opts(s3),
    );
    expect(oversized.status).toBe(413);
    expect((await oversized.json()) as { code: string }).toMatchObject({ code: "too_large" });
    expect(pulled).toBe(0);
    expect(s3.calls).toHaveLength(0);
  });

  it("suffixes_a_taken_name_and_maps_a_lost_if_none_match_race_to_409", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/_attachments/`, "");
    await s3.seed(`${PREFIX}/Vault/_attachments/shot.png`, PNG, { contentType: "image/png" });
    const cookie = await vaultCookie();

    const suffixed = await send(
      request("POST", "/api/attachments", {
        cookie,
        headers: {
          "content-type": "image/png",
          "content-length": String(PNG.length),
          "x-filename": "shot.png",
        },
        body: PNG,
      }),
      s3Opts(s3),
    );
    const suffixedId = pathId("Vault/_attachments/shot 1.png");
    expect(suffixed.status).toBe(201);
    expect(await suffixed.json()).toEqual({
      id: suffixedId,
      name: "shot 1.png",
      mimeType: "image/png",
      size: PNG.length,
      url: `/api/files/${suffixedId}/blob`,
    });
    const putCall = s3.calls.find(
      (c) => c.method === "PUT" && c.key === `${PREFIX}/Vault/_attachments/shot 1.png`,
    );
    expect(putCall?.headers.get("if-none-match")).toBe("*");

    // Simulate a concurrent writer claiming `shot 2.png` between the listing and the PUT.
    const racedBytes = utf8("other-writer");
    const racingUpstream = {
      fetch: async (req: Request): Promise<Response> => {
        if (req.method === "PUT" && decodeURIComponent(req.url).endsWith("/shot 2.png")) {
          await s3.seed(`${PREFIX}/Vault/_attachments/shot 2.png`, racedBytes, {
            contentType: "image/png",
          });
        }
        return s3.fetch(req);
      },
    };
    const lost = await send(
      request("POST", "/api/attachments", {
        cookie,
        headers: {
          "content-type": "image/png",
          "content-length": String(PNG.length),
          "x-filename": "shot.png",
        },
        body: PNG,
      }),
      s3Opts(racingUpstream),
    );
    expect(lost.status).toBe(409);
    expect((await lost.json()) as { code: string }).toMatchObject({ code: "name_exists" });
    expect(s3.objects.get(`${PREFIX}/Vault/_attachments/shot 2.png`)?.bytes).toEqual(racedBytes);
  });

  it("refuses_an_upload_without_content_length_with_411_and_no_put", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    const cookie = await vaultCookie();

    let pulled = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled++;
          controller.enqueue(PNG);
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const res = await send(
      request("POST", "/api/attachments", {
        cookie,
        headers: { "content-type": "image/png", "x-filename": "chunked.png" },
        body,
      }),
      s3Opts(s3),
    );

    expect(res.status).toBe(411);
    expect((await res.json()) as { code: string }).toMatchObject({ code: "length_required" });
    expect(pulled).toBe(0);
    expect(s3.calls).toHaveLength(0);
  });

  it("streams_the_upload_without_reading_it_before_the_put", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/_attachments/`, "");
    const cookie = await vaultCookie();

    const payload = new Uint8Array(512 * 1024).map((_, i) => i % 251);
    const chunk = 4096;
    let pulled = 0;
    let offset = 0;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= payload.length) return controller.close();
        pulled++;
        controller.enqueue(payload.slice(offset, offset + chunk));
        offset += chunk;
      },
    });

    const snapshots: Array<{
      readonly method: string;
      readonly url: string;
      readonly pulled: number;
    }> = [];
    const spying = {
      fetch: (req: Request): Promise<Response> => {
        snapshots.push({ method: req.method, url: req.url, pulled });
        return s3.fetch(req);
      },
    };

    const res = await send(
      request("POST", "/api/attachments", {
        cookie,
        headers: {
          "content-type": "image/png",
          "content-length": String(payload.length),
          "x-filename": "big.png",
        },
        body: source,
      }),
      s3Opts(spying),
    );

    expect(res.status).toBe(201);
    const putIdx = snapshots.findIndex(
      (s) => s.method === "PUT" && decodeURIComponent(s.url).endsWith("/big.png"),
    );
    expect(putIdx).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < putIdx; i++) {
      expect(snapshots[i]!.pulled).toBeLessThanOrEqual(1);
    }
    expect(snapshots[putIdx]!.pulled).toBeLessThan(payload.length / chunk / 2);

    const putCall = s3.calls.find(
      (c) => c.method === "PUT" && c.key === `${PREFIX}/Vault/_attachments/big.png`,
    );
    expect(putCall?.headers.get("content-length")).toBe(String(payload.length));
    expect(putCall?.body).toEqual(payload);
  });

  it("serves_the_blob_unread_and_thumb_falls_back_to_it", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/_attachments/`, "");
    const payload = new Uint8Array(256 * 1024).map((_, i) => (i * 7) % 256);
    // Stored as application/octet-stream (e.g. copied by rclone): extension fallback serves image/jpeg.
    const seeded = await s3.seed(`${PREFIX}/Vault/_attachments/photo.jpg`, payload, {
      contentType: "application/octet-stream",
    });
    const cookie = await vaultCookie();
    const id = pathId("Vault/_attachments/photo.jpg");

    let pulled = 0;
    const streamingGet = {
      fetch: async (req: Request): Promise<Response> => {
        if (req.method === "GET" && decodeURIComponent(req.url).endsWith("/photo.jpg")) {
          let offset = 0;
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (offset >= payload.length) return controller.close();
              pulled++;
              controller.enqueue(payload.slice(offset, offset + 1024));
              offset += 1024;
            },
          });
          return new Response(body, {
            status: 200,
            headers: {
              etag: seeded.etag,
              "content-length": String(payload.length),
              "content-type": seeded.contentType,
              "last-modified": new Date(seeded.lastModified).toUTCString(),
            },
          });
        }
        return s3.fetch(req);
      },
    };

    const blobRes = await send(get(`/api/files/${id}/blob`, { cookie }), s3Opts(streamingGet));
    expect(blobRes.status).toBe(200);
    expect(blobRes.headers.get("content-type")).toBe("image/jpeg");
    expect(blobRes.headers.get("content-disposition")).toBe("inline");
    expect(blobRes.headers.get("cache-control")).toBe("private, max-age=3600, no-transform");
    expect(pulled).toBeLessThan(payload.length / 1024 / 2);
    expect(new Uint8Array(await blobRes.arrayBuffer())).toEqual(payload);

    const thumbRes = await send(get(`/api/files/${id}/thumb?size=200`, { cookie }), s3Opts(s3));
    expect(thumbRes.status).toBe(200);
    expect(thumbRes.headers.get("content-type")).toBe("image/jpeg");
    expect(thumbRes.headers.get("cache-control")).toBe("private, max-age=3600, no-transform");
    expect(thumbRes.headers.get("x-thumbnail-source")).toBe("original");
    expect(new Uint8Array(await thumbRes.arrayBuffer())).toEqual(payload);
  });

  it("is_404_outside_the_vault_root_and_400_for_a_non_image", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Other/secret.png`, PNG, { contentType: "image/png" });
    await s3.seed(`${PREFIX}/Vault/note.md`, "# note", { contentType: "text/markdown" });
    await s3.seed(`${PREFIX}/Vault/icon.svg`, "<svg/>", { contentType: "image/svg+xml" });
    const cookie = await vaultCookie();

    const outside = await send(
      get(`/api/files/${pathId("Other/secret.png")}/blob`, { cookie }),
      s3Opts(s3),
    );
    expect(outside.status).toBe(404);
    expect(
      s3.calls.filter((c) => c.method === "GET" && c.key === `${PREFIX}/Other/secret.png`),
    ).toHaveLength(0);

    const md = await send(
      get(`/api/files/${pathId("Vault/note.md")}/blob`, { cookie }),
      s3Opts(s3),
    );
    expect(md.status).toBe(400);
    expect((await md.json()) as { code: string }).toMatchObject({ code: "invalid_request" });

    const svg = await send(
      get(`/api/files/${pathId("Vault/icon.svg")}/blob`, { cookie }),
      s3Opts(s3),
    );
    expect(svg.status).toBe(400);
    expect((await svg.json()) as { code: string }).toMatchObject({ code: "invalid_request" });
  });

  it("lists_the_uploaded_image_in_the_vault_index_with_the_served_id", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    const cookie = await vaultCookie();

    const upRes = await send(
      request("POST", "/api/attachments", {
        cookie,
        headers: {
          "content-type": "image/png",
          "content-length": String(PNG.length),
          "x-filename": "shot.png",
        },
        body: PNG,
      }),
      s3Opts(s3),
    );
    expect(upRes.status).toBe(201);
    const uploaded = (await upRes.json()) as { id: string; url: string };

    const indexRes = await send(get("/api/vault/index", { cookie }), s3Opts(s3));
    expect(indexRes.status).toBe(200);
    const index = (await indexRes.json()) as {
      images: Array<{ id: string; name: string; parentId: string }>;
    };
    expect(index.images).toEqual([
      expect.objectContaining({
        id: uploaded.id,
        name: "shot.png",
        parentId: pathId("Vault/_attachments"),
      }),
    ]);

    const blobRes = await send(get(uploaded.url, { cookie }), s3Opts(s3));
    expect(blobRes.status).toBe(200);
    expect(new Uint8Array(await blobRes.arrayBuffer())).toEqual(PNG);
  });
});

describe("S3 attachment sidecar, tags, listing and rename/move (#117)", () => {
  const SIDECAR = ".markyard-attachments.json";
  const sidecarKey = (folderRel: string): string =>
    folderRel === "" ? `${PREFIX}/${SIDECAR}` : `${PREFIX}/${folderRel}/${SIDECAR}`;

  const readSidecarJson = (s3: FakeS3, folderRel: string): Record<string, unknown> => {
    const obj = s3.objects.get(sidecarKey(folderRel));
    if (obj === undefined) throw new Error(`missing sidecar for ${folderRel}`);
    return JSON.parse(new TextDecoder().decode(obj.bytes)) as Record<string, unknown>;
  };

  it("writes_tags_to_the_sidecar_with_if_none_match_then_if_match", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/_attachments/`, "");
    const shotObj = await s3.seed(`${PREFIX}/Vault/_attachments/shot.png`, PNG, {
      contentType: "image/png",
      lastModified: "2026-11-10T08:00:00.000Z",
    });
    await s3.seed(`${PREFIX}/Vault/_attachments/other.png`, PNG, {
      contentType: "image/png",
      lastModified: "2026-11-11T08:00:00.000Z",
    });
    const cookie = await vaultCookie();
    const shotId = pathId("Vault/_attachments/shot.png");

    // Sidecar does not exist yet: writes with If-None-Match: *.
    const firstRes = await send(
      request("PATCH", `/api/attachments/${shotId}/tags`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tags: ["Hero", "#ui"] }),
      }),
      s3Opts(s3),
    );
    expect(firstRes.status).toBe(200);
    expect(await firstRes.json()).toEqual({
      id: shotId,
      name: "shot.png",
      mimeType: "image/png",
      size: PNG.length,
      modifiedTime: shotObj.lastModified,
      createdTime: shotObj.lastModified,
      url: `/api/files/${shotId}/blob`,
      tags: ["Hero", "ui"],
    });

    const firstPut = s3.calls.find(
      (c) => c.method === "PUT" && c.key === sidecarKey("Vault/_attachments"),
    );
    expect(firstPut?.headers.get("if-none-match")).toBe("*");
    expect(firstPut?.headers.get("if-match")).toBeNull();
    expect(readSidecarJson(s3, "Vault/_attachments")).toEqual({
      "shot.png": { tags: ["Hero", "ui"], createdTime: shotObj.lastModified },
    });

    // Add another file's entry and unknown keys at both top level and entry level.
    const seededSidecar = await s3.seed(
      sidecarKey("Vault/_attachments"),
      JSON.stringify({
        _meta: "external-tool-v1",
        "other.png": { tags: ["keep"], createdTime: "2026-10-01T00:00:00.000Z" },
        "shot.png": {
          tags: ["Hero", "ui"],
          createdTime: shotObj.lastModified,
          caption: "preserve-me",
        },
      }),
      { contentType: "application/json" },
    );

    const beforeSecond = s3.calls.length;
    const secondRes = await send(
      request("PATCH", `/api/attachments/${shotId}/tags`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tags: ["updated"] }),
      }),
      s3Opts(s3),
    );
    expect(secondRes.status).toBe(200);
    expect(await secondRes.json()).toMatchObject({ id: shotId, tags: ["updated"] });

    const secondPut = s3.calls
      .slice(beforeSecond)
      .find((c) => c.method === "PUT" && c.key === sidecarKey("Vault/_attachments"));
    expect(secondPut?.headers.get("if-match")).toBe(seededSidecar.etag);
    expect(secondPut?.headers.get("if-none-match")).toBeNull();
    expect(readSidecarJson(s3, "Vault/_attachments")).toEqual({
      _meta: "external-tool-v1",
      "other.png": { tags: ["keep"], createdTime: "2026-10-01T00:00:00.000Z" },
      "shot.png": {
        tags: ["updated"],
        createdTime: shotObj.lastModified,
        caption: "preserve-me",
      },
    });

    // GET /api/attachments/:id and GET /api/attachments both return the stored tags.
    const getOne = await send(get(`/api/attachments/${shotId}`, { cookie }), s3Opts(s3));
    expect(getOne.status).toBe(200);
    expect(await getOne.json()).toMatchObject({ id: shotId, tags: ["updated"] });

    const listRes = await send(get("/api/attachments", { cookie }), s3Opts(s3));
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      attachments: Array<{ name: string; tags?: Array<string> }>;
    };
    expect(listed.attachments.map((a) => [a.name, a.tags])).toEqual([
      ["other.png", ["keep"]],
      ["shot.png", ["updated"]],
    ]);

    // Malformed sidecar: reads treat it as empty, writes fail 502 without overwriting.
    await s3.seed(sidecarKey("Vault/_attachments"), "{not-valid-json", {
      contentType: "application/json",
    });
    const readMalformed = await send(get(`/api/attachments/${shotId}`, { cookie }), s3Opts(s3));
    expect(readMalformed.status).toBe(200);
    expect((await readMalformed.json()) as { tags?: unknown }).not.toHaveProperty("tags");

    const writeMalformed = await send(
      request("PATCH", `/api/attachments/${shotId}/tags`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tags: ["x"] }),
      }),
      s3Opts(s3),
    );
    expect(writeMalformed.status).toBe(502);
    expect(new TextDecoder().decode(s3.objects.get(sidecarKey("Vault/_attachments"))?.bytes)).toBe(
      "{not-valid-json",
    );
  });

  it("retries_a_412_sidecar_conflict_and_keeps_both_writers_entries", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/_attachments/`, "");
    await s3.seed(`${PREFIX}/Vault/_attachments/a.png`, PNG, {
      contentType: "image/png",
      lastModified: "2026-11-10T08:00:00.000Z",
    });
    await s3.seed(`${PREFIX}/Vault/_attachments/b.png`, PNG, {
      contentType: "image/png",
      lastModified: "2026-11-11T08:00:00.000Z",
    });
    await s3.seed(
      sidecarKey("Vault/_attachments"),
      JSON.stringify({
        "a.png": { tags: ["old"], createdTime: "2026-11-10T08:00:00.000Z" },
      }),
      { contentType: "application/json" },
    );
    const cookie = await vaultCookie();
    const aId = pathId("Vault/_attachments/a.png");

    // Inject a concurrent writer before the first sidecar PUT so it receives 412.
    let injected = false;
    const racingOnce = {
      fetch: async (req: Request): Promise<Response> => {
        if (!injected && req.method === "PUT" && decodeURIComponent(req.url).endsWith(SIDECAR)) {
          injected = true;
          await s3.seed(
            sidecarKey("Vault/_attachments"),
            JSON.stringify({
              "a.png": { tags: ["old"], createdTime: "2026-11-10T08:00:00.000Z" },
              "b.png": { tags: ["from-other-device"], createdTime: "2026-11-11T08:00:00.000Z" },
            }),
            { contentType: "application/json" },
          );
        }
        return s3.fetch(req);
      },
    };

    const res = await send(
      request("PATCH", `/api/attachments/${aId}/tags`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tags: ["mine"] }),
      }),
      s3Opts(racingOnce),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: aId, tags: ["mine"] });
    expect(
      s3.calls.filter((c) => c.method === "PUT" && c.key === sidecarKey("Vault/_attachments")),
    ).toHaveLength(2);
    expect(readSidecarJson(s3, "Vault/_attachments")).toEqual({
      "a.png": { tags: ["mine"], createdTime: "2026-11-10T08:00:00.000Z" },
      "b.png": { tags: ["from-other-device"], createdTime: "2026-11-11T08:00:00.000Z" },
    });

    // After 3 consecutive 412s, answer 502 and leave the sidecar intact.
    const beforeContended = s3.calls.length;
    let bump = 0;
    const alwaysContended = {
      fetch: async (req: Request): Promise<Response> => {
        if (req.method === "PUT" && decodeURIComponent(req.url).endsWith(SIDECAR)) {
          bump++;
          await s3.seed(
            sidecarKey("Vault/_attachments"),
            JSON.stringify({
              "a.png": { tags: ["mine"], createdTime: "2026-11-10T08:00:00.000Z" },
              "b.png": { tags: ["from-other-device"], createdTime: "2026-11-11T08:00:00.000Z" },
              _bump: bump,
            }),
            { contentType: "application/json" },
          );
        }
        return s3.fetch(req);
      },
    };

    const failed = await send(
      request("PATCH", `/api/attachments/${aId}/tags`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tags: ["never-lands"] }),
      }),
      s3Opts(alwaysContended),
    );
    expect(failed.status).toBe(502);
    expect((await failed.json()) as { code: string }).toMatchObject({ code: "upstream_error" });
    expect(
      s3.calls
        .slice(beforeContended)
        .filter((c) => c.method === "PUT" && c.key === sidecarKey("Vault/_attachments")),
    ).toHaveLength(3);
    expect(readSidecarJson(s3, "Vault/_attachments")["a.png"]).toEqual({
      tags: ["mine"],
      createdTime: "2026-11-10T08:00:00.000Z",
    });
  });

  it("lists_by_date_range_from_sidecar_created_time_or_last_modified", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/_attachments/`, "");
    await s3.seed(`${PREFIX}/Vault/_attachments/jan.png`, PNG, {
      contentType: "image/png",
      lastModified: "2026-11-20T10:00:00.000Z",
    });
    await s3.seed(`${PREFIX}/Vault/_attachments/jun.png`, PNG, {
      contentType: "image/png",
      lastModified: "2026-06-10T09:00:00.000Z",
    });
    await s3.seed(`${PREFIX}/Vault/_attachments/dec.png`, PNG, {
      contentType: "image/png",
      lastModified: "2026-12-05T18:00:00.000Z",
    });
    await s3.seed(`${PREFIX}/Vault/_attachments/notes.md`, "# ignore", {
      contentType: "text/markdown",
    });
    await s3.seed(`${PREFIX}/Vault/_attachments/icon.svg`, "<svg/>", {
      contentType: "image/svg+xml",
    });
    await s3.seed(
      sidecarKey("Vault/_attachments"),
      JSON.stringify({
        "jan.png": { tags: ["winter"], createdTime: "2026-01-15T12:00:00.000Z" },
        "orphan.png": { tags: ["ghost"], createdTime: "2026-06-15T00:00:00.000Z" },
      }),
      { contentType: "application/json" },
    );
    const cookie = await vaultCookie();

    const allRes = await send(get("/api/attachments", { cookie }), s3Opts(s3));
    expect(allRes.status).toBe(200);
    const all = (await allRes.json()) as {
      folderId: string;
      attachments: Array<{
        id: string;
        name: string;
        size?: number;
        createdTime?: string;
        tags?: Array<string>;
      }>;
    };
    expect(all.folderId).toBe(pathId("Vault/_attachments"));
    expect(all.attachments.map((a) => a.name)).toEqual(["dec.png", "jan.png", "jun.png"]);
    expect(all.attachments[0]).toMatchObject({
      name: "dec.png",
      size: PNG.length,
      createdTime: "2026-12-05T18:00:00.000Z",
    });
    expect(all.attachments[0]).not.toHaveProperty("tags");
    expect(all.attachments[1]).toMatchObject({
      name: "jan.png",
      createdTime: "2026-01-15T12:00:00.000Z",
      tags: ["winter"],
    });
    expect(all.attachments[2]).toMatchObject({
      name: "jun.png",
      createdTime: "2026-06-10T09:00:00.000Z",
    });
    expect(all.attachments[2]).not.toHaveProperty("tags");

    // Date range filters on sidecar createdTime (else LastModified) with half-open [from, before).
    const rangedRes = await send(
      get(
        "/api/attachments?uploadedFrom=2026-01-01T00:00:00.000Z&uploadedBefore=2026-07-01T00:00:00.000Z",
        { cookie },
      ),
      s3Opts(s3),
    );
    expect(rangedRes.status).toBe(200);
    const ranged = (await rangedRes.json()) as { attachments: Array<{ name: string }> };
    expect(ranged.attachments.map((a) => a.name)).toEqual(["jan.png", "jun.png"]);

    const exclusiveBeforeRes = await send(
      get("/api/attachments?uploadedBefore=2026-06-10T09:00:00.000Z", { cookie }),
      s3Opts(s3),
    );
    expect(exclusiveBeforeRes.status).toBe(200);
    const exclusiveBefore = (await exclusiveBeforeRes.json()) as {
      attachments: Array<{ name: string }>;
    };
    expect(exclusiveBefore.attachments.map((a) => a.name)).toEqual(["jan.png"]);

    // Sidecar is absent from vault index files and images.
    const idxRes = await send(get("/api/vault/index", { cookie }), s3Opts(s3));
    expect(idxRes.status).toBe(200);
    const idx = (await idxRes.json()) as {
      files: Array<{ name: string }>;
      images: Array<{ name: string }>;
    };
    expect(idx.files.map((f) => f.name)).not.toContain(SIDECAR);
    expect(idx.images.map((i) => i.name)).not.toContain(SIDECAR);

    // Upload records a sidecar entry with createdTime = now.
    const upRes = await send(
      request("POST", "/api/attachments", {
        cookie,
        headers: {
          "content-type": "image/png",
          "content-length": String(PNG.length),
          "x-filename": "fresh.png",
        },
        body: PNG,
      }),
      s3Opts(s3),
    );
    expect(upRes.status).toBe(201);
    expect(readSidecarJson(s3, "Vault/_attachments")["fresh.png"]).toEqual({
      tags: [],
      createdTime: new Date(NOW * 1000).toISOString(),
    });
  });

  it("answers_502_when_a_listing_is_cut_off_but_uploads_and_moves_when_only_the_sidecar_read_is", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/_attachments/`, "");
    await s3.seed(sidecarKey("Vault/_attachments"), "{}", { contentType: "application/json" });
    const cookie = await vaultCookie();
    /** The bucket, with the body of the answers `isCut` picks dropped after a few bytes. */
    const cutting = (isCut: (url: URL) => boolean) => ({
      fetch: async (req: Request): Promise<Response> => {
        const answer = await s3.fetch(req);
        return req.method === "GET" && isCut(new URL(req.url))
          ? new Response(droppedAfter(utf8("<List")), answer)
          : answer;
      },
    });

    const listing = await send(
      get(`/api/folders/${pathId("Vault")}/children`, { cookie }),
      s3Opts(cutting((url) => url.searchParams.has("list-type"))),
    );
    expect(listing.status).toBe(502);
    expect(await listing.json()).toMatchObject({ code: "upstream_error" });

    const upload = await send(
      request("POST", "/api/attachments", {
        cookie,
        headers: {
          "content-type": "image/png",
          "content-length": String(PNG.length),
          "x-filename": "shot.png",
        },
        body: PNG,
      }),
      s3Opts(cutting((url) => url.pathname.endsWith(".json"))),
    );
    expect(upload.status).toBe(201);
    expect(s3.objects.has(`${PREFIX}/Vault/_attachments/shot.png`)).toBe(true);

    // The image is already moved when the sidecars are updated, so it is not reported as failed.
    await s3.seed(`${PREFIX}/Vault/Archive/`, "");
    const move = await send(
      request("PATCH", `/api/files/${pathId("Vault/_attachments/shot.png")}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parentId: pathId("Vault/Archive") }),
      }),
      s3Opts(cutting((url) => url.pathname.endsWith(".json"))),
    );
    expect(move.status).toBe(200);
    expect(s3.objects.has(`${PREFIX}/Vault/Archive/shot.png`)).toBe(true);
  });

  it("moves_sidecar_entries_on_rename_and_cross_folder_move", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/_attachments/`, "");
    await s3.seed(`${PREFIX}/Vault/Archive/`, "");
    await s3.seed(`${PREFIX}/Vault/_attachments/old.png`, PNG, {
      contentType: "image/png",
      lastModified: "2026-11-10T08:00:00.000Z",
    });
    const untrackedCreated = "2026-03-04T05:06:07.000Z";
    await s3.seed(`${PREFIX}/Vault/_attachments/untracked.png`, PNG, {
      contentType: "image/png",
      lastModified: untrackedCreated,
    });
    await s3.seed(
      sidecarKey("Vault/_attachments"),
      JSON.stringify({
        "old.png": { tags: ["kept"], createdTime: "2026-02-01T00:00:00.000Z", note: "meta" },
      }),
      { contentType: "application/json" },
    );
    const cookie = await vaultCookie();

    // 1. Rename via PATCH /api/attachments/:id -> new ID returned, old ID 404, sidecar updated.
    const oldId = pathId("Vault/_attachments/old.png");
    const renamedId = pathId("Vault/_attachments/renamed.png");
    const renameRes = await send(
      request("PATCH", `/api/attachments/${oldId}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "renamed.png" }),
      }),
      s3Opts(s3),
    );
    expect(renameRes.status).toBe(200);
    expect(await renameRes.json()).toMatchObject({
      id: renamedId,
      name: "renamed.png",
      url: `/api/files/${renamedId}/blob`,
      createdTime: "2026-02-01T00:00:00.000Z",
      tags: ["kept"],
    });

    const newBlob = await send(get(`/api/files/${renamedId}/blob`, { cookie }), s3Opts(s3));
    expect(newBlob.status).toBe(200);
    expect(new Uint8Array(await newBlob.arrayBuffer())).toEqual(PNG);
    const oldBlob = await send(get(`/api/files/${oldId}/blob`, { cookie }), s3Opts(s3));
    expect(oldBlob.status).toBe(404);

    const afterRename = readSidecarJson(s3, "Vault/_attachments");
    expect(afterRename).not.toHaveProperty("old.png");
    expect(afterRename["renamed.png"]).toEqual({
      tags: ["kept"],
      createdTime: "2026-02-01T00:00:00.000Z",
      note: "meta",
    });

    // 2. Cross-folder move via PATCH /api/files/:id removes from old sidecar and adds to new.
    const archiveId = pathId("Vault/Archive");
    const movedId = pathId("Vault/Archive/renamed.png");
    const moveRes = await send(
      request("PATCH", `/api/files/${renamedId}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parentId: archiveId }),
      }),
      s3Opts(s3),
    );
    expect(moveRes.status).toBe(200);
    expect(await moveRes.json()).toMatchObject({ id: movedId, name: "renamed.png" });
    expect(readSidecarJson(s3, "Vault/_attachments")).not.toHaveProperty("renamed.png");
    expect(readSidecarJson(s3, "Vault/Archive")["renamed.png"]).toEqual({
      tags: ["kept"],
      createdTime: "2026-02-01T00:00:00.000Z",
      note: "meta",
    });

    // 3. Moving an image with no sidecar entry records source LastModified so it survives CopyObject.
    const untrackedId = pathId("Vault/_attachments/untracked.png");
    const movedUntrackedId = pathId("Vault/Archive/untracked.png");
    const moveUntracked = await send(
      request("PATCH", `/api/files/${untrackedId}`, {
        cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parentId: archiveId }),
      }),
      s3Opts(s3),
    );
    expect(moveUntracked.status).toBe(200);
    expect(readSidecarJson(s3, "Vault/Archive")["untracked.png"]).toEqual({
      tags: [],
      createdTime: untrackedCreated,
    });
    const getMovedUntracked = await send(
      get(`/api/attachments/${movedUntrackedId}`, { cookie }),
      s3Opts(s3),
    );
    expect(getMovedUntracked.status).toBe(200);
    expect(await getMovedUntracked.json()).toMatchObject({
      id: movedUntrackedId,
      createdTime: untrackedCreated,
    });
  });
});
