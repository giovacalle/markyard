// S3-compatible VaultStore tests: session capabilities (AC8), SigV4 AWS test vectors (AC9),
// account prefix isolation (AC3), conditional-write self-test (AC2), streaming (AC5), and
// error/501 mapping.

import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vite-plus/test";

import { Entropy } from "../src/application/ports.ts";
import { base64UrlNoPad, utf8 } from "../src/domain/encoding.ts";
import { signS3Request } from "../src/infrastructure/s3-client.ts";
import { FakeS3 } from "./support/fake-s3.ts";
import {
  EMAIL,
  get,
  NOW,
  oidcCookieHeader,
  request,
  S3_SESSION_FIELDS,
  s3Env,
  send,
  setCookies,
  streamOf,
} from "./support/harness.ts";

const pathId = (relPath: string): string => base64UrlNoPad(utf8(relPath));

describe("S3 session and capabilities (AC8)", () => {
  it("reports_s3_backend_and_snapshot_capabilities_for_oidc_session", async () => {
    const s3 = new FakeS3();
    const cookie = await oidcCookieHeader({
      email: EMAIL,
      name: "Owner",
      rootFolderId: "root",
      iat: NOW,
      ep: 0,
    });
    const res = await send(get("/api/session", { cookie }), {
      env: s3Env(),
      upstream: s3,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      email: EMAIL,
      name: "Owner",
      ...S3_SESSION_FIELDS,
    });
    expect(s3.calls).toEqual([]);
  });
});

