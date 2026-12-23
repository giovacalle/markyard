import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createRawServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { createMockServer, loadFixture } from "./mock-api.mjs";
import { testEnv } from "../bff/test/support/harness.ts";
import { precompress } from "../host-node/precompress.mjs";
import { startServer } from "../host-node/server.mjs";
import {
  INITIAL_GZIP_BUDGET_BYTES,
  assertInitialPayloadBudget,
  extractInitialAssets,
  main,
  runHostMatrix,
  runMatrix,
  runSmoke,
} from "./smoke.mjs";

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, "..");
const defaultFixtureFile = resolve(testDir, "mock-api.fixture.json");
const rootPackageJson = resolve(repoRoot, "package.json");

function makeTempDist() {
  const parent = mkdtempSync(join(tmpdir(), "markyard-smoke-"));
  const dir = join(parent, "dist");
  mkdirSync(join(dir, "assets"), { recursive: true });
  mkdirSync(join(dir, "plugin-sandbox"), { recursive: true });
  writeFileSync(
    join(dir, "index.html"),
    '<!doctype html><html><head><script type="module" src="/assets/app-1.js"></script><link rel="stylesheet" href="/assets/app-1.css"></head><body>ok</body></html>',
  );
  writeFileSync(join(dir, "assets/app-1.js"), "console.log('ok');");
  writeFileSync(join(dir, "assets/app-1.css"), "body { margin: 0; }");
  writeFileSync(
    join(dir, "plugin-sandbox/index.html"),
    '<!doctype html><html><body><div id="plugin-root"></div><script src="/assets/plugin-sandbox-deadbeef.js"></script></body></html>',
  );
  writeFileSync(join(dir, "assets/plugin-sandbox-deadbeef.js"), "console.log('sandbox');");
  return { parent, dir };
}

function makeMemoryOut() {
  let text = "";
  return {
    out: {
      write(chunk) {
        text += String(chunk);
      },
    },
    text: () => text,
  };
}

