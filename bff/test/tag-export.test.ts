// Drive attachment tag export (`POST /api/attachments/export-tags?folder=`): exports Drive
// `appProperties` tags and `createdTime` into `.markyard-attachments.json` using the shared
// sidecar codec so `rclone copy` carries them to an S3 vault, without modifying `appProperties`.

import { describe, expect, it } from "vite-plus/test";

import { ATTACHMENT_SIDECAR_NAME, decodeAttachmentSidecar } from "../src/domain/attachments.ts";
import { base64UrlNoPad, utf8 } from "../src/domain/encoding.ts";
import { FakeS3 } from "./support/fake-s3.ts";
import {
  EMAIL,
  FakeGoogle,
  NOW,
  droppedAfter,
  get,
  json,
  oidcCookieHeader,
  on,
  request,
  s3Env,
  send,
  signedInCookie,
  text,
  type Recorded,
  type Scripted,
} from "./support/harness.ts";

const FOLDER_MIME = "application/vnd.google-apps.folder";
const V2_INSERT = "https://fake.test/upload/drive/v2/files?uploadType=multipart";
const V2_MEDIA_UPLOAD = "https://fake.test/upload/drive/v2/files/";
const V2_REVISION = "https://fake.test/drive/v2/files/";
const FIND = "orderBy=createdTime";
const MULTIPART_PREFIX = "multipart/related; boundary=";
const PREFIX = `vaults/${EMAIL}`;
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

type R = readonly [method: string, fragment: string, answer: Scripted];

const fake = (routes: ReadonlyArray<R> = []): FakeGoogle =>
  new FakeGoogle(routes.map(([m, f, a]) => on(m, f, a, { contains: true })));

const pathId = (relPath: string): string => base64UrlNoPad(utf8(relPath));

const folder = (id: string, name: string, parents: ReadonlyArray<string>) => ({
  id,
  name,
  mimeType: FOLDER_MIME,
  modifiedTime: "2026-11-20T10:00:00.000Z",
  trashed: false,
  parents,
});

const ATT_FOLDER = folder("att-folder", "_attachments", ["root-id"]);

const findSubfolders = (parentId: string, files: ReadonlyArray<unknown>): R => [
  "GET",
  `%27${parentId}%27+in+parents+and+mimeType%3D%27application%2Fvnd.google-apps.folder%27+and+trashed%3Dfalse`,
  json(200, { files }),
];

const listAttachmentsIn = (folderId: string, files: ReadonlyArray<unknown>): R => [
  "GET",
  `q=%27${folderId}%27+in+parents+and+trashed%3Dfalse&pageSize=1000&fields=nextPageToken%2Cfiles%28id%2Cname%2CmimeType%2CmodifiedTime%2CcreatedTime%2Csize%2Ctrashed%2CappProperties%29`,
  json(200, { files }),
];

const listChildrenIn = (folderId: string, files: ReadonlyArray<unknown>): R => [
  "GET",
  `q=%27${folderId}%27+in+parents+and+trashed%3Dfalse&pageSize=1000&fields=nextPageToken%2Cfiles%28id%2Cname%2CmimeType%2CmodifiedTime%2CcreatedTime%29`,
  json(200, { files }),
];

/** Extracts the JSON metadata part and the file body bytes from a Drive v2 multipart insert call. */
const parseMultipartInsert = (
  call: Recorded,
): { readonly metadata: Record<string, unknown>; readonly content: Uint8Array } => {
  const ct = call.headers.get("content-type") ?? "";
  expect(ct.startsWith(MULTIPART_PREFIX)).toBe(true);
  const boundary = ct.slice(MULTIPART_PREFIX.length);
  const parts = call.text.split(`--${boundary}`);
  // parts[0] is empty before first boundary; parts[1] is JSON metadata; parts[2] is content; parts[3] is "--\r\n"
  const metaBody = parts[1]!.split("\r\n\r\n").slice(1).join("\r\n\r\n").replace(/\r\n$/, "");
  const fileBody = parts[2]!.split("\r\n\r\n").slice(1).join("\r\n\r\n").replace(/\r\n$/, "");
  return {
    metadata: JSON.parse(metaBody) as Record<string, unknown>,
    content: utf8(fileBody),
  };
};

