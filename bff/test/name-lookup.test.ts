// Checking one name in a large folder: create, rename, move and upload look the name up instead of
// listing the folder, on Drive and on S3 (#233).

import { describe, expect, it } from "vite-plus/test";

import { base64UrlNoPad, utf8 } from "../src/domain/encoding.ts";
import { FakeS3 } from "./support/fake-s3.ts";
import {
  EMAIL,
  NOW,
  oidcCookieHeader,
  request,
  s3Env,
  send,
  signedInCookie,
} from "./support/harness.ts";

const SIZE = 2500;
const FOLDER_MIME = "application/vnd.google-apps.folder";
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface Backend {
  readonly send: (req: Request) => Promise<Response>;
  readonly cookie: string;
  readonly id: (path: string) => string;
  /** How many calls listed the children of a folder since the last `reset`. */
  readonly fullListings: () => number;
  readonly reset: () => void;
}

interface DriveItem {
  readonly id: string;
  name: string;
  readonly mimeType: string;
  parents: Array<string>;
}

/** A Drive with `Big` (2,500 notes and an image), `Small` and `_attachments` (2,500 images). */
const drive = async (): Promise<Backend> => {
  const items = new Map<string, DriveItem>();
  const add = (id: string, name: string, mimeType: string, parent: string) =>
    items.set(id, { id, name, mimeType, parents: [parent] });
  add("root-id", "Vault", FOLDER_MIME, "outside");
  for (const name of ["Big", "Small", "_attachments"]) add(name, name, FOLDER_MIME, "root-id");
  for (let i = 0; i < SIZE; i++) {
    add(`big-${i}`, `note ${i}.md`, "text/markdown", "Big");
    add(`img-${i}`, `shot ${i}.png`, "image/png", "_attachments");
  }
  add("small", "small.md", "text/markdown", "Small");
  add("clash", "note 7.md", "text/markdown", "Small");
  add("sub", "Sub", FOLDER_MIME, "Big");
  add("bare", "Bare", FOLDER_MIME, "Big");
  add("quote", "it's taken.md", "text/markdown", "Big");

  let listings = 0;
  const answer = (item: DriveItem | undefined) =>
    item && { ...item, modifiedTime: "2026-11-20T10:00:00.000Z" };
  const v2 = (item: DriveItem) => ({
    ...answer(item),
    title: item.name,
    modifiedDate: "2026-11-20T10:00:00.000Z",
    etag: '"e1"',
    size: "8",
  });
  const fetch = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const id = /\/files\/([^/]+)$/.exec(url.pathname)?.[1];
    if (req.method === "GET" && id !== undefined) return Response.json(answer(items.get(id)));
    if (req.method === "GET") {
      const q = url.searchParams.get("q")!;
      const parent = /'([^']+)' in parents/.exec(q)![1]!;
      const name = /name='((?:[^'\\]|\\.)*)'/.exec(q)?.[1]?.replace(/\\(.)/g, "$1");
      const foldersOnly = q.includes(`mimeType='${FOLDER_MIME}'`);
      if (name === undefined && !foldersOnly) listings++;
      // Drive's `name =` ignores letter case.
      const found = [...items.values()].filter(
        (item) =>
          item.parents.includes(parent) &&
          (!foldersOnly || item.mimeType === FOLDER_MIME) &&
          (name === undefined || item.name.toLowerCase() === name.toLowerCase()),
      );
      const start = Number(url.searchParams.get("pageToken") ?? "0");
      const next = start + 1000;
      return Response.json({
        files: found.slice(start, next).map(answer),
        ...(next < found.length ? { nextPageToken: String(next) } : {}),
      });
    }
    const text = await req.text();
    if (req.method === "PATCH") {
      const item = items.get(id!)!;
      item.name = (JSON.parse(text) as { title?: string }).title ?? item.name;
      return Response.json(v2(item));
    }
    const name = /"(?:name|title)":"([^"]+)"/.exec(text)![1]!;
    const mimeType = text.includes(FOLDER_MIME) ? FOLDER_MIME : "text/markdown";
    return Response.json(v2({ id: "created", name, mimeType, parents: [] }));
  };
  return {
    send: (req) => send(req, { upstream: { fetch } }),
    cookie: await signedInCookie(),
    id: (path) =>
      path === ""
        ? "root-id"
        : [...items.values()].find((item) => item.name === path.split("/").at(-1))!.id,
    fullListings: () => listings,
    reset: () => void (listings = 0),
  };
};