describe("smoke runner", () => {
  const { parent, dir: distDir } = makeTempDist();
  const emptyDist = join(parent, "empty-dist");
  mkdirSync(emptyDist, { recursive: true });

  after(() => {
    rmSync(parent, { recursive: true, force: true });
  });

  it("t1: runs the full matrix against mock-api and stops the server on success", async () => {
    const capture = makeMemoryOut();
    const result = await runSmoke({
      build: async () => {},
      distDir,
      out: capture.out,
    });

    assert.equal(result.exitCode, 0, capture.text());
    assert.match(capture.text(), /ok payload-budget/);
    assert.match(result.baseUrl ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
    await assert.rejects(
      () => fetch(result.baseUrl),
      (err) => err?.cause?.code === "ECONNREFUSED" || err?.code === "ECONNREFUSED",
    );
  });

  it("t2: fails the matrix and names the broken step when a route returns 500", async () => {
    const defaultFixture = JSON.parse(readFileSync(defaultFixtureFile, "utf8"));
    const inner = createMockServer({
      distDir,
      fixture: loadFixture(defaultFixture),
    });
    const innerHandler = inner.listeners("request")[0];
    const wrapper = createRawServer((req, res) => {
      if (req.url === "/api/session") {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("boom");
        return;
      }
      innerHandler(req, res);
    });

    await new Promise((resolveListen, rejectListen) => {
      wrapper.once("error", rejectListen);
      wrapper.listen(0, "127.0.0.1", () => resolveListen());
    });
    const address = wrapper.address();
    assert.ok(address && typeof address === "object");
    const wrapperBaseUrl = `http://127.0.0.1:${address.port}`;
    const capture = makeMemoryOut();

    try {
      await assert.rejects(
        () => runMatrix(wrapperBaseUrl, { out: capture.out }),
        /\bsession\b/i,
      );
      assert.match(capture.text(), /FAIL session:/);
    } finally {
      await new Promise((done) => wrapper.close(() => done()));
    }
  });

  it("t3: stops the server and returns exitCode 1 when the matrix fails on a fixture without root notes", async () => {
    const noRootNoteFixture = join(parent, "no-root-note.json");
    writeFileSync(noRootNoteFixture, JSON.stringify({ files: { "notes/a.md": "x" } }));
    const capture = makeMemoryOut();

    const result = await runSmoke({
      build: async () => {},
      distDir,
      fixtureFile: noRootNoteFixture,
      out: capture.out,
    });

    assert.equal(result.exitCode, 1);
    assert.match(result.baseUrl ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.match(capture.text(), /FAIL children:/);
    await assert.rejects(
      () => fetch(result.baseUrl),
      (err) => err?.cause?.code === "ECONNREFUSED" || err?.code === "ECONNREFUSED",
    );
  });

  it("t4: returns non-zero exitCode with undefined baseUrl when build fails", async () => {
    const capture = makeMemoryOut();
    const result = await runSmoke({
      build: () => Promise.reject(new Error("boom")),
      out: capture.out,
    });

    assert.equal(result.exitCode, 1);
    assert.equal(result.baseUrl, undefined);
    assert.match(capture.text(), /boom/);
  });

  it("t4b: fails immediately with child stderr when mock-api exits before listening", async () => {
    const capture = makeMemoryOut();
    const startedAt = Date.now();
    const result = await runSmoke({
      build: async () => {},
      distDir: emptyDist,
      out: capture.out,
    });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(result.exitCode, 1);
    assert.equal(result.baseUrl, undefined);
    assert.ok(elapsedMs < 5000, `expected fast exit, took ${elapsedMs}ms`);
    assert.match(capture.text(), /pnpm build/);
  });

  it("t5: registers smoke and smoke.test.mjs in root package.json", () => {
    const pkg = JSON.parse(readFileSync(rootPackageJson, "utf8"));
    assert.equal(pkg.scripts.smoke, "node scripts/smoke.mjs");
    assert.match(pkg.scripts["test:scripts"], /(^| )scripts\/smoke\.test\.mjs( |$)/);
  });

  it("t6: runs the host matrix against the Node host", async () => {
    const hostDist = join(parent, "host-dist");
    mkdirSync(join(hostDist, "assets"), { recursive: true });
    mkdirSync(join(hostDist, "plugin-sandbox"), { recursive: true });
    writeFileSync(
      join(hostDist, "index.html"),
      '<!doctype html><html><head><script type="module" src="/assets/app-1.js"></script></head></html>',
    );
    writeFileSync(
      join(hostDist, "plugin-sandbox/index.html"),
      '<!doctype html><html><body><div id="plugin-root"></div><script src="/assets/plugin-sandbox-deadbeef.js"></script></body></html>',
    );
    writeFileSync(join(hostDist, "assets/app-1.js"), "console.log(1);\n".repeat(200));
    writeFileSync(join(hostDist, "assets/plugin-sandbox-deadbeef.js"), "console.log('sandbox')");
    writeFileSync(join(hostDist, "_headers"), "/*\n  X-Test: 1\n");
    const server = await startServer({
      source: { ...testEnv(), DIST_DIR: hostDist, PORT: "0", HOST: "127.0.0.1" },
      log: () => {},
    });
    const capture = makeMemoryOut();
    try {
      const url = server.url.replace(/\/$/, "");
      await assert.rejects(runHostMatrix(url, { out: makeMemoryOut().out, compressed: true }));
      await runHostMatrix(url, { out: capture.out });
      assert.match(capture.text(), /ok payload-budget/);
      assert.doesNotMatch(capture.text(), /compression/);
      assert.match(capture.text(), /ok sandbox/);
      assert.match(capture.text(), /ok traversal/);
      assert.doesNotMatch(capture.text(), /FAIL/);

      await precompress(hostDist);
      const compressed = makeMemoryOut();
      await runHostMatrix(url, { out: compressed.out, compressed: true });
      assert.match(compressed.text(), /ok compression/);
    } finally {
      await server.close(true);
    }
  });

  it("t7: main rejects a malformed --target with usage and exit code 2", async () => {
    const capture = makeMemoryOut();
    assert.equal(await main(["--target", "not-a-url"], capture.out), 2);
    assert.match(capture.text(), /usage:/);
  });

  it("t8: extractInitialAssets collects script, modulepreload, and stylesheet /assets/ entries", () => {
    const html = [
      '<!doctype html><html><head>',
      '<link rel="manifest" href="/manifest.webmanifest">',
      '<link rel="icon" href="/icons/icon.svg">',
      '<script data-src="/assets/ignored-1.js"></script>',
      '<script type="module" crossorigin src="/assets/index-aaa.js"></script>',
      '<link rel="modulepreload" crossorigin href="/assets/vendor-bbb.js">',
      '<link href="/assets/chunk-ccc.js" rel="modulepreload">',
      '<link rel="stylesheet" crossorigin href="/assets/index-ddd.css">',
      '<link rel="modulepreload" href="/assets/vendor-bbb.js">',
      "</head></html>",
    ].join("\n");

    assert.deepEqual(extractInitialAssets(html), [
      "/assets/index-aaa.js",
      "/assets/vendor-bbb.js",
      "/assets/chunk-ccc.js",
      "/assets/index-ddd.css",
    ]);
    assert.ok(Number.isInteger(INITIAL_GZIP_BUDGET_BYTES) && INITIAL_GZIP_BUDGET_BYTES > 0);
  });

  it("t9: fails payload-budget with actual bytes, budget bytes, and asset list when exceeded", async () => {
    const bloatedDist = join(parent, "bloated-dist");
    mkdirSync(join(bloatedDist, "assets"), { recursive: true });
    mkdirSync(join(bloatedDist, "plugin-sandbox"), { recursive: true });
    writeFileSync(
      join(bloatedDist, "index.html"),
      [
        "<!doctype html><html><head>",
        '<script type="module" src="/assets/main-1.js"></script>',
        '<link rel="modulepreload" href="/assets/chunk-2.js">',
        '<link rel="stylesheet" href="/assets/style-3.css">',
        "</head><body>ok</body></html>",
      ].join(""),
    );
    writeFileSync(join(bloatedDist, "assets/main-1.js"), randomBytes(2048).toString("base64"));
    writeFileSync(join(bloatedDist, "assets/chunk-2.js"), randomBytes(1024).toString("base64"));
    writeFileSync(join(bloatedDist, "assets/style-3.css"), "body { color: black; }");
    writeFileSync(
      join(bloatedDist, "plugin-sandbox/index.html"),
      '<!doctype html><html><body><script src="/assets/plugin-sandbox-deadbeef.js"></script></body></html>',
    );
    writeFileSync(join(bloatedDist, "assets/plugin-sandbox-deadbeef.js"), "console.log(1);");

    const defaultFixture = JSON.parse(readFileSync(defaultFixtureFile, "utf8"));
    const server = createMockServer({
      distDir: bloatedDist,
      fixture: loadFixture(defaultFixture),
    });
    await new Promise((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(0, "127.0.0.1", () => resolveListen());
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const capture = makeMemoryOut();

    try {
      await assert.rejects(
        () => runMatrix(baseUrl, { out: capture.out, budgetBytes: 512 }),
        (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /payload-budget/);
          assert.match(msg, /initial payload gzip size \d+ bytes exceeds budget 512 bytes/);
          assert.match(msg, /\/assets\/main-1\.js/);
          assert.match(msg, /\/assets\/chunk-2\.js/);
          assert.match(msg, /\/assets\/style-3\.css/);
          return true;
        },
      );
      assert.match(capture.text(), /FAIL payload-budget:/);
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(() => done()));
    }
  });

  it("t10: assertInitialPayloadBudget sums every asset at gzip level 9 and checks the exact boundary", async () => {
    const fixedDist = join(parent, "fixed-budget-dist");
    mkdirSync(join(fixedDist, "assets"), { recursive: true });
    const html = [
      "<!doctype html><html><head>",
      '<script type="module" src="/assets/entry-a.js"></script>',
      '<link rel="modulepreload" href="/assets/dep-b.js">',
      '<link rel="stylesheet" href="/assets/app-c.css">',
      "</head><body>ok</body></html>",
    ].join("");
    const entryBody = "export const alpha = 'deterministic-entry-payload-0123456789';\n";
    const depBody = "export const beta = 'deterministic-dependency-payload-abcdefghij';\n";
    const cssBody = ".markyard-preview { color: #171717; text-decoration: underline; }\n";
    writeFileSync(join(fixedDist, "index.html"), html);
    writeFileSync(join(fixedDist, "assets/entry-a.js"), entryBody);
    writeFileSync(join(fixedDist, "assets/dep-b.js"), depBody);
    writeFileSync(join(fixedDist, "assets/app-c.css"), cssBody);

    const expectedEntry = gzipSync(Buffer.from(entryBody), { level: 9 }).length;
    const expectedDep = gzipSync(Buffer.from(depBody), { level: 9 }).length;
    const expectedCss = gzipSync(Buffer.from(cssBody), { level: 9 }).length;
    const expectedTotal = expectedEntry + expectedDep + expectedCss;
    assert.ok(expectedTotal > Math.max(expectedEntry, expectedDep, expectedCss));

    const defaultFixture = JSON.parse(readFileSync(defaultFixtureFile, "utf8"));
    const server = createMockServer({
      distDir: fixedDist,
      fixture: loadFixture(defaultFixture),
    });
    await new Promise((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(0, "127.0.0.1", () => resolveListen());
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const exact = await assertInitialPayloadBudget(baseUrl, html, {
        budgetBytes: expectedTotal,
      });
      assert.equal(exact.totalBytes, expectedTotal);
      assert.deepEqual(exact.assets, [
        { path: "/assets/entry-a.js", gzipBytes: expectedEntry },
        { path: "/assets/dep-b.js", gzipBytes: expectedDep },
        { path: "/assets/app-c.css", gzipBytes: expectedCss },
      ]);

      await assert.rejects(
        () => assertInitialPayloadBudget(baseUrl, html, { budgetBytes: expectedTotal - 1 }),
        new RegExp(
          `initial payload gzip size ${expectedTotal} bytes exceeds budget ${expectedTotal - 1} bytes`,
        ),
      );
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(() => done()));
    }
  });
});
