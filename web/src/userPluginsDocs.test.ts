import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  PLUGIN_MANIFEST_FIELDS,
  PLUGIN_STATUSES,
  SUPPORTED_PLUGIN_SURFACES,
  USER_PLUGIN_CAPABILITIES,
  parsePluginNote,
} from "./pluginCatalog";
import { PLUGIN_THEME_TOKEN_NAMES, readPluginTheme } from "./pluginThemeTokens";
import type { PluginRenderFn } from "./pluginSandboxRuntime";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function readRepoDoc(relativePath: string): string {
  return readFileSync(path.join(REPO_ROOT, relativePath), "utf8");
}

function extractWorkedExampleNote(guide: string): string {
  const sectionMatch = /^## Worked example\b[\s\S]*$/m.exec(guide);
  if (sectionMatch === null) {
    throw new Error("Missing '## Worked example' section in docs/user-plugins.md");
  }
  const fenceMatch = /````markdown\r?\n([\s\S]*?)\r?\n````/.exec(sectionMatch[0]);
  if (fenceMatch === null) {
    throw new Error(
      "Missing ````markdown worked-example plugin note block in docs/user-plugins.md",
    );
  }
  return fenceMatch[1];
}

function extractSandboxCspFromHeaders(headersText: string): string {
  const blockMatch = /\/plugin-sandbox\/\r?\n([\s\S]*?)(?:\r?\n\r?\n|$)/.exec(headersText);
  if (blockMatch === null) {
    throw new Error("Missing /plugin-sandbox/ block in web/public/_headers");
  }
  const cspMatch = /^\s*Content-Security-Policy:\s*(.+)$/m.exec(blockMatch[1]);
  if (cspMatch === null) {
    throw new Error("Missing Content-Security-Policy header in /plugin-sandbox/ block");
  }
  return cspMatch[1].trim();
}