describe("SigV4 signing (AC9)", () => {
  const awsConfig = {
    endpoint: "https://s3.amazonaws.com",
    region: "us-east-1",
    bucket: "examplebucket",
    prefix: "",
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    forcePathStyle: false,
  };
  const emptySha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  const vectorTime = Date.UTC(2013, 4, 24, 0, 0, 0) / 1000; // 20130524T000000Z

  it("reproduces_aws_sigv4_get_bucket_list_objects_vector", async () => {
    const signed = await Effect.runPromise(
      signS3Request(awsConfig, {
        method: "GET",
        key: "",
        query: [
          ["prefix", "J"],
          ["max-keys", "2"],
        ],
        payloadHash: emptySha256,
      }).pipe(
        Effect.provideService(Entropy, {
          nowSeconds: Effect.succeed(vectorTime),
          random64: Effect.succeed(new Uint8Array(64)),
        }),
      ),
    );
    expect(signed.url).toBe("https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J");
    expect(signed.headers["x-amz-date"]).toBe("20130524T000000Z");
    expect(signed.headers["x-amz-content-sha256"]).toBe(emptySha256);
    expect(signed.headers["authorization"]).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7",
    );
  });

  it("reproduces_aws_sigv4_get_bucket_lifecycle_vector", async () => {
    const signed = await Effect.runPromise(
      signS3Request(awsConfig, {
        method: "GET",
        key: "",
        query: [["lifecycle", ""]],
        payloadHash: emptySha256,
      }).pipe(
        Effect.provideService(Entropy, {
          nowSeconds: Effect.succeed(vectorTime),
          random64: Effect.succeed(new Uint8Array(64)),
        }),
      ),
    );
    expect(signed.url).toBe("https://examplebucket.s3.amazonaws.com/?lifecycle=");
    expect(signed.headers["authorization"]).toContain(
      "Signature=fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543",
    );
  });

  it("derives_a_new_signing_key_when_the_utc_day_or_the_config_changes", async () => {
    const config = { ...awsConfig };
    const importKey = vi.spyOn(crypto.subtle, "importKey");
    const authorization = async (c: typeof awsConfig, nowSeconds: number) => {
      const signed = await Effect.runPromise(
        signS3Request(c, { method: "GET", key: "note.md" }).pipe(
          Effect.provideService(Entropy, {
            nowSeconds: Effect.succeed(nowSeconds),
            random64: Effect.succeed(new Uint8Array(64)),
          }),
        ),
      );
      return signed.headers["authorization"];
    };
    try {
      const nextDay = vectorTime + 86_400;
      const today = await authorization(config, vectorTime);
      const derivation = importKey.mock.calls.length;
      expect(await authorization(config, vectorTime)).toBe(today);
      expect(importKey.mock.calls.length).toBe(derivation);

      // Each signature equals the one a config that never signed before gives.
      const tomorrow = await authorization(config, nextDay);
      expect(tomorrow).toBe(await authorization({ ...awsConfig }, nextDay));
      expect(await authorization(config, vectorTime)).toBe(today);
      const otherSecret = { ...awsConfig, secretAccessKey: "another-secret" };
      expect(await authorization(otherSecret, vectorTime)).not.toBe(today);
    } finally {
      importKey.mockRestore();
    }
  });

  it("signs_runtime_requests_with_unsigned_payload", async () => {
    const s3 = new FakeS3();
    await s3.seed(`vaults/${EMAIL}/note.md`, "# hi");
    const cookie = await oidcCookieHeader({ email: EMAIL, rootFolderId: "root", iat: NOW, ep: 0 });

    const res = await send(get(`/api/files/${pathId("note.md")}/content`, { cookie }), {
      env: s3Env(),
      upstream: s3,
    });
    expect(res.status).toBe(200);
    expect(s3.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of s3.calls) {
      expect(call.headers.get("x-amz-content-sha256")).toBe("UNSIGNED-PAYLOAD");
      expect(call.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 /);
    }
  });

  it("answers_304_without_getting_the_object_when_the_caller_holds_the_current_etag", async () => {
    const s3 = new FakeS3();
    await s3.seed(`vaults/${EMAIL}/note.md`, "# hi");
    const cookie = await oidcCookieHeader({ email: EMAIL, rootFolderId: "root", iat: NOW, ep: 0 });
    const read = (headers: Record<string, string>) =>
      send(get(`/api/files/${pathId("note.md")}/content`, { cookie, headers }), {
        env: s3Env(),
        upstream: s3,
      });
    const etag = (await read({})).headers.get("etag")!;

    s3.calls.length = 0;
    const same = await read({ "if-none-match": etag });
    expect(same.status).toBe(304);
    expect(same.headers.get("etag")).toBe(etag);
    expect(s3.calls.map((call) => call.method)).toEqual(["HEAD"]);

    const stale = await read({ "if-none-match": '"older"' });
    expect(stale.status).toBe(200);
    expect(await stale.text()).toBe("# hi");
  });

  it("includes_user_metadata_and_conditional_headers_in_sigv4_signed_headers", async () => {
    const signed = await Effect.runPromise(
      signS3Request(awsConfig, {
        method: "PUT",
        key: "Vault/Dest/",
        headers: {
          "content-type": "application/octet-stream",
          "if-none-match": "*",
          "x-amz-meta-markyard-claim": "VmF1bHQvQQ",
        },
        payloadHash: emptySha256,
      }).pipe(
        Effect.provideService(Entropy, {
          nowSeconds: Effect.succeed(vectorTime),
          random64: Effect.succeed(new Uint8Array(64)),
        }),
      ),
    );
    expect(signed.headers["x-amz-meta-markyard-claim"]).toBe("VmF1bHQvQQ");
    expect(signed.headers["if-none-match"]).toBe("*");
    expect(signed.headers["authorization"]).toContain(
      "SignedHeaders=host;if-none-match;x-amz-content-sha256;x-amz-date;x-amz-meta-markyard-claim,",
    );
    // Changing metadata value must change the SigV4 signature.
    const signedOther = await Effect.runPromise(
      signS3Request(awsConfig, {
        method: "PUT",
        key: "Vault/Dest/",
        headers: {
          "content-type": "application/octet-stream",
          "if-none-match": "*",
          "x-amz-meta-markyard-claim": "VmF1bHQvQg",
        },
        payloadHash: emptySha256,
      }).pipe(
        Effect.provideService(Entropy, {
          nowSeconds: Effect.succeed(vectorTime),
          random64: Effect.succeed(new Uint8Array(64)),
        }),
      ),
    );
    expect(signedOther.headers["authorization"]).not.toBe(signed.headers["authorization"]);
  });
});

