// S3 attachment route tests (#117): upload, collision suffix, Content-Length refusal,
// unbuffered streaming, blob serving and thumbnail fallback, sidecar tags, 412 conflict retry,
// date-range listing, rename/move upkeep, and vault-index visibility.

import { describe, expect, it } from "vite-plus/test";

import { MAX_ATTACHMENT_BYTES } from "../src/domain/attachments.ts";
import { base64UrlNoPad, utf8 } from "../src/domain/encoding.ts";
import { FakeS3 } from "./support/fake-s3.ts";
import {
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