const s3 = async (): Promise<Backend> => {
  const store = new FakeS3();
  const prefix = `vaults/${EMAIL}/Vault/`;
  for (const path of ["", "Big/", "Big/Sub/", "Small/", "Small/small.md", "_attachments/"])
    await store.seed(`${prefix}${path}`, "");
  for (let i = 0; i < SIZE; i++) {
    await store.seed(`${prefix}Big/note ${i}.md`, "x");
    await store.seed(`${prefix}_attachments/shot ${i}.png`, "x", { contentType: "image/png" });
  }
  // A folder without a marker object exists only through its files.
  await store.seed(`${prefix}Big/Bare/note.md`, "x");
  await store.seed(`${prefix}Big/it's taken.md`, "x");
  const id = (path: string) => base64UrlNoPad(utf8(path === "" ? "Vault" : `Vault/${path}`));
  return {
    send: (req) => send(req, { env: s3Env(), upstream: store }),
    cookie: await oidcCookieHeader({ email: EMAIL, rootFolderId: id(""), iat: NOW, ep: 0 }),
    id,
    fullListings: () =>
      store.calls.filter(({ url }) => {
        const query = new URL(url).searchParams;
        // The attachments folder is found among the few folders of the root.
        return query.get("max-keys") === "1000" && query.get("prefix") !== prefix;
      }).length,
    reset: () => void (store.calls.length = 0),
  };
};

describe.each([
  ["drive", drive],
  ["s3", s3],
] as const)("a_name_check_in_a_folder_of_2500_items (%s)", (_name, make) => {
  const call = async (
    b: Backend,
    method: string,
    path: string,
    payload: Readonly<Record<string, string>>,
  ) => {
    const res = await b.send(
      request(method, path, {
        cookie: b.cookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      }),
    );
    return { status: res.status, body: (await res.json()) as { name?: string; code?: string } };
  };

  it("lists_nothing_for_a_free_name_and_answers_409_for_a_taken_one", async () => {
    const b = await make();
    const big = b.id("Big");
    const checks: ReadonlyArray<
      readonly [string, string, (name: string) => Readonly<Record<string, string>>]
    > = [
      ["POST", `/api/folders/${big}/files`, (name) => ({ name, content: "" })],
      ["POST", `/api/folders/${big}/folders`, (name) => ({ name })],
      ["POST", "/api/drive/folders", (name) => ({ name, parentId: big })],
      ["PATCH", `/api/files/${b.id("Big/note 3.md")}`, (name) => ({ name })],
      ["PATCH", `/api/files/${b.id("Small/small.md")}`, (name) => ({ name, parentId: big })],
    ];
    for (const [method, path, payload] of checks) {
      for (const taken of ["note 7.md", "it's taken.md", "Sub", "Bare"]) {
        // A note cannot take a folder-like name: only the other routes check it.
        if (!taken.endsWith(".md") && !path.endsWith("folders")) continue;
        const refused = await call(b, method, path, payload(taken));
        expect([path, refused.status, refused.body.code]).toEqual([path, 409, "name_exists"]);
      }
    }
    for (const [i, [method, path, payload]] of checks.entries()) {
      // `NOTE 7` differs from a taken name in letter case only: both stores keep it apart.
      const name = i === 0 ? "NOTE 7.md" : `it's free ${i}.md`;
      const done = await call(b, method, path, payload(name));
      expect([path, done.status < 300, done.body.name]).toEqual([path, true, name]);
    }
    expect(b.fullListings()).toBe(0);
  });

  it("lists_the_attachments_folder_only_when_the_uploaded_name_is_taken", async () => {
    const b = await make();
    const upload = async (name: string): Promise<string> => {
      const res = await b.send(
        request("POST", "/api/attachments", {
          cookie: b.cookie,
          headers: {
            "content-type": "image/png",
            "content-length": String(PNG.length),
            "x-filename": name,
          },
          body: PNG,
        }),
      );
      expect(res.status).toBe(201);
      return ((await res.json()) as { name: string }).name;
    };
    expect(await upload("new.png")).toBe("new.png");
    expect(b.fullListings()).toBe(0);
    expect(await upload("shot 9.png")).toBe("shot 9 1.png");
    expect(b.fullListings()).toBeGreaterThan(0);
  });
});
