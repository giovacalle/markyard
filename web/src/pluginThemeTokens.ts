import { useSyncExternalStore } from "react";
import { subscribeCustomCss } from "./customCss";
import {
  MAX_THEME_TOKEN_VALUE_LENGTH,
  THEME_TOKEN_NAME_PATTERN,
  type PluginTheme,
  type PluginThemeMode,
} from "./pluginProtocol";

/** Documented `--markyard-*` CSS custom properties exposed to user plugins. */
export const MARKYARD_THEME_TOKENS = [
  "--markyard-font-ui",
  "--markyard-font-text",
  "--markyard-font-mono",
  "--markyard-text-size",
  "--markyard-line-height",
  "--markyard-text-width",
  "--markyard-accent",
  "--markyard-stage-inset",
  "--markyard-stage-radius",
] as const;

/** `@ui-sdk` theme CSS custom properties exposed to user plugins. */
export const UI_SDK_THEME_TOKENS = [
  "--ui-background",
  "--ui-foreground",
  "--ui-muted",
  "--ui-muted-foreground",
  "--ui-border",
  "--ui-input",
  "--ui-primary",
  "--ui-primary-foreground",
  "--ui-destructive",
  "--ui-ring",
  "--ui-ring-border",
  "--ui-overlay",
  "--ui-shadow",
  "--ui-radius",
  "--ui-spacing",
  "--ui-font-size",
  "--ui-line-height",
  "--ui-font-sans",
  "--ui-font-mono",
] as const;

export const PLUGIN_THEME_TOKEN_NAMES = [...MARKYARD_THEME_TOKENS, ...UI_SDK_THEME_TOKENS] as const;

export type PluginThemeTokenName = (typeof PLUGIN_THEME_TOKEN_NAMES)[number];

const SHARED_DEFAULTS: Record<
  | "--markyard-font-ui"
  | "--markyard-font-text"
  | "--markyard-font-mono"
  | "--markyard-text-size"
  | "--markyard-line-height"
  | "--markyard-text-width"
  | "--markyard-stage-inset"
  | "--markyard-stage-radius"
  | "--ui-radius"
  | "--ui-spacing"
  | "--ui-font-size"
  | "--ui-line-height"
  | "--ui-font-sans"
  | "--ui-font-mono",
  string
> = {
  "--markyard-font-ui": 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  "--markyard-font-text": 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  "--markyard-font-mono": 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
  "--markyard-text-size": "1rem",
  "--markyard-line-height": "1.625",
  "--markyard-text-width": "48rem",
  "--markyard-stage-inset": "0.5rem",
  "--markyard-stage-radius": "0.75rem",
  "--ui-radius": "0.5rem",
  "--ui-spacing": "0.25rem",
  "--ui-font-size": "0.8125rem",
  "--ui-line-height": "1.5",
  "--ui-font-sans": 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  "--ui-font-mono": 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
};

const LIGHT_DEFAULTS: Record<PluginThemeTokenName, string> = {
  ...SHARED_DEFAULTS,
  "--markyard-accent": "#2563eb",
  "--ui-background": "#ffffff",
  "--ui-foreground": "#171717",
  "--ui-muted": "#f5f5f5",
  "--ui-muted-foreground": "#737373",
  "--ui-border": "#e5e5e5",
  "--ui-input": "#d4d4d4",
  "--ui-primary": "#171717",
  "--ui-primary-foreground": "#ffffff",
  "--ui-destructive": "#dc2626",
  "--ui-ring": "#e5e5e5",
  "--ui-ring-border": "#737373",
  "--ui-overlay": "rgba(10, 10, 10, 0.5)",
  "--ui-shadow": "0 1px 2px rgba(0, 0, 0, 0.06), 0 8px 24px -8px rgba(0, 0, 0, 0.16)",
};

const DARK_DEFAULTS: Record<PluginThemeTokenName, string> = {
  ...SHARED_DEFAULTS,
  "--markyard-accent": "#60a5fa",
  "--ui-background": "#0a0a0a",
  "--ui-foreground": "#f5f5f5",
  "--ui-muted": "#262626",
  "--ui-muted-foreground": "#a3a3a3",
  "--ui-border": "#262626",
  "--ui-input": "#404040",
  "--ui-primary": "#f5f5f5",
  "--ui-primary-foreground": "#0a0a0a",
  "--ui-destructive": "#f87171",
  "--ui-ring": "#404040",
  "--ui-ring-border": "#a3a3a3",
  "--ui-overlay": "rgba(0, 0, 0, 0.7)",
  "--ui-shadow": "0 1px 2px rgba(0, 0, 0, 0.4), 0 8px 24px -8px rgba(0, 0, 0, 0.6)",
};

/**
 * Reads the current theme mode and CSS custom properties (`--markyard-*` and `--ui-*`) from the
 * document root, falling back to Markyard's light/dark defaults for unset tokens.
 */
export function readPluginTheme(
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): PluginTheme {
  const mode: PluginThemeMode = doc?.documentElement.classList.contains("dark") ? "dark" : "light";
  const defaults = mode === "dark" ? DARK_DEFAULTS : LIGHT_DEFAULTS;
  const computed =
    doc !== undefined && typeof getComputedStyle === "function"
      ? getComputedStyle(doc.documentElement)
      : null;

  const tokens: Record<string, string> = {};
  for (const name of PLUGIN_THEME_TOKEN_NAMES) {
    if (!THEME_TOKEN_NAME_PATTERN.test(name)) {
      continue;
    }
    const raw = computed?.getPropertyValue(name).trim() ?? "";
    const value =
      raw.length > 0 && raw.length <= MAX_THEME_TOKEN_VALUE_LENGTH ? raw : defaults[name];
    tokens[name] = value;
  }

  return { mode, tokens };
}

export function pluginThemesEqual(a: PluginTheme, b: PluginTheme): boolean {
  if (a.mode !== b.mode) {
    return false;
  }
  const aKeys = Object.keys(a.tokens);
  const bKeys = Object.keys(b.tokens);
  if (aKeys.length !== bKeys.length) {
    return false;
  }
  for (const key of aKeys) {
    if (a.tokens[key] !== b.tokens[key]) {
      return false;
    }
  }
  return true;
}

// One observer and one CSS subscription for every plugin block, only while a block is mounted.
const themeListeners = new Set<() => void>();
let currentTheme: PluginTheme | null = null;
let stopWatchingTheme: (() => void) | null = null;

function syncTheme(): void {
  const next = readPluginTheme();
  if (currentTheme === null || !pluginThemesEqual(currentTheme, next)) {
    currentTheme = next;
    for (const listener of themeListeners) {
      listener();
    }
  }
}

function subscribeTheme(listener: () => void): () => void {
  themeListeners.add(listener);
  if (stopWatchingTheme === null) {
    const observer = new MutationObserver(syncTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style"],
    });
    const unsubscribeCss = subscribeCustomCss(syncTheme);
    stopWatchingTheme = () => {
      observer.disconnect();
      unsubscribeCss();
    };
    // The theme may have changed between the first render and this subscription.
    syncTheme();
  }
  return () => {
    themeListeners.delete(listener);
    if (themeListeners.size === 0) {
      stopWatchingTheme?.();
      stopWatchingTheme = null;
      currentTheme = null;
    }
  };
}

function getTheme(): PluginTheme {
  currentTheme ??= readPluginTheme();
  return currentTheme;
}

/** Reactively tracks the active plugin theme mode and custom-property values. */
export function usePluginTheme(): PluginTheme {
  return useSyncExternalStore(subscribeTheme, getTheme);
}
