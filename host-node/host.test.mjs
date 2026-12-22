import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import * as Effect from "effect/Effect";

import {
  EMAIL,
  FAKE_GOOGLE,
  FakeGoogle,
  NOW,
  ORIGIN,
  RANDOM,
  codeEnv,
  json,
  oidcCookieHeader,
  on,
  s3Env,
  signedInCookie,
  testEnv,
} from "../bff/test/support/harness.ts";
import { FakeD1 } from "../bff/test/support/fake-d1.ts";
import { CSP, NO_STORE_NO_TRANSFORM, SANDBOX_CSP } from "../bff/src/http/app.ts";
import { BFF_ENV_NAMES, bffEnvFrom, createHost, withAccessLog } from "./host.mjs";
import { startServer } from "./server.mjs";
import { CACHE_IMMUTABLE } from "./static-host.mjs";

const INDEX = "<!doctype html><html><body>ok</body></html>";
const SANDBOX_INDEX =
  '<!doctype html><html><body><div id="plugin-root"></div><script src="/assets/plugin-sandbox-deadbeef.js"></script></body></html>';
const entropy = { nowSeconds: Effect.succeed(NOW), random64: Effect.sync(() => RANDOM.slice()) };

function makeDist() {
  const parent = mkdtempSync(join(tmpdir(), "markyard-host-"));
  const dir = join(parent, "dist");
  mkdirSync(join(dir, "assets"), { recursive: true });
  mkdirSync(join(dir, "plugin-sandbox"), { recursive: true });
  writeFileSync(join(dir, "index.html"), INDEX);
  writeFileSync(join(dir, "plugin-sandbox/index.html"), SANDBOX_INDEX);
  writeFileSync(join(dir, "assets/app-1.js"), "console.log(1)");
  return { parent, dir };
}

/** A `node:http` request, so the test controls the socket (and can drop it mid-response). */
function rawRequest(baseUrl, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(new URL(path, baseUrl), { method, headers, agent: false }, (res) => resolveReq({ req, res }));
    req.on("error", rejectReq);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const readAll = (res) =>
  new Promise((done) => {
    const chunks = [];
    res.on("data", (c) => chunks.push(c));
    res.on("end", () => done(Buffer.concat(chunks).toString("utf8")));
  });

describe("bffEnvFrom", () => {
  it("keeps only the Cloudflare binding names and freezes the object", () => {
    const env = bffEnvFrom({
      PUBLIC_ORIGIN: "http://localhost:8080",
      PATH: "/bin",
      COOKIE_KEYS: "1:aa",
      VAULT_BACKEND: "s3",
      S3_BUCKET: "notes",
      AUTH_MODE: "code",
      ACCESS_CODE_HASH: "pbkdf2-sha256$100000$aa$bb",
      OWNER_EMAIL: "owner@example.com",
    });
    assert.deepEqual(env, {
      PUBLIC_ORIGIN: "http://localhost:8080",
      COOKIE_KEYS: "1:aa",
      VAULT_BACKEND: "s3",
      S3_BUCKET: "notes",
      AUTH_MODE: "code",
      ACCESS_CODE_HASH: "pbkdf2-sha256$100000$aa$bb",
      OWNER_EMAIL: "owner@example.com",
    });
    assert.ok(Object.isFrozen(env));
    assert.deepEqual(BFF_ENV_NAMES, [
      "PUBLIC_ORIGIN",
      "ALLOWED_EMAILS",
      "GOOGLE_CLIENT_ID",
      "GOOGLE_CLIENT_SECRET",
      "COOKIE_KEYS",
      "VAULT_BACKEND",
      "S3_ENDPOINT",
      "S3_REGION",
      "S3_BUCKET",
      "S3_PREFIX",
      "S3_ACCESS_KEY_ID",
      "S3_SECRET_ACCESS_KEY",
      "S3_FORCE_PATH_STYLE",
      "AUTH_MODE",
      "ACCESS_CODE_HASH",
      "OWNER_EMAIL",
    ]);
  });
});

describe("createHost routing", () => {
  const { parent, dir } = makeDist();
  const google = new FakeGoogle();
  const host = createHost({ distDir: dir, env: testEnv(), fetch: google.fetch, entropy, google: FAKE_GOOGLE });
  const send = (path, init = {}) => host(new Request(`http://host.test${path}`, init));
  after(() => rmSync(parent, { recursive: true, force: true }));

  it("sends /api/* to the BFF with its security headers", async () => {
    const res = await send("/api/health");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-security-policy"), CSP);
    assert.equal(res.headers.get("cache-control"), NO_STORE_NO_TRANSFORM);
    assert.equal((await send("/api/session")).status, 401);
  });

  it("serves static files and SPA navigations, and hands other misses to the BFF JSON 404", async () => {
    assert.equal(await (await send("/")).text(), INDEX);
    assert.equal((await send("/assets/app-1.js")).status, 200);
    const nav = await send("/notes/a", { headers: { "sec-fetch-mode": "navigate" } });
    assert.equal(await nav.text(), INDEX);
    for (const path of ["/notes/a", "/assets/missing.js", "/api"]) {
      const res = await send(path, { headers: { "sec-fetch-mode": "cors" } });
      assert.equal(res.status, 404, path);
      assert.deepEqual(await res.json(), { code: "not_found", message: "Not found" });
      assert.equal(res.headers.get("content-security-policy"), CSP);
    }
    // A navigation to /api/* never gets the SPA shell.
    const apiNav = await send("/api/nope", { headers: { "sec-fetch-mode": "navigate" } });
    assert.equal(apiNav.status, 404);
  });

  it("serves /plugin-sandbox/ with SANDBOX_CSP and immutable Cache-Control through the host", async () => {
    const res = await send("/plugin-sandbox/", { headers: { "sec-fetch-mode": "navigate" } });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), SANDBOX_INDEX);
    assert.equal(res.headers.get("content-security-policy"), SANDBOX_CSP);
    assert.equal(res.headers.get("cache-control"), CACHE_IMMUTABLE);

    const versioned = await send("/plugin-sandbox/?v=deadbeef", {
      headers: { "sec-fetch-mode": "navigate" },
    });
    assert.equal(versioned.status, 200);
    assert.equal(versioned.headers.get("content-security-policy"), SANDBOX_CSP);
    assert.equal(versioned.headers.get("cache-control"), CACHE_IMMUTABLE);

    assert.equal((await send("/")).headers.get("content-security-policy"), CSP);
  });

  it("does not let static files shadow the BFF", async () => {
    mkdirSync(join(dir, "api"), { recursive: true });
    writeFileSync(join(dir, "api", "health"), "shadow");
    const res = await send("/api/health");
    assert.equal(res.headers.get("content-type"), "application/json");
  });
});

