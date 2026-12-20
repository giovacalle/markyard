import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import axeCore from "axe-core";
import { chromium } from "playwright";

import { createMockServer, loadFixture } from "./mock-api.mjs";

const execFileAsync = promisify(execFile);

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const distDir = resolve(repoRoot, "web/dist");
const fixtureFile = resolve(scriptDir, "mock-api.fixture.json");

const EXPECTED_IMAGES_NOTE_PATH = "Notes/Images.md";
const EXPECTED_IMAGES_FILE_ID = "fixture-7";

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function loadDefaultFixture() {
  const raw = JSON.parse(readFileSync(fixtureFile, "utf8"));
  return loadFixture(raw);
}

function resolveFixturePathId(fixture, relativePath) {
  let currentId = fixture.rootId;
  for (const segment of relativePath.split("/")) {
    const children = fixture.childrenByParent.get(currentId);
    const nextId = children?.get(segment);
    if (nextId === undefined) {
      return undefined;
    }
    currentId = nextId;
  }
  return currentId;
}

async function startMockServer() {
  const indexPath = resolve(distDir, "index.html");
  assert.ok(
    existsSync(indexPath),
    `Missing ${indexPath}. Run "pnpm build" before running pnpm smoke:csp.`,
  );

  const fixture = loadDefaultFixture();
  const imagesFileId = resolveFixturePathId(fixture, EXPECTED_IMAGES_NOTE_PATH);
  assert.equal(
    imagesFileId,
    EXPECTED_IMAGES_FILE_ID,
    `Expected ${EXPECTED_IMAGES_NOTE_PATH} to resolve to ${EXPECTED_IMAGES_FILE_ID}, got ${String(imagesFileId)}`,
  );

  const server = createMockServer({ distDir, fixture });
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });

  const address = server.address();
  assert.ok(address && typeof address === "object");

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    fixture,
    imagesFileId,
    close: async () => {
      server.closeAllConnections();
      await new Promise((done) => server.close(() => done()));
    },
  };
}

async function fetchCspReports(baseUrl) {
  const response = await fetch(`${baseUrl}/__mock/csp-reports`);
  assert.equal(response.status, 200, "GET /__mock/csp-reports should return 200");
  return response.json();
}

