// Weak read ETags from an S3-compatible backend (#161). Cloudflare R2 reached through Node's
// `fetch` gzips reads over about 100 bytes and answers `W/"…"`; note saves, sidecar writes,
// attachment renames and conflict detection must behave as they do with strong ETags.

import { describe, expect, it } from "vite-plus/test";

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
const SIDECAR_KEY = `${PREFIX}/Vault/_attachments/.markyard-attachments.json`;
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const NOTE = `# Long note\n\n${"Enough text to cross the compression threshold.\n".repeat(4)}`;
/** Both ways a read ETag arrives weak: R2 honouring `identity`, and a hop that ignores it. */
const MODES = ["unless-identity", "always"] as const;

const pathId = (relPath: string): string => base64UrlNoPad(utf8(relPath));

const vaultCookie = (): Promise<string> =>
  oidcCookieHeader({ email: EMAIL, rootFolderId: pathId("Vault"), iat: NOW, ep: 0 });

const s3Opts = (upstream: {
  readonly fetch: (request: Request) => Promise<Response>;
}): SendOptions => ({ env: s3Env(), upstream });

const save = (cookie: string, id: string, ifMatch: string, text: string): Request => {
  const body = utf8(text);
  return request("PUT", `/api/files/${id}/content`, {
    cookie,
    headers: { "if-match": ifMatch, "content-length": String(body.byteLength) },
    body,
  });
};

const upload = (cookie: string, name: string): Request =>
  request("POST", "/api/attachments", {
    cookie,
    headers: {
      "content-type": "image/png",
      "content-length": String(PNG.length),
      "x-filename": name,
    },
    body: PNG,
  });

const readSidecar = (s3: FakeS3): Record<string, { tags: Array<string> }> => {
  const obj = s3.objects.get(SIDECAR_KEY);
  if (obj === undefined) throw new Error("missing sidecar");
  return JSON.parse(new TextDecoder().decode(obj.bytes)) as Record<string, { tags: Array<string> }>;
};

describe("S3 weak read ETags (#161)", () => {
  it("saves_a_note_read_with_a_weak_etag_and_rejects_a_stale_one", async () => {
    for (const mode of MODES) {
      const s3 = new FakeS3({ weakReadEtags: mode });
      await s3.seed(`${PREFIX}/Vault/`, "");
      const seeded = await s3.seed(`${PREFIX}/Vault/long.md`, NOTE);
      const cookie = await vaultCookie();
      const id = pathId("Vault/long.md");

      const opened = await send(get(`/api/files/${id}/content`, { cookie }), s3Opts(s3));
      expect(opened.status, mode).toBe(200);
      const etag = opened.headers.get("etag");
      expect(etag, mode).toBe(seeded.etag);
      // The read whose ETag is reused asks R2 for the stored bytes, so it is not compressed.
      const head = s3.calls.find((c) => c.method === "HEAD" && c.key === `${PREFIX}/Vault/long.md`);
      expect(head?.headers.get("accept-encoding"), mode).toBe("identity");

      const saved = await send(save(cookie, id, etag!, `${NOTE}edit\n`), s3Opts(s3));
      expect(saved.status, mode).toBe(204);

      // Another tab still holding the opened revision is a genuine conflict.
      const stale = await send(save(cookie, id, etag!, `${NOTE}other\n`), s3Opts(s3));
      expect(stale.status, mode).toBe(412);
      expect(((await stale.json()) as { code: string }).code, mode).toBe("conflict");
      expect(new TextDecoder().decode(s3.objects.get(`${PREFIX}/Vault/long.md`)?.bytes), mode).toBe(
        `${NOTE}edit\n`,
      );
    }
  });

  it("records_uploads_renames_and_tags_in_a_sidecar_read_with_a_weak_etag", async () => {
    for (const mode of MODES) {
      const s3 = new FakeS3({ weakReadEtags: mode });
      await s3.seed(`${PREFIX}/Vault/`, "");
      const cookie = await vaultCookie();

      for (const name of [
        "first-screenshot.png",
        "second-screenshot.png",
        "third-screenshot.png",
      ]) {
        const res = await send(upload(cookie, name), s3Opts(s3));
        expect(res.status, `${mode} ${name}`).toBe(201);
      }
      expect(Object.keys(readSidecar(s3)).sort(), mode).toEqual([
        "first-screenshot.png",
        "second-screenshot.png",
        "third-screenshot.png",
      ]);

      const renamed = await send(
        request("PATCH", `/api/attachments/${pathId("Vault/_attachments/first-screenshot.png")}`, {
          cookie,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "renamed-screenshot.png" }),
        }),
        s3Opts(s3),
      );
      expect(renamed.status, mode).toBe(200);

      const tagged = await send(
        request(
          "PATCH",
          `/api/attachments/${pathId("Vault/_attachments/second-screenshot.png")}/tags`,
          {
            cookie,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ tags: ["kept"] }),
          },
        ),
        s3Opts(s3),
      );
      expect(tagged.status, mode).toBe(200);

      const sidecar = readSidecar(s3);
      expect(Object.keys(sidecar).sort(), mode).toEqual([
        "renamed-screenshot.png",
        "second-screenshot.png",
        "third-screenshot.png",
      ]);
      expect(sidecar["second-screenshot.png"]?.tags, mode).toEqual(["kept"]);
    }
  });

  it("retries_a_genuine_sidecar_conflict_under_weak_etags_and_keeps_both_writers", async () => {
    for (const mode of MODES) {
      const s3 = new FakeS3({ weakReadEtags: mode });
      await s3.seed(`${PREFIX}/Vault/`, "");
      await s3.seed(`${PREFIX}/Vault/_attachments/`, "");
      await s3.seed(`${PREFIX}/Vault/_attachments/a.png`, PNG, { contentType: "image/png" });
      const created = "2026-11-10T08:00:00.000Z";
      await s3.seed(
        SIDECAR_KEY,
        JSON.stringify({ "a.png": { tags: ["old"], createdTime: created, note: "x".repeat(80) } }),
        { contentType: "application/json" },
      );
      const cookie = await vaultCookie();

      // Another device rewrites the sidecar between this request's read and its write.
      let raced: string | undefined;
      const racingOnce = {
        fetch: async (req: Request): Promise<Response> => {
          if (raced === undefined && req.method === "PUT" && req.url.endsWith(".json")) {
            const other = await s3.seed(
              SIDECAR_KEY,
              JSON.stringify({
                "a.png": { tags: ["old"], createdTime: created, note: "x".repeat(80) },
                "b.png": { tags: ["from-other-device"], createdTime: created },
              }),
              { contentType: "application/json" },
            );
            raced = other.etag;
          }
          return s3.fetch(req);
        },
      };

      const res = await send(
        request("PATCH", `/api/attachments/${pathId("Vault/_attachments/a.png")}/tags`, {
          cookie,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ tags: ["mine"] }),
        }),
        s3Opts(racingOnce),
      );
      expect(res.status, mode).toBe(200);
      const sidecarRead = s3.calls.find((c) => c.method === "GET" && c.key === SIDECAR_KEY);
      expect(sidecarRead?.headers.get("accept-encoding"), mode).toBe("identity");
      const puts = s3.calls.filter((c) => c.method === "PUT" && c.key === SIDECAR_KEY);
      expect(puts, mode).toHaveLength(2);
      expect(puts[1]!.headers.get("if-match"), mode).toBe(raced);
      const sidecar = readSidecar(s3);
      expect(sidecar["a.png"]?.tags, mode).toEqual(["mine"]);
      expect(sidecar["b.png"]?.tags, mode).toEqual(["from-other-device"]);
    }
  });
});