describe("S3 account prefix isolation (AC3)", () => {
  it("rejects_traversal_and_malformed_ids_with_404_and_zero_upstream_calls", async () => {
    const s3 = new FakeS3();
    const cookie = await oidcCookieHeader({ email: EMAIL, rootFolderId: "root", iat: NOW, ep: 0 });
    const badIds = [
      pathId("../other@example.com/secret.md"),
      pathId("/leading.md"),
      pathId("a//b.md"),
      pathId("./note.md"),
      pathId("a/./b.md"),
      pathId("bad\u0000name.md"),
      pathId(".markyard/conditional-write-probe"),
    ];

    for (const badId of badIds) {
      const res = await send(get(`/api/files/${badId}/content`, { cookie }), {
        env: s3Env(),
        upstream: s3,
      });
      expect(res.status, badId).toBe(404);
    }
    expect(s3.calls).toEqual([]);
  });

  it("confines_each_account_to_its_own_lowercased_prefix", async () => {
    const s3 = new FakeS3();
    const env = s3Env({ ALLOWED_EMAILS: "alice@example.com,bob@example.com" });
    const aliceCookie = await oidcCookieHeader({
      email: "Alice@Example.COM",
      rootFolderId: "root",
      iat: NOW,
      ep: 0,
    });
    const bobCookie = await oidcCookieHeader({
      email: "bob@example.com",
      rootFolderId: "root",
      iat: NOW,
      ep: 0,
    });

    const created = await send(
      request("POST", "/api/folders/root/files", {
        cookie: aliceCookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "private.md", content: "alice secret" }),
      }),
      { env, upstream: s3 },
    );
    expect(created.status).toBe(201);
    const createdNode = (await created.json()) as { id: string };
    expect(s3.objects.has("vaults/alice@example.com/private.md")).toBe(true);

    // Every call issued by Alice stayed inside vaults/alice@example.com/.
    for (const call of s3.calls) {
      expect(call.bucket).toBe("notes-bucket");
      if (call.key !== "") {
        expect(call.key.startsWith("vaults/alice@example.com/")).toBe(true);
      } else {
        const prefixParam = new URL(call.url).searchParams.get("prefix") ?? "";
        expect(prefixParam.startsWith("vaults/alice@example.com/")).toBe(true);
      }
    }

    // Bob cannot read Alice's note ID or write to it.
    const bobRead = await send(get(`/api/files/${createdNode.id}/content`, { cookie: bobCookie }), {
      env,
      upstream: s3,
    });
    expect(bobRead.status).toBe(404);

    const bobList = await send(get("/api/folders/root/children", { cookie: bobCookie }), {
      env,
      upstream: s3,
    });
    expect(bobList.status).toBe(200);
    expect(await bobList.json()).toEqual({ nodes: [] });
  });

  it("rejects_cross_account_put_and_patch_inside_the_callers_prefix", async () => {
    const s3 = new FakeS3();
    const env = s3Env({ ALLOWED_EMAILS: "alice@example.com,bob@example.com" });
    const aliceCookie = await oidcCookieHeader({
      email: "Alice@Example.COM",
      rootFolderId: "root",
      iat: NOW,
      ep: 0,
    });
    const bobCookie = await oidcCookieHeader({
      email: "bob@example.com",
      rootFolderId: "root",
      iat: NOW,
      ep: 0,
    });

    const created = await send(
      request("POST", "/api/folders/root/files", {
        cookie: aliceCookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "private.md", content: "alice secret" }),
      }),
      { env, upstream: s3 },
    );
    expect(created.status).toBe(201);
    const createdNode = (await created.json()) as { id: string };
    const aliceBefore = s3.objects.get("vaults/alice@example.com/private.md");
    expect(aliceBefore).toBeDefined();
    const aliceBytesBefore = aliceBefore!.bytes.slice();
    const aliceEtagBefore = aliceBefore!.etag;

    const start = s3.calls.length;
    const bobPayload = utf8("bob overwrite");
    const bobPut = await send(
      request("PUT", `/api/files/${createdNode.id}/content`, {
        cookie: bobCookie,
        headers: {
          "if-match": aliceEtagBefore,
          "content-length": String(bobPayload.byteLength),
        },
        body: bobPayload,
      }),
      { env, upstream: s3 },
    );
    expect(bobPut.status).toBe(412);

    const bobPatch = await send(
      request("PATCH", `/api/files/${createdNode.id}`, {
        cookie: bobCookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "stolen.md" }),
      }),
      { env, upstream: s3 },
    );
    expect(bobPatch.status).toBe(404);

    const bobCalls = s3.calls.slice(start);
    expect(bobCalls.length).toBeGreaterThan(0);
    for (const call of bobCalls) {
      expect(call.bucket).toBe("notes-bucket");
      if (call.key !== "") {
        expect(call.key.startsWith("vaults/bob@example.com/")).toBe(true);
      } else {
        const prefixParam = new URL(call.url).searchParams.get("prefix") ?? "";
        expect(prefixParam.startsWith("vaults/bob@example.com/")).toBe(true);
      }
      const copySource = call.headers.get("x-amz-copy-source");
      if (copySource !== null) {
        const decodedSource = decodeURIComponent(copySource.replace(/^\/+/, ""));
        expect(decodedSource.startsWith("notes-bucket/vaults/bob@example.com/")).toBe(true);
      }
    }

    const aliceAfter = s3.objects.get("vaults/alice@example.com/private.md");
    expect(aliceAfter?.bytes).toEqual(aliceBytesBefore);
    expect(aliceAfter?.etag).toBe(aliceEtagBefore);
    expect([...s3.objects.keys()].filter((k) => k.startsWith("vaults/bob@example.com/"))).toEqual(
      [],
    );
  });

  it("fails_closed_with_zero_upstream_calls_for_unsafe_email_segment", async () => {
    const s3 = new FakeS3();
    const env = s3Env({ ALLOWED_EMAILS: "*" });
    for (const badEmail of ["../victim@example.com", "a/b@example.com", "..", "bad\u0007@x"]) {
      const cookie = await oidcCookieHeader({
        email: badEmail,
        rootFolderId: "root",
        iat: NOW,
        ep: 0,
      });
      const res = await send(get("/api/folders/root/children", { cookie }), {
        env,
        upstream: s3,
      });
      expect(res.status, badEmail).toBe(502);
    }
    expect(s3.calls).toEqual([]);
  });

  it("hides_markyard_internal_prefix_from_listings", async () => {
    const s3 = new FakeS3();
    await s3.seed(`vaults/${EMAIL}/.markyard/conditional-write-probe`, "probe");
    await s3.seed(`vaults/${EMAIL}/notes.md`, "# visible");
    const cookie = await oidcCookieHeader({ email: EMAIL, rootFolderId: "root", iat: NOW, ep: 0 });

    const res = await send(get("/api/folders/root/children", { cookie }), {
      env: s3Env(),
      upstream: s3,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { nodes: Array<{ name: string }> };
    expect(body.nodes.map((n) => n.name)).toEqual(["notes.md"]);
  });
});

