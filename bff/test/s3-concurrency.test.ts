// S3 requests that do not depend on each other run at the same time (#233).

import { describe, expect, it } from "vite-plus/test";

import { base64UrlNoPad, utf8 } from "../src/domain/encoding.ts";
import { FakeS3 } from "./support/fake-s3.ts";
import { EMAIL, get, NOW, oidcCookieHeader, request, s3Env, send } from "./support/harness.ts";

const ROOT = `vaults/${EMAIL}/Vault/`;
const pathId = (relPath: string): string => base64UrlNoPad(utf8(relPath));

/** Answers from `s3` after a short wait, and records which calls were open together. */
const delayed = (s3: FakeS3) => {
  const open = new Set<string>();
  const overlaps = new Set<string>();
  let peak = 0;
  return {
    peak: () => peak,
    overlapped: (a: string, b: string) => overlaps.has(`${a} | ${b}`),
    fetch: async (req: Request): Promise<Response> => {
      const path = decodeURIComponent(new URL(req.url).pathname).split("/Vault/")[1] ?? "?list";
      const call = `${req.method} ${path}`;
      for (const other of open) overlaps.add(`${other} | ${call}`).add(`${call} | ${other}`);
      open.add(call);
      peak = Math.max(peak, open.size);
      await new Promise((resolve) => setTimeout(resolve, 2));
      try {
        return await s3.fetch(req);
      } finally {
        open.delete(call);
      }
    },
  };
};

const cookieOf = () =>
  oidcCookieHeader({ email: EMAIL, rootFolderId: pathId("Vault"), iat: NOW, ep: 0 });

describe("S3 concurrent requests", () => {
  it("moves_the_files_of_a_batch_together_within_44_calls_and_resumes_after_a_failure", async () => {
    // Without list ETags each key costs one call more: the worst case.
    const s3 = new FakeS3({ omitListEtag: true });
    await s3.seed(ROOT, "");
    await s3.seed(`${ROOT}Old/`, "");
    for (let i = 0; i < 10; i++) await s3.seed(`${ROOT}Old/note ${i}.md`, `body ${i}`);
    const upstream = delayed(s3);
    const cookie = await cookieOf();
    const rename = (cursor?: string) =>
      send(
        request(
          "PATCH",
          `/api/folders/${pathId("Vault/Old")}${cursor === undefined ? "" : `?cursor=${encodeURIComponent(cursor)}`}`,
          {
            cookie,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "New" }),
          },
        ),
        { env: s3Env(), upstream },
      );
    const { cursor } = (await (await rename()).json()) as { cursor: string };

    s3.failOnceOn = { method: "DELETE", key: `${ROOT}Old/note 4.md`, status: 500 };
    expect((await rename(cursor)).status).toBe(502);
    for (let i = 0; i < 10; i++) {
      const kept = [`${ROOT}Old/note ${i}.md`, `${ROOT}New/note ${i}.md`].some((key) =>
        s3.objects.has(key),
      );
      expect(kept).toBe(true);
    }

    expect((await rename(cursor)).status).toBe(200);
    expect(upstream.peak()).toBe(5);
    const bodies = new Map(
      [...s3.objects].map(([key, o]) => [key, new TextDecoder().decode(o.bytes)] as const),
    );
    expect(bodies).toEqual(
      new Map([
        [ROOT, ""],
        [`${ROOT}New/`, ""],
        ...Array.from({ length: 10 }, (_, i) => [`${ROOT}New/note ${i}.md`, `body ${i}`] as const),
      ]),
    );
  });

  it("spends_at_most_44_calls_on_a_full_batch", async () => {
    const s3 = new FakeS3({ omitListEtag: true });
    for (const path of ["", "Old/"]) await s3.seed(`${ROOT}${path}`, "");
    for (let i = 0; i < 10; i++) await s3.seed(`${ROOT}Old/note ${i}.md`, `body ${i}`);
    const cookie = await cookieOf();
    const path = `/api/folders/${pathId("Vault/Old")}`;
    const plan = await send(request("DELETE", path, { cookie }), { env: s3Env(), upstream: s3 });
    const { cursor } = (await plan.json()) as { cursor: string };
    s3.calls.length = 0;
    const res = await send(
      request("DELETE", `${path}?cursor=${encodeURIComponent(cursor)}`, { cookie }),
      { env: s3Env(), upstream: s3 },
    );
    expect(res.status).toBe(204);
    expect(s3.calls).toHaveLength(44);
  });

  it("checks_the_file_and_the_folder_key_of_a_destination_together", async () => {
    const s3 = new FakeS3();
    for (const path of ["", "note.md", "file", "marked/", "bare/x.md"])
      await s3.seed(`${ROOT}${path}`, "x");
    const cookie = await cookieOf();
    const moveInto = async (name: string) => {
      await s3.seed(`${ROOT}note.md`, "x");
      const upstream = delayed(s3);
      const res = await send(
        request("PATCH", `/api/files/${pathId("Vault/note.md")}`, {
          cookie,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ parentId: pathId(`Vault/${name}`) }),
        }),
        { env: s3Env(), upstream },
      );
      return [res.status, upstream.overlapped(`HEAD ${name}`, `HEAD ${name}/`)];
    };
    expect(await moveInto("marked")).toEqual([200, true]);
    expect(await moveInto("bare")).toEqual([200, true]);
    expect(await moveInto("file")).toEqual([404, true]);
    expect(await moveInto("missing")).toEqual([404, true]);
  });

  it("reads_an_image_and_its_tags_together_and_answers_404_for_a_missing_image", async () => {
    const s3 = new FakeS3();
    await s3.seed(ROOT, "");
    await s3.seed(`${ROOT}shot.png`, "x", { contentType: "image/png" });
    await s3.seed(
      `${ROOT}.markyard-attachments.json`,
      JSON.stringify({ "shot.png": { tags: ["hero"] } }),
    );
    const cookie = await cookieOf();
    const upstream = delayed(s3);
    const read = (name: string) =>
      send(get(`/api/attachments/${pathId(`Vault/${name}`)}`, { cookie }), {
        env: s3Env(),
        upstream,
      });
    const found = await read("shot.png");
    expect(found.status).toBe(200);
    expect(await found.json()).toMatchObject({ name: "shot.png", tags: ["hero"] });
    expect(upstream.overlapped("HEAD shot.png", "GET .markyard-attachments.json")).toBe(true);

    s3.failOnceOn = { method: "GET", key: `${ROOT}.markyard-attachments.json`, status: 500 };
    expect((await read("gone.png")).status).toBe(404);
  });
});
