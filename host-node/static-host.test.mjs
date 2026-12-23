import assert from "node:assert/strict";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

import {
  CSP,
  NOSNIFF,
  PERMISSIONS_POLICY,
  REFERRER_POLICY,
  SANDBOX_CSP,
} from "../bff/src/http/app.ts";
import { precompress } from "./precompress.mjs";
import {
  CACHE_IMMUTABLE,
  CACHE_REVALIDATE,
  SANDBOX_SECURITY_HEADERS,
  SECURITY_HEADERS,
  createStaticHandler,
  isNavigation,
} from "./static-host.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const INDEX = "<!doctype html><html><body>ok</body></html>";
const SANDBOX_INDEX =
  '<!doctype html><html><body><div id="plugin-root"></div><script src="/assets/plugin-sandbox-deadbeef.js"></script></body></html>';

function makeDist() {
  const parent = mkdtempSync(join(tmpdir(), "markyard-static-host-"));
  const dir = join(parent, "dist");
  mkdirSync(join(dir, "assets"), { recursive: true });
  mkdirSync(join(dir, "icons"), { recursive: true });
  mkdirSync(join(dir, "plugin-sandbox"), { recursive: true });
  writeFileSync(join(parent, "secret.txt"), "TOP_SECRET_OUTSIDE_DIST");
  mkdirSync(join(parent, "outside"));
  writeFileSync(join(parent, "outside", "leak.js"), "TOP_SECRET_OUTSIDE_DIST");
  writeFileSync(join(dir, "index.html"), INDEX);
  writeFileSync(join(dir, "plugin-sandbox/index.html"), SANDBOX_INDEX);
  writeFileSync(join(dir, "sw.js"), "self.addEventListener('install', () => {});");
  writeFileSync(join(dir, "_headers"), "/*\n  X-From-Headers-File: yes\n");
  writeFileSync(join(dir, "_redirects"), "/old /new 301\n");
  // Second names for the same files, as case folding gives on a case-insensitive filesystem.
  linkSync(join(dir, "_headers"), join(dir, "headers-alias.txt"));
  linkSync(join(dir, "_redirects"), join(dir, "assets/redirects-alias.txt"));
  writeFileSync(join(dir, "manifest.webmanifest"), '{"name":"Markyard"}');
  writeFileSync(join(dir, "assets/app-Ab12Cd34.js"), "console.log('app');");
  writeFileSync(join(dir, "assets/app-Ab12Cd34.css"), "body{}");
  writeFileSync(join(dir, "assets/font-Ab12.woff2"), Buffer.from([0, 1, 2, 3]));
  writeFileSync(join(dir, "icons/icon.svg"), "<svg></svg>");
  writeFileSync(join(dir, "icons/icon.png"), Buffer.from([137, 80, 78, 71]));
  writeFileSync(join(dir, "big.bin"), Buffer.alloc(3 * 1024 * 1024, 7));
  symlinkSync(join(parent, "secret.txt"), join(dir, "link.txt"));
  symlinkSync(join(parent, "outside"), join(dir, "linked-dir"));
  return { parent, dir };
}

const NAV = { "sec-fetch-mode": "navigate" };
const FETCH = { "sec-fetch-mode": "cors" };