describe("S3 conditional-write self-test (AC2)", () => {
  it("accepts_vault_root_when_backend_enforces_if_match_with_412", async () => {
    const s3 = new FakeS3({ conditional: "enforce" });
    await s3.seed(`vaults/${EMAIL}/Vault/`, "");
    const cookie = await oidcCookieHeader({ email: EMAIL, iat: NOW, ep: 0 });
    const vaultId = pathId("Vault");

    const res = await send(
      request("PUT", "/api/vault/root", {
        cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ folderId: vaultId }),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(res.status).toBe(200);
    expect((await res.json()) as { root: { id: string; name: string } }).toMatchObject({
      root: { id: vaultId, name: "Vault" },
    });
    const probePuts = s3.calls.filter(
      (c) => c.method === "PUT" && c.key === `vaults/${EMAIL}/.markyard/conditional-write-probe`,
    );
    expect(probePuts).toHaveLength(2);
    expect(probePuts[0]!.headers.get("if-match")).toBeNull();
    expect(probePuts[1]!.headers.get("if-match")).not.toBeNull();
  });

  it("refuses_backend_that_ignores_if_match_or_answers_501", async () => {
    for (const mode of ["ignore", "reject501"] as const) {
      const s3 = new FakeS3({ conditional: mode });
      await s3.seed(`vaults/${EMAIL}/Vault/`, "");
      const cookie = await oidcCookieHeader({ email: EMAIL, iat: NOW, ep: 0 });

      const res = await send(
        request("PUT", "/api/vault/root", {
          cookie,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ folderId: pathId("Vault") }),
        }),
        { env: s3Env(), upstream: s3 },
      );
      expect(res.status, mode).toBe(502);
      const body = (await res.json()) as { code: string; message: string };
      expect(body.code, mode).toBe("backend_unsupported");
      expect(body.message, mode).toMatch(/conditional writes/i);
      expect(body.message, mode).toContain("AWS S3");
      expect(body.message, mode).toContain("Cloudflare R2");
      expect(body.message, mode).toContain("MinIO");
    }
  });
});

