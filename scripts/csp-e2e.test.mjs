import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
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

function loadDefaultFixture(extraFiles = {}) {
  const raw = JSON.parse(readFileSync(fixtureFile, "utf8"));
  return loadFixture({
    ...raw,
    files: {
      ...raw.files,
      ...extraFiles,
    },
  });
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

async function startMockServer({ extraFiles } = {}) {
  const indexPath = resolve(distDir, "index.html");
  assert.ok(
    existsSync(indexPath),
    `Missing ${indexPath}. Run "pnpm build" before running pnpm smoke:csp.`,
  );

  const fixture = loadDefaultFixture(extraFiles);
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

/** Shared by every test; each one gets its own context, so no storage or service worker leaks. */
let browser;

async function withMockBrowser(run, { extraFiles, contextOptions } = {}) {
  const server = await startMockServer({ extraFiles });
  let context;
  try {
    context = await browser.newContext(contextOptions);
    const page = await context.newPage();
    return await run({ server, page });
  } finally {
    try {
      await context?.close();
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

const WCAG_AA_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

async function lockViaPalette(page) {
  await page.keyboard.press("ControlOrMeta+k");
  const dialog = page.getByRole("dialog", { name: /command palette/i });
  await dialog.waitFor({ state: "visible" });
  await dialog.getByRole("combobox").fill(">lock");
  await dialog.getByRole("option", { name: /^Lock note$/ }).click();
  await dialog.waitFor({ state: "hidden" });
}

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
  before(async () => {
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser?.close();
    await assertNoOrphanPlaywrightProcesses();
  });

  it("reports a CSP violation when an inline style is injected at runtime (negative control)", async () => {
    await withMockBrowser(async ({ server, page }) => {
      await page.goto(`${server.baseUrl}/?file=${server.imagesFileId}`, {
        waitUntil: "domcontentloaded",
      });
      await page.getByRole("region", { name: "Editor" }).waitFor({ state: "visible" });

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

  it("a note with an inline wikilink in the editor has zero serious or critical axe violations", async () => {
    await withMockBrowser(async ({ server, page }) => {
      const welcomeFileId = resolveFixturePathId(server.fixture, "Welcome.md");
      assert.ok(welcomeFileId, "Expected Welcome.md in mock fixture");

      await page.goto(`${server.baseUrl}/?file=${welcomeFileId}`, {
        waitUntil: "domcontentloaded",
      });
      // Playwright pierces the editor's open shadow root, where the wikilink renders.
      await page
        .locator('[data-testid="editor-host"] .wikilink')
        .first()
        .waitFor({ state: "visible" });
      await page.evaluate(axeCore.source);

      for (const colorScheme of ["light", "dark"]) {
        await page.emulateMedia({ colorScheme });
        await page.waitForFunction(
          (expectDark) => document.documentElement.classList.contains("dark") === expectDark,
          colorScheme === "dark",
        );

        const results = await page.evaluate(() =>
          window.axe.run({ include: [['[data-testid="editor-host"]']] }),
        );
        const severe = results.violations.filter(
          (rule) => rule.impact === "serious" || rule.impact === "critical",
        );
        assert.deepEqual(
          severe.map((rule) => rule.id),
          [],
          `Expected zero serious or critical axe violations in the editor (${colorScheme}), got:\n${describeAxeResults(severe)}`,
        );
      }
    });
  });

  it("loads Notes/Images.md and exercises the Editor, Account, and Settings -> Vault with zero CSP violations", async () => {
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

      // The editor draws only the lines near the visible area: keep the whole note in it.
      await page.setViewportSize({ width: 1280, height: 1600 });
      await page.goto(`${server.baseUrl}/?file=${server.imagesFileId}`, {
        waitUntil: "domcontentloaded",
      });

      // 1. Editor region with its image previews (inside the editor's shadow root)
      const editor = page.getByRole("region", { name: "Editor" });
      await editor.waitFor({ state: "visible" });
      await editor.locator(".cm-content").waitFor({ state: "visible" });
      await editor.getByText("Relative Attachment References").first().waitFor({ state: "visible" });
      await page.waitForFunction(() => {
        const root = document.querySelector('[data-testid="editor-host"]')?.shadowRoot;
        const imgs = Array.from(root?.querySelectorAll("img[src]") ?? []);
        return imgs.length >= 6 && imgs.every((img) => img.complete && img.naturalWidth > 0);
      });

      // 2. Account popover
      const accountSection = page.getByRole("region", { name: "Account" });
      await accountSection
        .getByRole("button", { name: new RegExp(escapeRegExp(server.fixture.session.email)) })
        .click();
      const settingsButton = page.getByRole("button", { name: "Settings" });
      await settingsButton.waitFor({ state: "visible" });

      // 3. Settings -> Vault tab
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

  it("approves a user plugin, serves the versioned sandbox URL, and renders it after going offline and reloading", async () => {
    const extraFiles = {
      "_plugins/tally.md": [
        "---",
        "name: Tally",
        "kind: fence",
        "language: tally",
        "---",
        "",
        "```js",
        "export default function render(root, { source }) {",
        '  const span = document.createElement("span");',
        '  span.id = "n";',
        "  span.textContent = source.trim();",
        "  root.replaceChildren(span);",
        "}",
        "```",
        "",
      ].join("\n"),
      "Plugins.md": ["# Plugins", "", "```tally", "3", "```", ""].join("\n"),
    };

    await withMockBrowser(
      async ({ server, page }) => {
        const sandboxRes = await fetch(`${server.baseUrl}/plugin-sandbox/`);
        assert.equal(sandboxRes.status, 200);
        const sandboxHtml = await sandboxRes.text();
        const runtimeMatch = sandboxHtml.match(
          /<script\s+src="\/assets\/plugin-sandbox-([0-9a-f]+)\.js"\s*><\/script>/,
        );
        assert.ok(runtimeMatch, `Expected plugin-sandbox runtime hash in HTML: ${sandboxHtml}`);
        const expectedSrc = `/plugin-sandbox/?v=${runtimeMatch[1]}`;

        const pluginsFileId = resolveFixturePathId(server.fixture, "Plugins.md");
        assert.ok(pluginsFileId, "Expected Plugins.md in mock fixture");

        await page.goto(`${server.baseUrl}/?file=${pluginsFileId}`, {
          waitUntil: "domcontentloaded",
        });
        await page.getByRole("region", { name: "Editor" }).waitFor({ state: "visible" });

        // Open Settings -> Plugins and approve Tally through the UI.
        const accountSection = page.getByRole("region", { name: "Account" });
        await accountSection
          .getByRole("button", { name: new RegExp(escapeRegExp(server.fixture.session.email)) })
          .click();
        await page.getByRole("button", { name: "Settings", exact: true }).click();

        const settingsDialog = page.getByRole("dialog", { name: "Settings" });
        await settingsDialog.waitFor({ state: "visible" });
        await settingsDialog.getByRole("tab", { name: "Plugins" }).click();
        await settingsDialog.getByRole("switch", { name: "Approve Tally" }).click();

        const confirmDialog = page.getByRole("alertdialog");
        await confirmDialog.waitFor({ state: "visible" });
        await confirmDialog.getByRole("button", { name: "Approve", exact: true }).click();
        await confirmDialog.waitFor({ state: "hidden" });

        await settingsDialog.getByRole("button", { name: "Close" }).click();
        await settingsDialog.waitFor({ state: "hidden" });

        const assertPluginRendered = async () => {
          const frame = page.locator("iframe.user-plugin-frame:not([hidden])");
          await frame.waitFor({ state: "visible" });
          assert.equal(await frame.getAttribute("src"), expectedSrc);
          const output = page.frameLocator("iframe.user-plugin-frame").locator("#n");
          await output.waitFor({ state: "visible" });
          assert.equal(await output.textContent(), "3");
          assert.equal(await page.locator(".fence-plugin-error").count(), 0);
          assert.equal(await page.locator('.user-plugin-block [role="note"]').count(), 0);
        };

        await assertPluginRendered();

        // Wait for the service worker to be ready and controlling after an online reload.
        await page.evaluate(() => navigator.serviceWorker.ready);
        await page.reload({ waitUntil: "domcontentloaded" });
        await assertPluginRendered();

        // Go offline and reload: the sandbox renders from the immutable HTTP cache.
        await page.context().setOffline(true);
        await page.reload({ waitUntil: "domcontentloaded" });
        assert.equal(await page.evaluate(() => navigator.onLine), false);
        await assertPluginRendered();

        // The lazily loaded views open offline too (`sw.test.ts` checks that they are precached).
        await page.getByRole("button", { name: "Tasks", exact: true }).click();
        await page.getByRole("region", { name: "Tasks" }).waitFor({ state: "visible" });
        await accountSection
          .getByRole("button", { name: new RegExp(escapeRegExp(server.fixture.session.email)) })
          .click();
        await page.getByRole("button", { name: "Settings", exact: true }).click();
        await settingsDialog.waitFor({ state: "visible" });

        const reports = await fetchCspReports(server.baseUrl);
        assert.deepEqual(
          reports,
          [],
          `Expected zero CSP reports, got: ${JSON.stringify(reports)}`,
        );
      },
      { extraFiles },
    );
  });

  it("returns the focus to the opener of a dialog whose chunk was slow", async () => {
    await withMockBrowser(
      async ({ server, page }) => {
        let release;
        const released = new Promise((resolveRelease) => {
          release = resolveRelease;
        });
        await page.route(/\/assets\/SettingsDialog-/, async (route) => {
          await released;
          await route.continue();
        });
        await page.goto(server.baseUrl);

        const account = page
          .locator('[data-slot="sidebar-account"]')
          .getByRole("button", { name: new RegExp(escapeRegExp(server.fixture.session.email)) });
        await account.click();
        await page.getByRole("button", { name: "Settings", exact: true }).click();
        await page
          .getByRole("dialog", { name: "Loading settings…" })
          .waitFor({ state: "visible" });

        release();
        const settings = page.getByRole("dialog", { name: "Settings", exact: true });
        await settings.waitFor({ state: "visible" });
        await settings.getByRole("button", { name: "Close" }).click();
        await settings.waitFor({ state: "hidden" });
        await page.waitForFunction(
          (element) => element === document.activeElement,
          await account.elementHandle(),
          { timeout: 5000 },
        );
      },
      // The service worker would serve the chunk from its precache, past the delay.
      { contextOptions: { serviceWorkers: "block" } },
    );
  });

  it("renders a Mermaid diagram live inside the editor shadow root with zero CSP violations", async () => {
    const extraFiles = {
      "Diagram.md": [
        "# Diagram",
        "",
        "```mermaid",
        "graph TD",
        "  A-->B",
        "```",
        "",
        "After",
        "",
      ].join("\n"),
    };

    await withMockBrowser(
      async ({ server, page }) => {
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

        const diagramFileId = resolveFixturePathId(server.fixture, "Diagram.md");
        assert.ok(diagramFileId, "Expected Diagram.md in mock fixture");

        await page.goto(`${server.baseUrl}/?file=${diagramFileId}`, {
          waitUntil: "domcontentloaded",
        });

        // The note opens in the editor with the cursor at the top, outside the mermaid fence.
        const editor = page.getByRole("region", { name: "Editor" });
        await editor.waitFor({ state: "visible" });

        // Playwright pierces open shadow roots, so .cm-mermaid-widget and its nested SVG are reachable.
        const collapsedSvg = editor.locator(
          ".cm-mermaid-widget:not(.cm-mermaid-widget-live) .mermaid-diagram svg",
        );
        await collapsedSvg.waitFor({ state: "visible" });

        // Unfold via the Edit button to verify live preview mode as well.
        await editor.getByRole("button", { name: "Edit mermaid" }).click();
        const liveSvg = editor.locator(".cm-mermaid-widget-live .mermaid-diagram svg");
        await liveSvg.waitFor({ state: "visible" });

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
          `Expected zero CSP reports, got: ${JSON.stringify(reports)}`,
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
      },
      { extraFiles },
    );
  });

  it("renders and interacts with Kanban boards inside the editor shadow root with zero CSP violations", async () => {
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

      const kanbanFileId = resolveFixturePathId(server.fixture, "Kanban.md");
      assert.ok(kanbanFileId, "Expected Kanban.md in mock fixture");

      await page.goto(`${server.baseUrl}/?file=${kanbanFileId}`, {
        waitUntil: "domcontentloaded",
      });

      // The note opens in the editor with the cursor at the top, outside the kanban fences.
      const editor = page.getByRole("region", { name: "Editor" });
      await editor.waitFor({ state: "visible" });

      const board = editor.getByRole("region", { name: "Kanban board", exact: true });
      await board.waitFor({ state: "visible" });
      await editor.getByRole("region", { name: "Kanban board 2", exact: true }).waitFor({
        state: "visible",
      });
      await editor.locator(".cm-kanban-widget .kanban-error").waitFor({ state: "visible" });

      // Drag a card across columns inside the editor shadow root (exercises composedPath + CSSOM drag vars).
      const card = board.locator("li.kanban-card", { hasText: "Draft the release notes" });
      const doingColumn = board.locator('[data-kanban-column="1"]');
      const cardBox = await card.boundingBox();
      const colBox = await doingColumn.boundingBox();
      assert.ok(cardBox && colBox, "Expected visible bounding boxes for card and column");

      await page.mouse.move(cardBox.x + cardBox.width / 2, cardBox.y + cardBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(colBox.x + colBox.width / 2, colBox.y + colBox.height - 12, {
        steps: 6,
      });
      await page.mouse.up();

      await doingColumn
        .locator("li.kanban-card", { hasText: "Draft the release notes" })
        .waitFor({ state: "visible" });
      // Dragging must not unfold the collapsed board into live mode.
      assert.equal(await editor.locator(".cm-kanban-widget-live").count(), 0);

      // Move the card to Done via its actions menu inside the shadow root.
      await doingColumn
        .getByRole("button", { name: /Actions for Draft the release notes/ })
        .click();
      const doneItem = editor.getByRole("menuitem", { name: "Done", exact: true });
      await doneItem.waitFor({ state: "visible" });
      await doneItem.click();

      const doneColumn = board.locator('[data-kanban-column="2"]');
      await doneColumn
        .locator("li.kanban-card", { hasText: "Draft the release notes" })
        .waitFor({ state: "visible" });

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
        `Expected zero CSP reports, got: ${JSON.stringify(reports)}`,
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

  it("renders and interacts with an approved user plugin inside the editor shadow root with zero CSP violations", async () => {
    const extraFiles = {
      "_plugins/tally.md": [
        "---",
        "name: Tally",
        "kind: fence",
        "language: tally",
        "capabilities:",
        "  - source",
        "  - rewrite-own-fence",
        "---",
        "",
        "```js",
        "export default function render(root, { source, propose }) {",
        "  const count = Number.parseInt(source.trim(), 10) || 0;",
        '  const wrap = document.createElement("div");',
        '  const span = document.createElement("span");',
        '  span.id = "n";',
        "  span.textContent = String(count);",
        '  const btn = document.createElement("button");',
        '  btn.id = "inc";',
        '  btn.type = "button";',
        '  btn.textContent = "+";',
        '  btn.addEventListener("click", () => propose(`${count + 1}\\n`));',
        "  wrap.append(span, btn);",
        "  root.replaceChildren(wrap);",
        "}",
        "```",
        "",
      ].join("\n"),
      "Plugins.md": ["# Plugins", "", "```tally", "3", "```", "", "After", ""].join("\n"),
    };

    await withMockBrowser(
      async ({ server, page }) => {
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

        const pluginsFileId = resolveFixturePathId(server.fixture, "Plugins.md");
        assert.ok(pluginsFileId, "Expected Plugins.md in mock fixture");

        await page.goto(`${server.baseUrl}/?file=${pluginsFileId}`, {
          waitUntil: "domcontentloaded",
        });

        // The note opens in the editor with the cursor at the top, outside the tally fence.
        const editor = page.getByRole("region", { name: "Editor" });
        await editor.waitFor({ state: "visible" });

        const notice = editor.locator(".cm-tally-widget .user-plugin-approval-notice");
        await notice.waitFor({ state: "visible" });
        assert.match(await notice.textContent(), /Plugin Tally needs approval\./);
        assert.equal(await editor.locator("iframe.user-plugin-frame").count(), 0);

        // Open Settings -> Plugins directly from the in-editor approval notice and approve Tally.
        await editor.getByRole("button", { name: "Open Plugins settings" }).click();
        const settingsDialog = page.getByRole("dialog", { name: "Settings" });
        await settingsDialog.waitFor({ state: "visible" });
        await settingsDialog.getByRole("switch", { name: "Approve Tally" }).click();

        const confirmDialog = page.getByRole("alertdialog");
        await confirmDialog.waitFor({ state: "visible" });
        await confirmDialog.getByRole("button", { name: "Approve", exact: true }).click();
        await confirmDialog.waitFor({ state: "hidden" });

        await settingsDialog.getByRole("button", { name: "Close" }).click();
        await settingsDialog.waitFor({ state: "hidden" });

        // The collapsed editor widget swaps to the live sandbox iframe inside the shadow root.
        const collapsedFrame = editor.locator(
          ".cm-tally-widget:not(.cm-tally-widget-live) iframe.user-plugin-frame:not([hidden])",
        );
        await collapsedFrame.waitFor({ state: "visible" });

        const frameContent = editor.frameLocator("iframe.user-plugin-frame");
        await frameContent.locator("#n").waitFor({ state: "visible" });
        assert.equal(await frameContent.locator("#n").textContent(), "3");

        // Trigger a rewrite-own-fence proposal from inside the iframe and verify it updates in place.
        await frameContent.locator("#inc").click();
        await frameContent.locator("#n", { hasText: "4" }).waitFor({ state: "visible" });

        // Unfold via Edit to verify live mode also renders the iframe with zero CSP violations.
        await editor.getByRole("button", { name: "Edit tally" }).click();
        const liveFrame = editor.locator(
          ".cm-tally-widget-live iframe.user-plugin-frame:not([hidden])",
        );
        await liveFrame.waitFor({ state: "visible" });
        await editor
          .frameLocator(".cm-tally-widget-live iframe.user-plugin-frame")
          .locator("#n", { hasText: "4" })
          .waitFor({ state: "visible" });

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
          `Expected zero CSP reports, got: ${JSON.stringify(reports)}`,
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
      },
      { extraFiles },
    );
  });

  it("editor and file tree meet WCAG 2.2 AA in axe, light and dark, unlocked and locked", async () => {
    const note = [
      "# Axe **note**",
      "",
      "- A bullet",
      "- [ ] Fix user_id",
      "",
      "```yaml",
      "# a comment",
      "key: value",
      "```",
      "",
      "```kanban",
      "## Todo",
      "- One",
      "```",
      "",
    ].join("\n");
    await withMockBrowser(
      async ({ server, page }) => {
        const fileId = resolveFixturePathId(server.fixture, "Axe.md");
        await page.goto(`${server.baseUrl}/?file=${fileId}`, { waitUntil: "domcontentloaded" });
        const editor = page.locator('[data-testid="editor-host"]');
        await editor.getByRole("button", { name: "Actions for One" }).waitFor({ state: "visible" });
        await page.evaluate(axeCore.source);

        for (const locked of [false, true]) {
          if (locked) {
            await lockViaPalette(page);
            await editor.locator('.cm-content[contenteditable="false"]').waitFor();
          }
          assert.equal(
            await editor.getByRole("button", { name: "Edit kanban" }).count(),
            locked ? 0 : 1,
          );
          for (const colorScheme of ["light", "dark"]) {
            await page.emulateMedia({ colorScheme });
            await page.waitForFunction(
              (expectDark) => document.documentElement.classList.contains("dark") === expectDark,
              colorScheme === "dark",
            );
            // Buttons fade between schemes, and axe would measure a colour halfway.
            await editor.evaluate((host) =>
              Promise.allSettled(
                [document, host.shadowRoot ?? document]
                  .flatMap((root) => root.getAnimations())
                  .filter((animation) => animation instanceof CSSTransition)
                  .map((animation) => animation.finished),
              ),
            );
            const results = await page.evaluate(
              (tags) =>
                window.axe.run(
                  { include: [['[data-testid="editor-host"]'], ['nav[aria-label="Files"]']] },
                  // `target-size` is off by default, even when its tag is asked for.
                  {
                    runOnly: { type: "tag", values: tags },
                    rules: { "target-size": { enabled: true } },
                  },
                ),
              WCAG_AA_TAGS,
            );
            assert.deepEqual(
              results.violations.map((rule) => rule.id),
              [],
              `Expected zero axe violations (${colorScheme}, locked: ${locked}), got:\n${describeAxeResults(results.violations)}`,
            );
            const measured = results.passes.find((rule) => rule.id === "target-size")?.nodes ?? [];
            assert.ok(
              measured.some((node) => node.html.includes("cm-md-codeblock-copy")),
              "Expected target-size to measure the code block Copy button",
            );
          }
        }

        // The spacing exception lets axe pass a small target, so measure the ones we size.
        for (const target of [
          editor.locator(".cm-md-codeblock-copy"),
          editor.locator(".kanban-card-actions"),
          page.getByRole("button", { name: "Actions for Axe.md" }),
        ]) {
          const box = await target.boundingBox();
          assert.ok(
            box && box.width >= 24 && box.height >= 24,
            `Expected a 24px target for ${target}, got ${JSON.stringify(box)}`,
          );
        }
      },
      { extraFiles: { "Axe.md": note } },
    );
  });

  it("a locked note shows a focus outline for the keyboard but not for a mouse click", async () => {
    const note = "# Locked\n\nPlain words.\n\n| Name |\n| --- |\n| Cell |\n\n```js\nlet a;\n```\n";
    await withMockBrowser(
      async ({ server, page }) => {
        const fileId = resolveFixturePathId(server.fixture, "Locked.md");
        await page.goto(`${server.baseUrl}/?file=${fileId}`, { waitUntil: "domcontentloaded" });
        const editor = page.getByRole("region", { name: "Editor" });
        await editor.locator('.cm-content[contenteditable="true"]').waitFor({ state: "visible" });
        await lockViaPalette(page);
        const content = editor.locator('.cm-content[contenteditable="false"]');
        await content.waitFor({ state: "visible" });
        const outline = () =>
          content.evaluate((el) =>
            el.matches(":focus") ? getComputedStyle(el).outlineStyle : "unfocused",
          );
        const tabIntoContent = async () => {
          await page.getByRole("button", { name: "Read-only: Unlock note" }).focus();
          for (let i = 0; i < 20 && (await outline()) === "unfocused"; i++) {
            await page.keyboard.press("Tab");
          }
        };

        const clickMargin = async () => {
          const box = await content.boundingBox();
          await page.mouse.click(box.x - 20, box.y + 40);
        };
        for (const [target, click] of [
          ["text", () => content.getByText("Plain words.").click()],
          ["a table cell", () => content.getByRole("cell", { name: "Cell" }).click()],
          ["the margin", clickMargin],
        ]) {
          await content.evaluate((el) => el.blur());
          await click();
          await page.waitForFunction(
            () =>
              document
                .querySelector('[data-testid="editor-host"]')
                ?.shadowRoot?.activeElement?.classList.contains("cm-content") === true,
          );
          assert.equal(await outline(), "none", `after clicking ${target}`);
          await click();
          assert.equal(await outline(), "none", `after clicking ${target} again`);
          await tabIntoContent();
          assert.equal(await outline(), "solid", `keyboard focus after clicking ${target}`);
        }

        // Keys pressed inside a plugin's iframe never reach the page, so no keydown is seen here.
        await content.getByText("Plain words.").click();
        await content.evaluate((el) => {
          el.blur();
          el.focus();
        });
        assert.equal(await outline(), "solid", "focus returning without a press or a key");

        // A press that leaves the focus elsewhere must not hide the next keyboard outline.
        await content.evaluate((el) => el.blur());
        await editor.locator(".cm-md-codeblock-copy").click();
        await tabIntoContent();
        assert.equal(await outline(), "solid", "keyboard focus after pressing Copy");
      },
      { extraFiles: { "Locked.md": note } },
    );
  });

  it("unlocking a read-only note from the header pill by keyboard keeps focus in the editor", async () => {
    await withMockBrowser(async ({ server, page }) => {
      const welcomeFileId = resolveFixturePathId(server.fixture, "Welcome.md");
      assert.ok(welcomeFileId, "Expected Welcome.md in mock fixture");

      await page.goto(`${server.baseUrl}/?file=${welcomeFileId}`, {
        waitUntil: "domcontentloaded",
      });

      const editor = page.getByRole("region", { name: "Editor" });
      await editor.waitFor({ state: "visible" });
      await editor.locator('.cm-content[contenteditable="true"]').waitFor({ state: "visible" });

      const readDeepActiveElement = () =>
        page.evaluate(() => {
          let el = document.activeElement;
          while (el?.shadowRoot?.activeElement) {
            el = el.shadowRoot.activeElement;
          }
          return {
            tag: el?.tagName ?? null,
            role: el?.getAttribute?.("role") ?? null,
            ariaLabel: el?.getAttribute?.("aria-label") ?? null,
            contentEditable: el?.getAttribute?.("contenteditable") ?? null,
          };
        });

      for (const [key, marker] of [
        ["Enter", "UNLOCK_ENTER "],
        ["Space", "UNLOCK_SPACE "],
      ]) {
        await lockViaPalette(page);
        const pill = editor.getByRole("button", { name: "Read-only: Unlock note" });
        await pill.waitFor({ state: "visible" });
        await editor.locator('.cm-content[contenteditable="false"]').waitFor({ state: "visible" });

        await pill.focus();
        await page.keyboard.press(key);

        await pill.waitFor({ state: "hidden" });
        await editor.locator('.cm-content[contenteditable="true"]').waitFor({ state: "visible" });
        await page.evaluate(
          () =>
            new Promise((done) => {
              requestAnimationFrame(() => setTimeout(done, 50));
            }),
        );

        const active = await readDeepActiveElement();
        assert.deepEqual(
          active,
          {
            tag: "DIV",
            role: "textbox",
            ariaLabel: "Note text",
            contentEditable: "true",
          },
          `Expected focus to stay in the editor textbox after unlocking with ${key}, got ${JSON.stringify(active)}`,
        );

        await page.keyboard.type(marker);
        const text = await editor.locator(".cm-content").textContent();
        assert.ok(
          text?.includes(marker),
          `Expected typed text "${marker}" to reach the note after unlocking with ${key}`,
        );
      }
    });
  });
});
