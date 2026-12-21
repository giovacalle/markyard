import { describe, expect, it } from "vite-plus/test";
import { PLUGIN_THEME_TOKEN_NAMES } from "./pluginThemeTokens";

// Every `var(--name` the sandbox runtime reads must be a token the host sends to plugins;
// otherwise the fallback silently wins and the plugin ignores the user's theme.
const SANDBOX_SOURCES = import.meta.glob<string>(
  ["./pluginSandboxRuntime.ts", "./pluginSandboxPage.ts"],
  { query: "?raw", eager: true, import: "default" },
);

function cssVarNames(source: string): string[] {
  return [...new Set(Array.from(source.matchAll(/var\(\s*(--[\w-]+)/g), (match) => match[1]))];
}

function unknownTokens(source: string, known: readonly string[]): string[] {
  return cssVarNames(source).filter((name) => !known.includes(name));
}

describe("plugin sandbox theme token contract", () => {
  it("flags a var() name missing from the token list", () => {
    const source = [
      'body.style.setProperty("color", "var(--ui-forground, inherit)");',
      'body.style.setProperty("font-family", "var( --markyard-font-ui, sans-serif)");',
    ].join("\n");

    expect(unknownTokens(source, PLUGIN_THEME_TOKEN_NAMES)).toEqual(["--ui-forground"]);
  });

  it("passes var() names that are all in the token list", () => {
    const source = 'el.style.setProperty("color", "var(--ui-foreground, var(--ui-muted))");';

    expect(cssVarNames(source)).toEqual(["--ui-foreground", "--ui-muted"]);
    expect(unknownTokens(source, PLUGIN_THEME_TOKEN_NAMES)).toEqual([]);
  });

  it("reads only exported plugin theme tokens in the sandbox runtime sources", () => {
    const sources = Object.entries(SANDBOX_SOURCES);
    expect(sources.map(([path]) => path).sort()).toEqual([
      "./pluginSandboxPage.ts",
      "./pluginSandboxRuntime.ts",
    ]);
    const names = sources.flatMap(([, text]) => cssVarNames(text));
    expect(names.length).toBeGreaterThan(0);

    for (const [path, text] of sources) {
      expect({ path, unknown: unknownTokens(text, PLUGIN_THEME_TOKEN_NAMES) }).toEqual({
        path,
        unknown: [],
      });
    }
  });
});