describe("S3 folder-marker metadata self-test (#239)", () => {
  const chooseRoot = async (s3: FakeS3) =>
    send(
      request("PUT", "/api/vault/root", {
        cookie: await oidcCookieHeader({ email: EMAIL, iat: NOW, ep: 0 }),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ folderId: "root" }),
      }),
      { env: s3Env(), upstream: s3 },
    );

  it("refuses_a_backend_that_drops_metadata_on_folder_markers", async () => {
    const res = await chooseRoot(new FakeS3({ dropMarkerMetadata: true }));
    expect(res.status).toBe(502);
    expect(res.headers.get("set-cookie")).toBeNull();
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("backend_unsupported");
    expect(body.message).toMatch(/metadata on folder markers/i);
  });

  it("accepts_a_backend_that_keeps_it_and_leaves_no_visible_folder", async () => {
    const s3 = new FakeS3();
    expect((await chooseRoot(s3)).status).toBe(200);
    const cookie = await oidcCookieHeader({ email: EMAIL, rootFolderId: "root", iat: NOW, ep: 0 });
    const children = await send(get("/api/folders/root/children", { cookie }), {
      env: s3Env(),
      upstream: s3,
    });
    expect(await children.json()).toEqual({ nodes: [] });
    const index = await send(get("/api/vault/index", { cookie }), { env: s3Env(), upstream: s3 });
    expect(await index.json()).toMatchObject({ folders: [], files: [] });
  });

  it("refuses_a_backend_that_hides_folder_markers", async () => {
    const s3 = new FakeS3();
    s3.failOnceOn = {
      method: "HEAD",
      key: `vaults/${EMAIL}/.markyard/folder-marker-probe/`,
      status: 404,
    };
    const res = await chooseRoot(s3);
    expect(res.status).toBe(502);
    expect(((await res.json()) as { code: string }).code).toBe("backend_unsupported");
  });

  it("reports_an_unreachable_store_when_the_marker_probe_fails", async () => {
    const s3 = new FakeS3();
    s3.failOnceOn = {
      method: "HEAD",
      key: `vaults/${EMAIL}/.markyard/folder-marker-probe/`,
      status: 500,
    };
    const res = await chooseRoot(s3);
    expect(res.status).toBe(502);
    expect(((await res.json()) as { code: string }).code).toBe("upstream_error");
  });
});