async function pollUntil(fn, { timeoutMs = 5000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastValue;
  while (Date.now() < deadline) {
    lastValue = await fn();
    if (lastValue) {
      return lastValue;
    }
    await new Promise((done) => setTimeout(done, intervalMs));
  }
  return lastValue;
}

async function assertNoOrphanPlaywrightProcesses() {
  const deadline = Date.now() + 5000;
  let lastOutput = "";
  while (Date.now() < deadline) {
    try {
      const { stdout } = await execFileAsync("pgrep", ["-f", "[m]s-playwright"]);
      lastOutput = stdout.trim();
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && err.code === 1) {
        return;
      }
      throw err;
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.fail(`Orphaned ms-playwright process(es) still running:\n${lastOutput}`);
}

async function withMockBrowser(run) {
  const server = await startMockServer();
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();
    const page = await context.newPage();
    return await run({ server, page });
  } finally {
    try {
      await browser?.close();
    } finally {
      await server.close();
    }
  }
}

const AXE_TARGETS = [
  ['[data-slot="sidebar-search"]'],
  ['nav[aria-label="Files"] > div:first-child'],
  ['[data-slot="sidebar-account"]'],
];
const AXE_RULES = ["color-contrast", "label-content-name-mismatch"];

function describeAxeResults(results) {
  return results
    .flatMap((rule) =>
      rule.nodes.map(
        (node) => `${rule.id} ${JSON.stringify(node.target)}: ${node.failureSummary ?? ""}`,
      ),
    )
    .join("\n");
}

describe("CSP end-to-end check against the built app", () => {
  after(async () => {
    await assertNoOrphanPlaywrightProcesses();
  });

  it("reports a CSP violation when an inline style is injected at runtime (negative control)", async () => {
    await withMockBrowser(async ({ server, page }) => {
      await page.goto(`${server.baseUrl}/?file=${server.imagesFileId}`, {
        waitUntil: "domcontentloaded",
      });
      await page.getByRole("region", { name: "Preview" }).waitFor({ state: "visible" });

      await page.evaluate(() => {
        document.body.setAttribute("style", "color: red");
      });

      const reports = await pollUntil(async () => {
        const current = await fetchCspReports(server.baseUrl);
        return Array.isArray(current) && current.length > 0 ? current : null;
      });

      assert.ok(
        Array.isArray(reports) && reports.length > 0,
        "Expected at least one CSP report after injecting a runtime inline style",
      );
    });
  });

  it("sidebar search, Files label and Account trigger pass axe color-contrast and label-content-name-mismatch", async () => {
    await withMockBrowser(async ({ server, page }) => {
      await page.goto(`${server.baseUrl}/?file=${server.imagesFileId}`, {
        waitUntil: "domcontentloaded",
      });
      await page
        .getByRole("region", { name: "Account" })
        .getByRole("button")
        .first()
        .waitFor({ state: "visible" });
      await page
        .locator('nav[aria-label="Files"]')
        .getByText("Files", { exact: true })
        .waitFor({ state: "visible" });

      await page.evaluate(axeCore.source);
      const results = await page.evaluate(
        ([include, rules]) =>
          window.axe.run({ include }, { runOnly: { type: "rule", values: rules } }),
        [AXE_TARGETS, AXE_RULES],
      );

      assert.deepEqual(
        results.violations.map((rule) => rule.id),
        [],
        `Expected zero axe violations, got:\n${describeAxeResults(results.violations)}`,
      );

      // A contrast check that ends up "incomplete" must not hide a regression.
      const contrastPasses = (
        results.passes.find((rule) => rule.id === "color-contrast")?.nodes ?? []
      ).map((node) => node.html);
      assert.ok(
        contrastPasses.some((html) => html.startsWith("<kbd")),
        `Expected the search shortcut <kbd> among color-contrast passes, got: ${JSON.stringify(contrastPasses)}`,
      );
      assert.ok(
        contrastPasses.some((html) => html.startsWith("<span") && html.includes(">Files<")),
        `Expected the "Files" label among color-contrast passes, got: ${JSON.stringify(contrastPasses)}`,
      );
    });
  });

  it("loads Notes/Images.md and exercises Preview, Editor, Account, and Settings -> Vault with zero CSP violations", async () => {
    await withMockBrowser(async ({ server, page }) => {
      await page.addInitScript(() => {
        const violations = [];
        window.__cspViolations = violations;
        document.addEventListener("securitypolicyviolation", (event) => {
          violations.push({
            violatedDirective: event.violatedDirective,
            effectiveDirective: event.effectiveDirective,
            blockedURI: event.blockedURI,
            sourceFile: event.sourceFile,
            lineNumber: event.lineNumber,
            disposition: event.disposition,
          });
        });
      });

      const consoleErrors = [];
      const pageErrors = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          consoleErrors.push({ text: msg.text(), url: msg.location()?.url ?? "" });
        }
      });
      page.on("pageerror", (err) => {
        pageErrors.push(err.message);
      });

      await page.goto(`${server.baseUrl}/?file=${server.imagesFileId}`, {
        waitUntil: "domcontentloaded",
      });

      // 1. Preview region
      const preview = page.getByRole("region", { name: "Preview" });
      await preview.waitFor({ state: "visible" });
      const heading = preview.getByRole("heading", { name: "Relative Attachment References" });
      await heading.waitFor({ state: "visible" });
      await page.waitForFunction(() => {
        const imgs = Array.from(document.querySelectorAll("img"));
        return imgs.length >= 6 && imgs.every((img) => img.complete && img.naturalWidth > 0);
      });

      // 2. Editor region (click non-interactive text in Preview to enter Editor)
      await heading.click();
      const editor = page.getByRole("region", { name: "Editor" });
      await editor.waitFor({ state: "visible" });
      await editor.locator(".cm-content").waitFor({ state: "visible" });

      // 3. Account popover
      const accountSection = page.getByRole("region", { name: "Account" });
      await accountSection
        .getByRole("button", { name: new RegExp(escapeRegExp(server.fixture.session.email)) })
        .click();
      const settingsButton = page.getByRole("button", { name: "Settings" });
      await settingsButton.waitFor({ state: "visible" });

      // 4. Settings -> Vault tab
      await settingsButton.click();
      const settingsDialog = page.getByRole("dialog", { name: "Settings" });
      await settingsDialog.waitFor({ state: "visible" });
      await settingsDialog.getByRole("tab", { name: "Vault" }).click();
      await settingsDialog
        .getByRole("combobox", { name: "Attachments folder" })
        .waitFor({ state: "visible" });

      // Let async browser CSP reports settle before reading the server log.
      await page.evaluate(
        () =>
          new Promise((done) => {
            requestAnimationFrame(() => setTimeout(done, 300));
          }),
      );

      const cspViolations = await page.evaluate(() => window.__cspViolations ?? []);
      const reports = await fetchCspReports(server.baseUrl);

      assert.deepEqual(
        reports,
        [],
        `Expected GET /__mock/csp-reports to be empty, got: ${JSON.stringify(reports)}`,
      );
      assert.deepEqual(
        cspViolations,
        [],
        `Expected zero securitypolicyviolation events, got: ${JSON.stringify(cspViolations)}`,
      );
      assert.deepEqual(
        pageErrors,
        [],
        `Expected zero uncaught page errors, got: ${JSON.stringify(pageErrors)}`,
      );
      assert.deepEqual(
        consoleErrors,
        [],
        `Expected zero console errors, got: ${JSON.stringify(consoleErrors)}`,
      );
    });
  });
});