describe("static host", () => {
  const { parent, dir } = makeDist();
  const handle = createStaticHandler({ distDir: dir });
  const get = (path, headers = FETCH, method = "GET") =>
    handle(new Request(`http://host.test${path}`, { method, headers }));

  after(() => rmSync(parent, { recursive: true, force: true }));

  it("uses the BFF security header constants, which match web/public/_headers", async () => {
    assert.deepEqual(SECURITY_HEADERS, [
      ["content-security-policy", CSP],
      ["x-content-type-options", NOSNIFF],
      ["referrer-policy", REFERRER_POLICY],
      ["permissions-policy", PERMISSIONS_POLICY],
    ]);
    const headersFile = readFileSync(join(repoRoot, "web/public/_headers"), "utf8");
    for (const [name, value] of SECURITY_HEADERS) {
      assert.match(headersFile.toLowerCase(), new RegExp(`${name}: `), name);
      assert.ok(headersFile.includes(value), `${name} value present in _headers`);
    }
    // The Cloudflare host caches hashed assets and the versioned sandbox through `_headers`;
    // this host through CACHE_IMMUTABLE.
    assert.ok(
      headersFile.includes(`/assets/*\n  Cache-Control: ${CACHE_IMMUTABLE}\n`),
      "_headers caches /assets/* like this host",
    );
    assert.ok(
      headersFile.includes(
        `/plugin-sandbox/\n  ! Content-Security-Policy\n  Content-Security-Policy: ${SANDBOX_CSP}\n  Cache-Control: ${CACHE_IMMUTABLE}\n`,
      ),
      "_headers caches /plugin-sandbox/ like this host",
    );
    for (const res of [await get("/"), await get("/assets/app-Ab12Cd34.js"), await get("/x", NAV)]) {
      for (const [name, value] of SECURITY_HEADERS) assert.equal(res.headers.get(name), value);
      assert.equal(res.headers.get("x-from-headers-file"), null, "_headers is never parsed");
    }
  });

  it("serves /plugin-sandbox/ with SANDBOX_CSP only, and keeps app CSP everywhere else", async () => {
    assert.deepEqual(SANDBOX_SECURITY_HEADERS, [
      ["content-security-policy", SANDBOX_CSP],
      ["x-content-type-options", NOSNIFF],
      ["referrer-policy", REFERRER_POLICY],
      ["permissions-policy", PERMISSIONS_POLICY],
    ]);

    const res = await get("/plugin-sandbox/", NAV);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), SANDBOX_INDEX);
    assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(res.headers.get("cache-control"), CACHE_IMMUTABLE);
    for (const [name, value] of SANDBOX_SECURITY_HEADERS) {
      assert.equal(res.headers.get(name), value, name);
    }

    const versioned = await get("/plugin-sandbox/?v=abc", NAV);
    assert.equal(versioned.status, 200);
    assert.equal(await versioned.text(), SANDBOX_INDEX);
    assert.equal(versioned.headers.get("content-security-policy"), SANDBOX_CSP);
    assert.equal(versioned.headers.get("cache-control"), CACHE_IMMUTABLE);

    const directIndex = await get("/plugin-sandbox/index.html", NAV);
    assert.equal(directIndex.status, 200);
    assert.equal(await directIndex.text(), SANDBOX_INDEX);
    assert.equal(directIndex.headers.get("content-security-policy"), SANDBOX_CSP);
    assert.equal(directIndex.headers.get("cache-control"), CACHE_IMMUTABLE);

    const head = await get("/plugin-sandbox/", FETCH, "HEAD");
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-security-policy"), SANDBOX_CSP);
    assert.equal(head.headers.get("cache-control"), CACHE_IMMUTABLE);
    assert.equal(head.body, null);

    const etag = res.headers.get("etag");
    const notModified = await get("/plugin-sandbox/", { ...FETCH, "if-none-match": etag });
    assert.equal(notModified.status, 304);
    assert.equal(notModified.headers.get("content-security-policy"), SANDBOX_CSP);
    assert.equal(notModified.headers.get("cache-control"), CACHE_IMMUTABLE);

    // Without the trailing slash, /plugin-sandbox is a directory, so navigations get the SPA shell with app CSP.
    const noSlashNav = await get("/plugin-sandbox", NAV);
    assert.equal(noSlashNav.status, 200);
    assert.equal(await noSlashNav.text(), INDEX);
    assert.equal(noSlashNav.headers.get("content-security-policy"), CSP);
    assert.equal(await get("/plugin-sandbox", FETCH), undefined);

    // Error responses keep the app CSP.
    const badReq = await get("/%E0%A4%A");
    assert.equal(badReq.status, 400);
    assert.equal(badReq.headers.get("content-security-policy"), CSP);
    const forbidden = await get("/..%2fsecret.txt", NAV);
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.headers.get("content-security-policy"), CSP);
  });

  it("serves files with their MIME type and exact length", async () => {
    const cases = [
      ["/", /^text\/html; charset=utf-8$/],
      ["/sw.js", /^text\/javascript\b/],
      ["/assets/app-Ab12Cd34.js", /^text\/javascript\b/],
      ["/assets/app-Ab12Cd34.css", /^text\/css\b/],
      ["/assets/font-Ab12.woff2", /^font\/woff2$/],
      ["/manifest.webmanifest", /^application\/manifest\+json\b/],
      ["/icons/icon.svg", /^image\/svg\+xml$/],
      ["/icons/icon.png", /^image\/png$/],
      ["/big.bin", /^application\/octet-stream$/],
    ];
    for (const [path, type] of cases) {
      const res = await get(path);
      assert.equal(res?.status, 200, path);
      assert.match(res.headers.get("content-type") ?? "", type, path);
      const body = new Uint8Array(await res.arrayBuffer());
      assert.equal(res.headers.get("content-length"), String(body.byteLength), path);
    }
    const head = await get("/", FETCH, "HEAD");
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String(INDEX.length));
    assert.equal(head.body, null);
  });

  it("streams bodies from disk in chunks", async () => {
    const res = await get("/big.bin");
    assert.ok(res.body instanceof ReadableStream);
    const reader = res.body.getReader();
    const first = await reader.read();
    assert.ok(first.value.byteLength < 3 * 1024 * 1024, "first chunk is smaller than the file");
    await reader.cancel();
  });

  it("falls back to index.html for navigations only", async () => {
    const nav = await get("/some/deep/route", NAV);
    assert.equal(nav.status, 200);
    assert.equal(await nav.text(), INDEX);
    assert.equal(nav.headers.get("cache-control"), CACHE_REVALIDATE);

    assert.equal(await get("/some/deep/route", FETCH), undefined);
    assert.equal(await get("/assets/missing.js", FETCH), undefined);
    assert.equal(await get("/api/nothing", FETCH), undefined);

    const legacy = await get("/route", { accept: "text/html,application/xhtml+xml" });
    assert.equal(legacy.status, 200, "no Fetch Metadata + Accept: text/html is a navigation");
    assert.equal(await get("/route", { accept: "*/*" }), undefined);

    assert.equal(await get("/", NAV, "POST"), undefined, "non-GET/HEAD goes to the BFF");
  });

  it("classifies navigations", () => {
    const req = (headers) => new Request("http://host.test/", { headers });
    assert.equal(isNavigation(req(NAV)), true);
    assert.equal(isNavigation(req({ "sec-fetch-mode": "no-cors", accept: "text/html" })), false);
    assert.equal(isNavigation(req({ accept: "text/html" })), true);
    assert.equal(isNavigation(req({})), false);
  });

  it("answers ETag revalidation with 304", async () => {
    const first = await get("/assets/app-Ab12Cd34.js");
    const etag = first.headers.get("etag");
    assert.match(etag ?? "", /^"[0-9a-f]+-[0-9a-f]+"$/);
    for (const header of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
      const res = await get("/assets/app-Ab12Cd34.js", { ...FETCH, "if-none-match": header });
      assert.equal(res.status, 304, header);
      assert.equal(res.body, null);
      assert.equal(res.headers.get("etag"), etag);
      assert.equal(res.headers.get("cache-control"), CACHE_IMMUTABLE);
      assert.equal(res.headers.get("content-security-policy"), CSP);
    }
    const stale = await get("/assets/app-Ab12Cd34.js", { ...FETCH, "if-none-match": '"nope"' });
    assert.equal(stale.status, 200);
  });

  it("sets Cache-Control per asset class", async () => {
    const cases = [
      ["/", CACHE_REVALIDATE],
      ["/index.html", CACHE_REVALIDATE],
      ["/sw.js", CACHE_REVALIDATE],
      ["/manifest.webmanifest", CACHE_REVALIDATE],
      ["/icons/icon.png", CACHE_REVALIDATE],
      ["/plugin-sandbox/", CACHE_IMMUTABLE],
      ["/plugin-sandbox/index.html", CACHE_IMMUTABLE],
      ["/assets/app-Ab12Cd34.js", CACHE_IMMUTABLE],
      ["/assets/font-Ab12.woff2", CACHE_IMMUTABLE],
    ];
    for (const [path, expected] of cases) {
      assert.equal((await get(path)).headers.get("cache-control"), expected, path);
    }
  });

  it("picks Cache-Control from the normalised path, so an encoded `..` cannot borrow the assets rule", async () => {
    for (const path of ["/assets/..%2fsw.js", "/assets/..%2findex.html", "/assets/%2e%2e%2fsw.js"]) {
      const res = await get(path);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get("cache-control"), CACHE_REVALIDATE, path);
    }
  });

  it("never serves _headers", async () => {
    assert.equal(await get("/_headers"), undefined);
    const nav = await get("/_headers", NAV);
    assert.equal(await nav.text(), INDEX);
  });

  it("never serves _headers in another letter case (case-insensitive filesystems)", async () => {
    for (const path of ["/_HEADERS", "/_Headers", "/_Redirects"]) {
      assert.equal(await get(path), undefined, path);
      assert.equal(await (await get(path, NAV)).text(), INDEX, path);
    }
  });

  it("never serves _headers or _redirects under another name for the same file", async () => {
    for (const path of ["/headers-alias.txt", "/assets/redirects-alias.txt"]) {
      assert.equal(await get(path), undefined, path);
      assert.equal(await (await get(path, NAV)).text(), INDEX, path);
    }
  });

  it("hides a _headers file written while the server runs", async () => {
    // A rebuild replaces the file, so the check must not remember the old one.
    writeFileSync(join(dir, "_headers.new"), "/*\n  X-New: yes\n");
    renameSync(join(dir, "_headers.new"), join(dir, "_headers"));
    assert.equal(await get("/_headers"), undefined);
  });

  it("refuses traversal and symlinks", async () => {
    for (const path of ["/..%2fsecret.txt", "/assets/..%2f..%2fsecret.txt", "/%2e%2e%2fsecret.txt"]) {
      const res = await get(path, NAV);
      assert.equal(res.status, 403, path);
      assert.doesNotMatch(await res.text(), /TOP_SECRET/);
    }
    assert.equal((await get("/..%5csecret.txt")).status, 400);
    assert.equal((await get("/%E0%A4%A")).status, 400);
    assert.equal(await get("/link.txt"), undefined);
    assert.equal(await get("/linked-dir/leak.js"), undefined);
    assert.equal(await (await get("/link.txt", NAV)).text(), INDEX);
  });
});