describe("S3 streaming and error mapping (AC5)", () => {
  it("streams_save_with_exact_content_length_and_downloads_unread_stream", async () => {
    const s3 = new FakeS3();
    const initial = await s3.seed(`vaults/${EMAIL}/stream.md`, "initial");
    const cookie = await oidcCookieHeader({ email: EMAIL, rootFolderId: "root", iat: NOW, ep: 0 });
    const id = pathId("stream.md");
    const payload = utf8("line\n".repeat(20_000)); // 100 KB across multiple chunks

    const saveRes = await send(
      request("PUT", `/api/files/${id}/content`, {
        cookie,
        headers: {
          "if-match": initial.etag,
          "content-length": String(payload.byteLength),
        },
        body: streamOf(payload, 8192),
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(saveRes.status).toBe(204);
    const newEtag = saveRes.headers.get("etag");
    expect(newEtag).not.toBeNull();
    expect(newEtag).not.toBe(initial.etag);

    const putCall = s3.calls.find((c) => c.method === "PUT");
    expect(putCall?.headers.get("content-length")).toBe(String(payload.byteLength));
    expect(putCall?.body).toEqual(payload);

    const getRes = await send(get(`/api/files/${id}/content`, { cookie }), {
      env: s3Env(),
      upstream: s3,
    });
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("etag")).toBe(newEtag);
    expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(payload);
  });

  it("maps_s3_401_and_403_to_502_without_clearing_user_session", async () => {
    const cookie = await oidcCookieHeader({ email: EMAIL, rootFolderId: "root", iat: NOW, ep: 0 });
    for (const status of [401, 403]) {
      const s3 = new FakeS3({
        failNext: { status, body: "<Error><Code>AccessDenied</Code></Error>" },
      });
      const res = await send(get(`/api/files/${pathId("note.md")}/content`, { cookie }), {
        env: s3Env(),
        upstream: s3,
      });
      expect(res.status, String(status)).toBe(502);
      expect((await res.json()) as { code: string }).toMatchObject({ code: "upstream_error" });
      expect(setCookies(res)).toEqual([]);
    }
  });

  it("answers_501_for_unimplemented_s3_operations", async () => {
    const s3 = new FakeS3();
    const cookie = await oidcCookieHeader({ email: EMAIL, rootFolderId: "root", iat: NOW, ep: 0 });

    const startToken = await send(get("/api/changes/start-token", { cookie }), {
      env: s3Env(),
      upstream: s3,
    });
    expect(startToken.status).toBe(501);
  });
});

describe("S3 backend-neutral wording (#138)", () => {
  it("names_the_account_root_neutrally_in_root_and_picker", async () => {
    const s3 = new FakeS3();
    await s3.seed(`vaults/${EMAIL}/Notes/`, "");
    const cookie = await oidcCookieHeader({ email: EMAIL, rootFolderId: "root", iat: NOW, ep: 0 });

    const rootRes = await send(get("/api/root", { cookie }), {
      env: s3Env(),
      upstream: s3,
    });
    expect(rootRes.status).toBe(200);
    expect(await rootRes.json()).toMatchObject({
      id: "root",
      name: "My files",
      kind: "folder",
    });

    const pickerRes = await send(get("/api/drive/folders", { cookie }), {
      env: s3Env(),
      upstream: s3,
    });
    expect(pickerRes.status).toBe(200);
    expect(await pickerRes.json()).toMatchObject({
      parent: { id: "root", name: "My files" },
      folders: [{ id: pathId("Notes"), name: "Notes", kind: "folder" }],
    });
  });

  it("answers_a_stale_save_with_a_neutral_conflict_message", async () => {
    const s3 = new FakeS3();
    await s3.seed(`vaults/${EMAIL}/note.md`, "theirs");
    const cookie = await oidcCookieHeader({ email: EMAIL, rootFolderId: "root", iat: NOW, ep: 0 });
    const payload = utf8("mine");

    const res = await send(
      request("PUT", `/api/files/${pathId("note.md")}/content`, {
        cookie,
        headers: { "if-match": '"stale"', "content-length": String(payload.byteLength) },
        body: payload,
      }),
      { env: s3Env(), upstream: s3 },
    );
    expect(res.status).toBe(412);
    expect(await res.json()).toEqual({
      code: "conflict",
      message: "The note changed in storage since it was opened.",
    });
  });

  it("answers_an_s3_rate_limit_with_a_neutral_busy_message", async () => {
    const s3 = new FakeS3({ failNext: { status: 429, headers: { "retry-after": "7" } } });
    const cookie = await oidcCookieHeader({ email: EMAIL, rootFolderId: "root", iat: NOW, ep: 0 });

    const res = await send(get(`/api/files/${pathId("note.md")}/content`, { cookie }), {
      env: s3Env(),
      upstream: s3,
    });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("7");
    expect(await res.json()).toEqual({
      code: "rate_limited",
      message: "Storage is busy. Try again shortly.",
    });
  });

  it("answers_neutral_vault_not_configured_without_upstream_calls", async () => {
    const s3 = new FakeS3();
    const cookie = await oidcCookieHeader({ email: EMAIL, iat: NOW, ep: 0 });

    const res = await send(get("/api/root", { cookie }), {
      env: s3Env(),
      upstream: s3,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      code: "vault_not_configured",
      message: "No vault folder is selected yet.",
    });
    expect(s3.calls).toEqual([]);
  });
});