describe("User plugins documentation contract (#104)", () => {
  it("documents every manifest field, status, capability, surface, and theme token in docs/user-plugins.md", () => {
    const guide = readRepoDoc("docs/user-plugins.md");

    for (const field of PLUGIN_MANIFEST_FIELDS) {
      expect(guide).toContain(`\`${field}\``);
    }
    for (const status of PLUGIN_STATUSES) {
      expect(guide).toContain(`\`${status}\``);
    }
    for (const capability of USER_PLUGIN_CAPABILITIES) {
      expect(guide).toContain(`\`${capability}\``);
    }
    for (const surface of SUPPORTED_PLUGIN_SURFACES) {
      expect(guide).toContain(`\`${surface}\``);
    }
    for (const token of PLUGIN_THEME_TOKEN_NAMES) {
      expect(guide).toContain(`\`${token}\``);
    }
  });

  it("documents the API, sandbox limits, recovery, trailing-newline rules, and built/preview requirement", () => {
    const guide = readRepoDoc("docs/user-plugins.md");

    expect(guide).toContain("_plugins");
    expect(guide).toContain("render(root");
    expect(guide).toContain("propose");
    expect(guide).toMatch(/cleanup/i);
    expect(guide).toMatch(/no network/i);
    expect(guide).toMatch(/import/i);
    expect(guide).toContain("?noplugins=1");
    expect(guide).toMatch(/User plugins/);
    expect(guide).toMatch(/trailing newline/i);
    expect(guide).toMatch(/built|preview:mock/i);
    expect(guide).toMatch(/vite dev|pnpm dev/i);
  });

  it("includes a worked-example plugin note that parses cleanly and can render and propose edits", async () => {
    const guide = readRepoDoc("docs/user-plugins.md");
    const exampleNote = extractWorkedExampleNote(guide);

    const parsed = parsePluginNote(exampleNote);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.manifest.kind).toBe("fence");
    expect(parsed.manifest.capabilities).toContain("rewrite-own-fence");
    expect(parsed.warnings).toEqual([]);

    const moduleUrl = `data:text/javascript;base64,${Buffer.from(parsed.code, "utf8").toString("base64")}`;
    const mod = (await import(/* @vite-ignore */ moduleUrl)) as { default?: unknown };
    expect(typeof mod.default).toBe("function");

    const render = mod.default as PluginRenderFn;
    const root = document.createElement("div");
    const propose = vi.fn<(nextBody: string) => void>();
    const cleanup = await render(root, {
      source: "Espresso: 2\nWater: 5\n",
      theme: readPluginTheme(document),
      propose,
    });

    expect(root.textContent).toContain("Espresso");
    expect(root.textContent).toContain("2");

    const plusButton = Array.from(root.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "+",
    );
    expect(plusButton).toBeDefined();
    plusButton?.click();

    expect(propose).toHaveBeenCalledTimes(1);
    const proposed = propose.mock.calls[0][0];
    expect(proposed).toContain("Espresso: 3");
    expect(proposed).toContain("Water: 5");

    expect(typeof cleanup).toBe("function");
    if (typeof cleanup === "function") {
      cleanup();
    }
  });

  it("documents ADR 0009 as accepted with CSP, approvals, protocol, risks, findings, and rejected options", () => {
    const adr9 = readRepoDoc("docs/adr/0009-user-plugins-sandbox-and-approvals.md");
    const sandboxCsp = extractSandboxCspFromHeaders(readRepoDoc("web/public/_headers"));

    expect(adr9).toMatch(/^---\r?\nstatus:\s*accepted\r?\n---/);
    expect(adr9).toContain(sandboxCsp);
    expect(adr9).toMatch(/opaque origin/i);
    expect(adr9).toContain("?noplugins=1");
    expect(adr9).toContain("rev");
    expect(adr9).toMatch(/freeze/i);
    expect(adr9).toMatch(/WebRTC|channels CSP does not cover/i);
    expect(adr9).toMatch(/location\.href|off-origin navigation/i);
    expect(adr9).toMatch(/offline/i);
    expect(adr9).toMatch(/declarative/i);
    expect(adr9).toContain("markyard:plugin-approval-seen");
    expect(adr9).toContain("#139");
    expect(adr9).toContain("#175");
    expect(adr9).toContain("/plugin-sandbox/?v=");
    expect(adr9).toContain("public, max-age=31536000, immutable");
    expect(adr9).toMatch(/warm-?up/i);
    expect(adr9).toMatch(/best-effort/i);
    expect(adr9).toMatch(/evict/i);
    expect(adr9).toContain("navigator.storage.persist()");
    expect(adr9).toMatch(/Safari on macOS/i);
    expect(adr9).toMatch(/iOS.*PWA|installed PWA.*iOS/i);
    expect(adr9).toMatch(/pluginSandboxPage\.ts|page template/i);
    expect(adr9).toMatch(/Cloudflare.*deploy|next deploy/i);
  });

  it("documents the offline HTTP-cached sandbox behaviour and #139/#175 references in docs/user-plugins.md", () => {
    const guide = readRepoDoc("docs/user-plugins.md");

    expect(guide).toContain("#139");
    expect(guide).toContain("#175");
    expect(guide).toMatch(/isn['’]t available offline/i);
    expect(guide).not.toContain("issuecomment-7886142828");
  });

  it("links ADR 0009 from ADR 0006 under User plugins, later", () => {
    const adr6 = readRepoDoc("docs/adr/0006-fence-plugins-and-user-plugin-sandbox.md");
    const start = adr6.indexOf("## User plugins, later");
    expect(start).toBeGreaterThanOrEqual(0);
    const nextHeading = adr6.indexOf("\n## ", start + 1);
    const section = nextHeading === -1 ? adr6.slice(start) : adr6.slice(start, nextHeading);
    expect(section).toContain("0009-user-plugins-sandbox-and-approvals.md");
  });

  it("mentions user plugins and links docs/user-plugins.md and ADR 0009 from README.md", () => {
    const readme = readRepoDoc("README.md");

    expect(readme).toContain("docs/user-plugins.md");
    expect(readme).toContain("docs/adr/0009-user-plugins-sandbox-and-approvals.md");
  });
});