describe("static host with compressed copies", () => {
  const { parent, dir } = makeDist();
  const handle = createStaticHandler({ distDir: dir });
  const get = (path, acceptEncoding, headers = {}, method = "GET") =>
    handle(
      new Request(`http://host.test${path}`, {
        method,
        headers: {
          ...FETCH,
          ...headers,
          ...(acceptEncoding === undefined ? {} : { "accept-encoding": acceptEncoding }),
        },
      }),
    );
  const APP = "/assets/app-Ab12Cd34.js";
  const SOURCE = "console.log('app');\n".repeat(200);
  const DECODE = { br: brotliDecompressSync, gzip: gunzipSync };

  before(async () => {
    writeFileSync(join(dir, APP), SOURCE);
    writeFileSync(join(dir, "index.html"), INDEX.repeat(100));
    writeFileSync(join(dir, "assets/photo.png"), Buffer.alloc(5000));
    await precompress(dir);
  });
  after(() => rmSync(parent, { recursive: true, force: true }));

  it("sends the copy the client accepts, with the headers of the original", async () => {
    const etags = new Set();
    for (const [accept, encoding] of [
      ["gzip, deflate, br, zstd", "br"],
      ["BR", "br"],
      ["*", "br"],
      ["gzip", "gzip"],
      ["br;q=0, gzip;q=0.5", "gzip"],
      ["*;q=0, gzip", "gzip"],
      [undefined, null],
      ["identity", null],
      ["br;q=0, gzip; q=0.0", null],
      ["zstd", null],
    ]) {
      const res = await get(APP, accept);
      assert.equal(res.status, 200, accept);
      assert.equal(res.headers.get("content-encoding"), encoding, accept);
      assert.equal(res.headers.get("vary"), "Accept-Encoding", accept);
      assert.equal(res.headers.get("content-type"), "text/javascript; charset=utf-8", accept);
      assert.equal(res.headers.get("cache-control"), CACHE_IMMUTABLE, accept);
      assert.equal(res.headers.get("content-security-policy"), CSP, accept);
      const body = Buffer.from(await res.arrayBuffer());
      assert.equal(res.headers.get("content-length"), String(body.byteLength), accept);
      assert.equal((DECODE[encoding]?.(body) ?? body).toString(), SOURCE, accept);
      if (encoding !== null) assert.ok(body.byteLength < SOURCE.length / 5, accept);
      etags.add(res.headers.get("etag"));

      const head = await get(APP, accept, {}, "HEAD");
      assert.equal(head.body, null);
      assert.deepEqual([...head.headers], [...res.headers], accept);
    }
    assert.equal(etags.size, 3, "one ETag per encoding");
  });

  it("compresses the app shell for a navigation", async () => {
    const res = await get("/some/route", "br", NAV);
    assert.equal(res.headers.get("content-encoding"), "br");
    assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(
      brotliDecompressSync(Buffer.from(await res.arrayBuffer())).toString(),
      INDEX.repeat(100),
    );
  });

  it("answers 304 only for the ETag of the same encoding", async () => {
    const etag = (await get(APP, "br")).headers.get("etag");
    const same = await get(APP, "br", { "if-none-match": etag });
    assert.equal(same.status, 304);
    assert.equal(same.headers.get("etag"), etag);
    assert.equal(same.headers.get("vary"), "Accept-Encoding");
    assert.equal((await get(APP, "gzip", { "if-none-match": etag })).status, 200);
    assert.equal((await get(APP, undefined, { "if-none-match": etag })).status, 200);
  });

  it("sends small and binary files as they are", async () => {
    const small = await get("/icons/icon.svg", "br");
    assert.equal(small.headers.get("content-encoding"), null);
    assert.equal(small.headers.get("vary"), "Accept-Encoding");
    const binary = await get("/assets/photo.png", "br");
    assert.equal(binary.headers.get("content-encoding"), null);
    assert.equal(binary.headers.get("vary"), null);
  });

  it("sends the original when it is newer than its copies", async () => {
    const path = "/assets/rebuilt-Ab12Cd34.js";
    writeFileSync(join(dir, path), SOURCE);
    await precompress(dir);
    assert.equal((await get(path, "br")).headers.get("content-encoding"), "br");
    writeFileSync(join(dir, path), "console.log('new');");
    utimesSync(join(dir, path), new Date(), new Date(Date.now() + 1000));
    const res = await get(path, "br");
    assert.equal(res.headers.get("content-encoding"), null);
    assert.equal(await res.text(), "console.log('new');");
  });

  it("never serves a copy, or a hidden file, under its own name", async () => {
    assert.ok(existsSync(join(dir, `${APP}.br`)) && existsSync(join(dir, `${APP}.gz`)));
    for (const path of [`${APP}.br`, `${APP}.gz`, `${APP}.BR`, "/index.html.gz"]) {
      assert.equal(await get(path, "br"), undefined, path);
    }
    writeFileSync(join(dir, "_headers"), "/*\n  X-Long: yes\n".repeat(200));
    await precompress(dir);
    for (const path of ["/_headers", "/_headers.br"]) assert.equal(await get(path, "br"), undefined);
  });
});