describe("createHost client address", () => {
  it("rate-limits access-code attempts by the socket peer, never a client-sent CF-Connecting-IP", async () => {
    const { parent, dir } = makeDist();
    try {
      const db = new FakeD1();
      const host = createHost({ distDir: dir, env: bffEnvFrom(codeEnv(), { STATE_DB: db }), entropy });
      const request = new Request(`${ORIGIN}/api/auth/code`, {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json", "cf-connecting-ip": "192.0.2.1" },
        body: JSON.stringify({ code: "wrong code value", remember: false }),
      });
      // srvx exposes the socket peer as `request.ip`.
      Object.defineProperty(request, "ip", { value: "198.51.100.4" });

      assert.equal((await host(request)).status, 401);
      assert.deepEqual([...db.authFailures.keys()].sort(), ["global", "ip:198.51.100.4"]);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("startServer boots code mode with STATE_DB_FILE and shares one peer bucket across forged CF-Connecting-IP headers", async () => {
    const { parent, dir } = makeDist();
    let codeServer;
    try {
      codeServer = await startServer({
        source: {
          ...codeEnv(),
          STATE_DB_FILE: join(parent, "state.db"),
          DIST_DIR: dir,
          PORT: "0",
          HOST: "127.0.0.1",
        },
        log: () => {},
        entropy,
      });
      for (let i = 1; i <= 5; i++) {
        const res = await fetch(new URL("/api/auth/code", codeServer.url), {
          method: "POST",
          headers: {
            origin: ORIGIN,
            "content-type": "application/json",
            "cf-connecting-ip": `192.0.2.${i}`,
          },
          body: JSON.stringify({ code: "wrong code value", remember: false }),
        });
        assert.equal(res.status, 401, `attempt ${i}`);
      }
      const blocked = await fetch(new URL("/api/auth/code", codeServer.url), {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
          "cf-connecting-ip": "192.0.2.99",
        },
        body: JSON.stringify({ code: "wrong code value", remember: false }),
      });
      assert.equal(blocked.status, 429);
      assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
    } finally {
      await codeServer?.close(true);
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe("createHost outbound fetch (#221)", () => {
  const hits = [];
  const { parent, dir } = makeDist();
  let s3;
  let endpoint;
  before(async () => {
    s3 = createServer((req, res) => {
      hits.push(req.url);
      res.setHeader("content-type", "application/xml");
      res.end("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>");
    });
    await new Promise((r) => s3.listen(0, "127.0.0.1", r));
    endpoint = `http://127.0.0.1:${s3.address().port}`;
  });
  after(async () => {
    s3.closeAllConnections();
    await new Promise((r) => s3.close(r));
    rmSync(parent, { recursive: true, force: true });
  });

  it("reaches an operator S3 endpoint on a private address", async () => {
    hits.length = 0;
    const host = createHost({
      distDir: dir,
      env: bffEnvFrom(s3Env({ S3_ENDPOINT: endpoint })),
      entropy,
    });
    const res = await host(
      new Request("http://host.test/api/folders/root/children", {
        headers: { cookie: await oidcCookieHeader({ email: EMAIL, rootFolderId: "root", iat: NOW, ep: 0 }) },
      }),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { nodes: [] });
    assert.equal(hits.length, 1);
    assert.match(hits[0], /^\/notes-bucket\/?\?/);
  });

  it("does not follow a redirect from the S3 endpoint", async () => {
    let followed = 0;
    const internal = createServer((_req, res) => {
      followed++;
      res.end("internal");
    });
    const store = createServer((_req, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${internal.address().port}/` });
      res.end();
    });
    await Promise.all([internal, store].map((s) => new Promise((r) => s.listen(0, "127.0.0.1", r))));
    try {
      const host = createHost({
        distDir: dir,
        env: bffEnvFrom(s3Env({ S3_ENDPOINT: `http://127.0.0.1:${store.address().port}` })),
        entropy,
      });
      const res = await host(
        new Request("http://host.test/api/folders/root/children", {
          headers: { cookie: await oidcCookieHeader({ email: EMAIL, rootFolderId: "root", iat: NOW, ep: 0 }) },
        }),
      );
      assert.equal(res.status, 502);
      assert.equal(followed, 0);
    } finally {
      for (const s of [internal, store]) {
        s.closeAllConnections();
        await new Promise((r) => s.close(r));
      }
    }
  });

  it("still refuses a link preview whose name resolves to the S3 address", async (t) => {
    const refusals = [];
    const onConnectError = ({ error }) => refusals.push(error.code);
    subscribe("undici:client:connectError", onConnectError);
    t.after(() => unsubscribe("undici:client:connectError", onConnectError));
    // `localhost.example` names the S3 server; the BFF's URL check passes it, the guard must not.
    hits.length = 0;
    const calls = [];
    const host = createHost({
      distDir: dir,
      env: bffEnvFrom(s3Env({ S3_ENDPOINT: endpoint })),
      entropy,
      resolve: (name, _options, callback) => {
        calls.push(name);
        callback(null, [{ address: "127.0.0.1", family: 4 }]);
      },
    });
    const cookie = await oidcCookieHeader({ email: EMAIL, rootFolderId: "root", iat: NOW, ep: 0 });
    for (const path of ["/api/link-preview", "/api/link-preview/image"]) {
      const res = await host(
        new Request(`http://host.test${path}?url=${encodeURIComponent("http://localhost.example/")}`, {
          headers: { cookie },
        }),
      );
      assert.equal(res.status, 502, path);
    }
    assert.deepEqual(calls, ["localhost.example", "localhost.example"]);
    // The guard refused, rather than nothing listening on the preview's port.
    assert.deepEqual(refusals, ["ERR_SSRF_BLOCKED", "ERR_SSRF_BLOCKED"]);
    assert.deepEqual(hits, []);
  });
});

describe(".env.docker.example", () => {
  const examplePath = resolve(dirname(fileURLToPath(import.meta.url)), "../.env.docker.example");
  const exampleEnv = () => {
    const env = {};
    for (const line of readFileSync(examplePath, "utf8").split(/\r?\n/)) {
      const match = /^([A-Z_]+)=(.*)$/.exec(line);
      if (match) env[match[1]] = match[2];
    }
    return env;
  };

  it("ships no usable COOKIE_KEYS, so a copy left unfilled answers 500 misconfigured", async () => {
    const env = exampleEnv();
    assert.equal(env.COOKIE_KEYS, "");
    const { parent, dir } = makeDist();
    try {
      const host = createHost({ distDir: dir, env: bffEnvFrom(env) });
      const res = await host(new Request("http://host.test/api/health"));
      assert.equal(res.status, 500);
      assert.match(await res.text(), /missing COOKIE_KEYS/);
      // createHost resolves distDir eagerly; settle that before removing it.
      await (await host(new Request("http://host.test/"))).arrayBuffer();
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe("withAccessLog", () => {
  it("logs method, path without query, status and duration", async () => {
    const lines = [];
    const handler = withAccessLog(async () => new Response(null, { status: 204 }), (l) => lines.push(l));
    await handler(new Request("http://host.test/api/auth/callback?code=SECRET&state=x"));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\S+Z GET \/api\/auth\/callback 204 \d+\.\dms$/);
    assert.doesNotMatch(lines[0], /SECRET/);
  });

  it("logs 500 when the handler throws", async () => {
    const lines = [];
    const handler = withAccessLog(async () => {
      throw new Error("boom");
    }, (l) => lines.push(l));
    await assert.rejects(handler(new Request("http://host.test/x")));
    assert.match(lines[0], / GET \/x 500 /);
  });
});

describe("startServer (srvx bridge)", () => {
  const { parent, dir } = makeDist();
  const logs = [];
  let server;
  let baseUrl;
  let cookie;
  const upstream = { cancelled: false, cancelledResolve: undefined };
  const cancelled = new Promise((r) => (upstream.cancelledResolve = r));

  const google = new FakeGoogle([
    on(
      "GET",
      "https://fake.test/drive/v2/files/doc-1",
      json(200, {
        etag: '"MTcwMDAwMDAwMDAwMA"',
        fileSize: String(5 * 1024 * 1024),
        mimeType: "text/markdown",
        labels: { trashed: false },
      }),
    ),
  ]);
  /** Drive's `alt=media` answer: one chunk, then nothing until it is cancelled. */
  const fetchUpstream = async (request) => {
    if (request.url.includes("alt=media")) {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(64 * 1024).fill(65));
          },
          cancel() {
            upstream.cancelled = true;
            upstream.cancelledResolve();
          },
        }),
        { status: 200 },
      );
    }
    return google.fetch(request);
  };

  before(async () => {
    cookie = await signedInCookie();
    server = await startServer({
      source: { ...testEnv(), DIST_DIR: dir, PORT: "0", HOST: "127.0.0.1" },
      log: (line) => logs.push(line),
      fetch: fetchUpstream,
      entropy,
      google: FAKE_GOOGLE,
    });
    baseUrl = server.url;
  });

  after(async () => {
    await server?.close(true);
    rmSync(parent, { recursive: true, force: true });
  });

  it("serves /api/health with security headers and writes an access log line", async () => {
    const res = await fetch(new URL("/api/health", baseUrl));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-security-policy"), CSP);
    await res.text();
    assert.ok(logs.some((l) => / GET \/api\/health 200 /.test(l)), logs.join("\n"));
  });

  it("passes Content-Length through, so the BFF 10 MB cap answers before reading the body", async () => {
    const { req, res } = await rawRequest(baseUrl, "/api/files/doc-1/content", {
      method: "PUT",
      headers: {
        cookie,
        origin: "https://notes.test",
        "if-match": '"MTcwMDAwMDAwMDAwMA"',
        "content-length": String(11 * 1024 * 1024),
      },
      body: "partial",
    });
    assert.equal(res.statusCode, 413);
    await readAll(res);
    req.destroy();
  });

  it("cancels the upstream Drive download when the client disconnects mid-stream", async () => {
    const { req, res } = await rawRequest(baseUrl, "/api/files/doc-1/content", { headers: { cookie } });
    assert.equal(res.statusCode, 200);
    await new Promise((r) => res.once("data", r));
    assert.equal(upstream.cancelled, false);
    req.destroy();
    const outcome = await Promise.race([
      cancelled.then(() => "cancelled"),
      new Promise((r) => setTimeout(() => r("timeout"), 3000)),
    ]);
    assert.equal(outcome, "cancelled");
  });
});