describe("POST /api/attachments/export-tags (#119)", () => {
  it("exports_tags_and_createdTime_to_sidecar_readable_by_s3_without_modifying_appProperties", async () => {
    const google = fake([
      findSubfolders("root-id", [ATT_FOLDER]),
      listAttachmentsIn("att-folder", [
        {
          id: "img-b",
          name: "beta.png",
          mimeType: "image/png",
          size: "12",
          modifiedTime: "2026-11-21T12:00:00.000Z",
          createdTime: "2026-11-18T09:30:00.000Z",
          trashed: false,
          appProperties: {
            tag_travel: "Travel",
            tag_2026: "2026",
            unrelated: "keep-me",
          },
        },
        {
          id: "img-a",
          name: "alpha.jpg",
          mimeType: "image/jpeg",
          size: "12",
          modifiedTime: "2026-11-22T12:00:00.000Z",
          createdTime: "2026-11-15T08:00:00.000Z",
          trashed: false,
          appProperties: {
            tag_receipt: "receipt",
          },
        },
      ]),
      listChildrenIn("att-folder", [
        {
          id: "img-a",
          name: "alpha.jpg",
          mimeType: "image/jpeg",
          modifiedTime: "2026-11-22T12:00:00.000Z",
        },
        {
          id: "img-b",
          name: "beta.png",
          mimeType: "image/png",
          modifiedTime: "2026-11-21T12:00:00.000Z",
        },
      ]),
      [
        "POST",
        V2_INSERT,
        json(200, {
          id: "sidecar-id",
          title: ATTACHMENT_SIDECAR_NAME,
          mimeType: "text/markdown",
          modifiedDate: "2026-11-23T10:00:00.000Z",
          etag: '"sidecar-etag-1"',
        }),
      ],
    ]);

    const cookie = await signedInCookie();
    const res = await send(request("POST", "/api/attachments/export-tags", { cookie }), { google });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      folderId: "att-folder",
      exported: 2,
      changed: true,
    });
    expect(google.unexpected).toEqual([]);

    // B2: Drive appProperties are never modified.
    expect(google.calls.filter((c) => c.method === "PATCH")).toEqual([]);
    expect(google.calls.filter((c) => c.text.includes("appProperties"))).toEqual([]);

    // Captured multipart insert creates `.markyard-attachments.json` in `att-folder`.
    const insertCalls = google.callsTo("POST", V2_INSERT);
    expect(insertCalls).toHaveLength(1);
    const { metadata, content } = parseMultipartInsert(insertCalls[0]!);
    expect(metadata).toEqual({
      title: ATTACHMENT_SIDECAR_NAME,
      mimeType: "text/markdown",
      parents: [{ id: "att-folder" }],
    });

    // B4: Decodes with the shared sidecar codec to the expected entries in deterministic key order.
    const sidecarText = new TextDecoder().decode(content);
    const decoded = decodeAttachmentSidecar(sidecarText);
    expect(decoded).toBeDefined();
    expect(Object.keys(decoded!.raw)).toEqual(["alpha.jpg", "beta.png"]);
    expect(decoded!.entries).toEqual({
      "alpha.jpg": {
        tags: ["receipt"],
        createdTime: "2026-11-15T08:00:00.000Z",
      },
      "beta.png": {
        tags: ["2026", "Travel"],
        createdTime: "2026-11-18T09:30:00.000Z",
      },
    });

    // B1 end-to-end: seeding FakeS3 with the exported bytes makes S3 GET /api/attachments return
    // the exact same tags and createdTime.
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    await s3.seed(`${PREFIX}/Vault/_attachments/alpha.jpg`, PNG, {
      contentType: "image/jpeg",
      lastModified: "2026-11-25T00:00:00.000Z",
    });
    await s3.seed(`${PREFIX}/Vault/_attachments/beta.png`, PNG, {
      contentType: "image/png",
      lastModified: "2026-11-25T00:00:01.000Z",
    });
    await s3.seed(`${PREFIX}/Vault/_attachments/${ATTACHMENT_SIDECAR_NAME}`, content, {
      contentType: "application/json; charset=utf-8",
    });

    const s3Cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });
    const s3Res = await send(get("/api/attachments", { cookie: s3Cookie }), {
      env: s3Env(),
      upstream: s3,
    });
    expect(s3Res.status).toBe(200);
    const s3Body = (await s3Res.json()) as {
      attachments: Array<{ name: string; tags?: string[]; createdTime?: string }>;
    };
    const byName = Object.fromEntries(
      s3Body.attachments.map((a) => [a.name, { tags: a.tags, createdTime: a.createdTime }]),
    );
    expect(byName).toEqual({
      "alpha.jpg": {
        tags: ["receipt"],
        createdTime: "2026-11-15T08:00:00.000Z",
      },
      "beta.png": {
        tags: ["2026", "Travel"],
        createdTime: "2026-11-18T09:30:00.000Z",
      },
    });

    // B3: running a second time with the captured bytes already present makes zero write calls.
    const secondGoogle = fake([
      findSubfolders("root-id", [ATT_FOLDER]),
      listAttachmentsIn("att-folder", [
        {
          id: "img-b",
          name: "beta.png",
          mimeType: "image/png",
          size: "12",
          modifiedTime: "2026-11-21T12:00:00.000Z",
          createdTime: "2026-11-18T09:30:00.000Z",
          trashed: false,
          appProperties: { tag_travel: "Travel", tag_2026: "2026" },
        },
        {
          id: "img-a",
          name: "alpha.jpg",
          mimeType: "image/jpeg",
          size: "12",
          modifiedTime: "2026-11-22T12:00:00.000Z",
          createdTime: "2026-11-15T08:00:00.000Z",
          trashed: false,
          appProperties: { tag_receipt: "receipt" },
        },
      ]),
      listChildrenIn("att-folder", [
        {
          id: "sidecar-id",
          name: ATTACHMENT_SIDECAR_NAME,
          mimeType: "text/markdown",
          modifiedTime: "2026-11-23T10:00:00.000Z",
        },
      ]),
      [
        "GET",
        `${V2_REVISION}sidecar-id`,
        json(200, {
          etag: '"sidecar-etag-1"',
          fileSize: String(content.byteLength),
          mimeType: "text/markdown",
          labels: { trashed: false },
        }),
      ],
      ["GET", "https://fake.test/drive/v3/files/sidecar-id?alt=media", text(200, sidecarText)],
    ]);

    const secondRes = await send(request("POST", "/api/attachments/export-tags", { cookie }), {
      google: secondGoogle,
    });
    expect(secondRes.status).toBe(200);
    expect(await secondRes.json()).toEqual({
      folderId: "att-folder",
      exported: 2,
      changed: false,
    });
    expect(secondGoogle.calls.filter((c) => c.method === "POST" || c.method === "PUT")).toEqual([]);
    expect(secondGoogle.calls.filter((c) => c.method === "PATCH")).toEqual([]);
    expect(secondGoogle.unexpected).toEqual([]);
  });

  it("merges_into_an_existing_sidecar_preserving_other_entries_unknown_keys_and_existing_createdTime", async () => {
    const existingSidecar = JSON.stringify(
      {
        _meta: { generator: "other-tool" },
        "orphan.png": { tags: ["archived"], createdTime: "2026-01-01T00:00:00.000Z" },
        "keep-date.png": {
          tags: ["old"],
          createdTime: "2026-05-05T05:05:05.000Z",
          customField: 42,
        },
      },
      null,
      2,
    );

    const google = fake([
      findSubfolders("root-id", [ATT_FOLDER]),
      listAttachmentsIn("att-folder", [
        {
          id: "img-keep",
          name: "keep-date.png",
          mimeType: "image/png",
          size: "10",
          modifiedTime: "2026-11-21T12:00:00.000Z",
          // No createdTime from Drive: existing createdTime must be preserved.
          trashed: false,
          appProperties: { tag_fresh: "fresh" },
        },
        {
          id: "img-new",
          name: "new.webp",
          mimeType: "image/webp",
          size: "10",
          modifiedTime: "2026-11-22T12:00:00.000Z",
          createdTime: "2026-11-22T12:00:00.000Z",
          trashed: false,
        },
      ]),
      listChildrenIn("att-folder", [
        {
          id: "sidecar-id",
          name: ATTACHMENT_SIDECAR_NAME,
          mimeType: "application/json",
          modifiedTime: "2026-11-20T10:00:00.000Z",
        },
      ]),
      [
        "GET",
        `${V2_REVISION}sidecar-id`,
        json(200, {
          etag: '"etag-existing"',
          fileSize: String(utf8(existingSidecar).byteLength),
          mimeType: "application/json",
          labels: { trashed: false },
        }),
      ],
      ["GET", "https://fake.test/drive/v3/files/sidecar-id?alt=media", text(200, existingSidecar)],
      [
        "PUT",
        `${V2_MEDIA_UPLOAD}sidecar-id?uploadType=media&fields=etag`,
        json(200, { etag: '"etag-updated"' }),
      ],
    ]);

    const res = await send(
      request("POST", "/api/attachments/export-tags", { cookie: await signedInCookie() }),
      { google },
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      folderId: "att-folder",
      exported: 2,
      changed: true,
    });
    expect(google.unexpected).toEqual([]);

    const uploads = google.callsTo("PUT", `${V2_MEDIA_UPLOAD}sidecar-id`);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.headers.get("if-match")).toBe('"etag-existing"');

    const written = JSON.parse(uploads[0]!.text) as Record<string, unknown>;
    expect(written).toEqual({
      _meta: { generator: "other-tool" },
      "orphan.png": { tags: ["archived"], createdTime: "2026-01-01T00:00:00.000Z" },
      "keep-date.png": {
        tags: ["fresh"],
        createdTime: "2026-05-05T05:05:05.000Z",
        customField: 42,
      },
      "new.webp": {
        tags: [],
        createdTime: "2026-11-22T12:00:00.000Z",
      },
    });
  });

  it("refuses_to_overwrite_a_malformed_existing_sidecar_and_answers_400", async () => {
    for (const badBody of ["{not-json", '["array-not-object"]']) {
      const google = fake([
        findSubfolders("root-id", [ATT_FOLDER]),
        listAttachmentsIn("att-folder", [
          {
            id: "img-a",
            name: "alpha.png",
            mimeType: "image/png",
            size: "10",
            modifiedTime: "2026-11-22T12:00:00.000Z",
            createdTime: "2026-11-22T12:00:00.000Z",
            trashed: false,
            appProperties: { tag_x: "x" },
          },
        ]),
        listChildrenIn("att-folder", [
          {
            id: "sidecar-id",
            name: ATTACHMENT_SIDECAR_NAME,
            mimeType: "application/json",
            modifiedTime: "2026-11-20T10:00:00.000Z",
          },
        ]),
        [
          "GET",
          `${V2_REVISION}sidecar-id`,
          json(200, {
            etag: '"etag-bad"',
            fileSize: String(badBody.length),
            mimeType: "application/json",
            labels: { trashed: false },
          }),
        ],
        ["GET", "https://fake.test/drive/v3/files/sidecar-id?alt=media", text(200, badBody)],
      ]);

      const res = await send(
        request("POST", "/api/attachments/export-tags", { cookie: await signedInCookie() }),
        { google },
      );

      expect(res.status).toBe(400);
      const body = (await res.json()) as { code: string; message: string };
      expect(body.code).toBe("invalid_request");
      expect(body.message).toContain(ATTACHMENT_SIDECAR_NAME);
      expect(google.calls.filter((c) => c.method === "POST" || c.method === "PUT")).toEqual([]);
      expect(google.unexpected).toEqual([]);
    }
  });

  it("resolves_duplicate_attachment_names_deterministically_to_oldest_createdTime", async () => {
    const google = fake([
      findSubfolders("root-id", [ATT_FOLDER]),
      listAttachmentsIn("att-folder", [
        {
          id: "img-newer",
          name: "dup.png",
          mimeType: "image/png",
          size: "10",
          modifiedTime: "2026-11-22T12:00:00.000Z",
          createdTime: "2026-11-20T10:00:00.000Z",
          trashed: false,
          appProperties: { tag_newer: "newer" },
        },
        {
          id: "img-older",
          name: "dup.png",
          mimeType: "image/png",
          size: "10",
          modifiedTime: "2026-11-21T12:00:00.000Z",
          createdTime: "2026-11-10T10:00:00.000Z",
          trashed: false,
          appProperties: { tag_older: "older" },
        },
      ]),
      listChildrenIn("att-folder", []),
      [
        "POST",
        V2_INSERT,
        json(200, {
          id: "sidecar-id",
          title: ATTACHMENT_SIDECAR_NAME,
          mimeType: "text/markdown",
          modifiedDate: "2026-11-23T10:00:00.000Z",
          etag: '"sidecar-etag-1"',
        }),
      ],
    ]);

    const res = await send(
      request("POST", "/api/attachments/export-tags", { cookie: await signedInCookie() }),
      { google },
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      folderId: "att-folder",
      exported: 1,
      changed: true,
    });
    const { content } = parseMultipartInsert(google.callsTo("POST", V2_INSERT)[0]!);
    const decoded = decodeAttachmentSidecar(new TextDecoder().decode(content));
    expect(decoded?.entries).toEqual({
      "dup.png": {
        tags: ["older"],
        createdTime: "2026-11-10T10:00:00.000Z",
      },
    });
  });

  it("answers_null_folder_without_writing_when_the_attachments_folder_is_missing", async () => {
    const google = fake([["GET", FIND, json(200, { files: [] })]]);

    const res = await send(
      request("POST", "/api/attachments/export-tags", { cookie: await signedInCookie() }),
      { google },
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      folderId: null,
      exported: 0,
      changed: false,
    });
    expect(google.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("exports_a_custom_nested_folder_path_given_via_query", async () => {
    const assetsFolder = folder("assets-id", "Assets", ["root-id"]);
    const imagesFolder = folder("images-id", "Images", ["assets-id"]);
    const google = fake([
      findSubfolders("root-id", [assetsFolder]),
      findSubfolders("assets-id", [imagesFolder]),
      listAttachmentsIn("images-id", [
        {
          id: "img-1",
          name: "hero.png",
          mimeType: "image/png",
          size: "10",
          modifiedTime: "2026-11-22T12:00:00.000Z",
          createdTime: "2026-11-12T10:00:00.000Z",
          trashed: false,
          appProperties: { tag_cover: "cover" },
        },
      ]),
      listChildrenIn("images-id", []),
      [
        "POST",
        V2_INSERT,
        json(200, {
          id: "sidecar-id",
          title: ATTACHMENT_SIDECAR_NAME,
          mimeType: "text/markdown",
          modifiedDate: "2026-11-23T10:00:00.000Z",
          etag: '"sidecar-etag-1"',
        }),
      ],
    ]);

    const res = await send(
      request("POST", "/api/attachments/export-tags?folder=Assets%2FImages", {
        cookie: await signedInCookie(),
      }),
      { google },
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      folderId: "images-id",
      exported: 1,
      changed: true,
    });
    const { metadata } = parseMultipartInsert(google.callsTo("POST", V2_INSERT)[0]!);
    expect(metadata["parents"]).toEqual([{ id: "images-id" }]);
  });

  it("maps_a_412_precondition_failure_on_sidecar_update_to_conflict", async () => {
    const google = fake([
      findSubfolders("root-id", [ATT_FOLDER]),
      listAttachmentsIn("att-folder", [
        {
          id: "img-1",
          name: "shot.png",
          mimeType: "image/png",
          size: "10",
          modifiedTime: "2026-11-22T12:00:00.000Z",
          createdTime: "2026-11-12T10:00:00.000Z",
          trashed: false,
          appProperties: { tag_new: "new" },
        },
      ]),
      listChildrenIn("att-folder", [
        {
          id: "sidecar-id",
          name: ATTACHMENT_SIDECAR_NAME,
          mimeType: "application/json",
          modifiedTime: "2026-11-20T10:00:00.000Z",
        },
      ]),
      [
        "GET",
        `${V2_REVISION}sidecar-id`,
        json(200, {
          etag: '"etag-stale"',
          fileSize: "2",
          mimeType: "application/json",
          labels: { trashed: false },
        }),
      ],
      ["GET", "https://fake.test/drive/v3/files/sidecar-id?alt=media", text(200, "{}")],
      ["PUT", `${V2_MEDIA_UPLOAD}sidecar-id?uploadType=media&fields=etag`, text(412, "")],
    ]);

    const res = await send(
      request("POST", "/api/attachments/export-tags", { cookie: await signedInCookie() }),
      { google },
    );

    expect(res.status).toBe(412);
    expect((await res.json()) as { code: string }).toMatchObject({ code: "conflict" });
  });

  it("answers_502_without_writing_when_the_existing_sidecar_read_is_cut_off", async () => {
    const google = fake([
      findSubfolders("root-id", [ATT_FOLDER]),
      listAttachmentsIn("att-folder", [
        {
          id: "img-1",
          name: "shot.png",
          mimeType: "image/png",
          size: "10",
          modifiedTime: "2026-11-22T12:00:00.000Z",
          createdTime: "2026-11-12T10:00:00.000Z",
          trashed: false,
          appProperties: { tag_new: "new" },
        },
      ]),
      listChildrenIn("att-folder", [
        {
          id: "sidecar-id",
          name: ATTACHMENT_SIDECAR_NAME,
          mimeType: "application/json",
          modifiedTime: "2026-11-20T10:00:00.000Z",
        },
      ]),
      [
        "GET",
        `${V2_REVISION}sidecar-id`,
        json(200, {
          etag: '"etag-stale"',
          fileSize: "2",
          mimeType: "application/json",
          labels: { trashed: false },
        }),
      ],
      [
        "GET",
        "https://fake.test/drive/v3/files/sidecar-id?alt=media",
        { status: 200, body: droppedAfter(utf8('{"old')) },
      ],
    ]);

    const res = await send(
      request("POST", "/api/attachments/export-tags", { cookie: await signedInCookie() }),
      { google },
    );

    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: "upstream_error" });
    expect(google.calls.filter((call) => call.method === "PUT")).toHaveLength(0);
  });

  it("answers_501_not_implemented_on_s3_without_calling_upstream", async () => {
    const s3 = new FakeS3();
    await s3.seed(`${PREFIX}/Vault/`, "");
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      rootFolderId: pathId("Vault"),
      iat: NOW,
      ep: 0,
    });

    const res = await send(request("POST", "/api/attachments/export-tags", { cookie }), {
      env: s3Env(),
      upstream: s3,
    });

    expect(res.status).toBe(501);
    expect((await res.json()) as { code: string }).toMatchObject({ code: "not_implemented" });
    expect(s3.calls).toHaveLength(0);
  });

  it("returns_zero_exported_without_writing_when_the_attachments_folder_has_no_images", async () => {
    const google = fake([
      findSubfolders("root-id", [ATT_FOLDER]),
      listAttachmentsIn("att-folder", []),
    ]);

    const res = await send(
      request("POST", "/api/attachments/export-tags", { cookie: await signedInCookie() }),
      { google },
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      folderId: "att-folder",
      exported: 0,
      changed: false,
    });
    expect(google.calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(google.unexpected).toEqual([]);
  });

  it("enforces_same_origin_authentication_and_folder_path_validation", async () => {
    const crossOrigin = await send(
      request("POST", "/api/attachments/export-tags", {
        cookie: await signedInCookie(),
        sameOrigin: false,
      }),
    );
    expect(crossOrigin.status).toBe(403);

    const unauth = await send(request("POST", "/api/attachments/export-tags"));
    expect(unauth.status).toBe(401);

    const badFolder = await send(
      request("POST", "/api/attachments/export-tags?folder=..%2Fescape", {
        cookie: await signedInCookie(),
      }),
    );
    expect(badFolder.status).toBe(400);
    expect((await badFolder.json()) as { code: string }).toMatchObject({
      code: "invalid_request",
    });
  });
});
