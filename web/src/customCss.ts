import { useSyncExternalStore } from "react";
import {
  type CachedCustomCss,
  localCacheToken,
  hasCachedCustomCssMarker,
  readCachedCustomCss,
  writeCachedCustomCss,
} from "./localCache";
import { type AppSettings, getSettings, useSettings } from "./settings";
import { useVaultFolderNotes } from "./useVaultFolderNotes";

// Applies user-authored CSS from vault notes under the strict CSP (default-src 'self'):
// one shared constructable CSSStyleSheet updated via replaceSync() and appended last to
// document.adoptedStyleSheets and each mounted shadow root.

const OPEN_FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Extracts fenced code blocks whose trimmed info string is exactly `css`, in document order.
 * Supports backtick and tilde fences and tracks non-css fences so nested examples are ignored.
 */
export function extractCssBlocks(markdown: string): string[] {
  const lines = markdown.split(/\r\n|\n|\r/);
  const blocks: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLength = 0;
  let capturing = false;
  let current: string[] = [];

  for (const line of lines) {
    if (fenceChar === null) {
      const open = OPEN_FENCE.exec(line);
      if (open === null) {
        continue;
      }
      const marker = open[1];
      const info = open[2];
      // CommonMark: backtick info strings cannot contain backticks.
      if (marker[0] === "`" && info.includes("`")) {
        continue;
      }
      fenceChar = marker[0] as "`" | "~";
      fenceLength = marker.length;
      capturing = info.trim() === "css";
      current = [];
      continue;
    }

    const closePattern = fenceChar === "`" ? /^ {0,3}(`{3,})[ \t]*$/ : /^ {0,3}(~{3,})[ \t]*$/;
    const close = closePattern.exec(line);
    if (close !== null && close[1].length >= fenceLength) {
      if (capturing) {
        blocks.push(current.join("\n"));
      }
      fenceChar = null;
      fenceLength = 0;
      capturing = false;
      current = [];
      continue;
    }

    if (capturing) {
      current.push(line);
    }
  }

  if (fenceChar !== null && capturing) {
    blocks.push(current.join("\n"));
  }
  return blocks;
}

export interface StyleNote {
  name: string;
  text: string;
}

/** Extracts CSS from `notes`, sorted by note name (`localeCompare`) and block order. */
export function compileCustomCssWithNotes(notes: readonly StyleNote[]): {
  css: string;
  noteNames: string[];
} {
  const sorted = [...notes].sort((a, b) => a.name.localeCompare(b.name));
  const blocks: string[] = [];
  const noteNames: string[] = [];
  for (const note of sorted) {
    const extracted = extractCssBlocks(note.text);
    if (extracted.length > 0) {
      noteNames.push(note.name);
      blocks.push(...extracted);
    }
  }
  return { css: blocks.join("\n\n"), noteNames };
}

let cachedNoCss: boolean | null = null;

/** Whether this page load disabled custom CSS via `?nocss=1` (cached for the page load). */
export function customCssDisabledByQuery(): boolean {
  if (cachedNoCss === null) {
    cachedNoCss =
      typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("nocss") === "1";
  }
  return cachedNoCss;
}

let sharedSheet: CSSStyleSheet | null = null;
let appliedCss = "";
const cssListeners = new Set<() => void>();

function supportsConstructableSheet(): boolean {
  return (
    typeof CSSStyleSheet === "function" &&
    typeof CSSStyleSheet.prototype.replaceSync === "function" &&
    typeof document !== "undefined" &&
    "adoptedStyleSheets" in document
  );
}

/** Returns the lazily created shared user stylesheet, or `null` when unsupported. */
export function getCustomCssSheet(): CSSStyleSheet | null {
  if (!supportsConstructableSheet()) {
    return null;
  }
  sharedSheet ??= new CSSStyleSheet();
  return sharedSheet;
}

/** Appends the shared user stylesheet last on `root`, removing any earlier copy. */
export function adoptUserSheet(root: Document | ShadowRoot): void {
  if (
    customCssDisabledByQuery() ||
    !supportsConstructableSheet() ||
    !("adoptedStyleSheets" in root)
  ) {
    return;
  }
  const sheet = getCustomCssSheet();
  if (sheet === null) {
    return;
  }
  const current = root.adoptedStyleSheets;
  if (current[current.length - 1] === sheet) {
    return;
  }
  root.adoptedStyleSheets = [...current.filter((entry) => entry !== sheet), sheet];
}

/** Calls `listener` after the applied custom CSS changes. */
export function subscribeCustomCss(listener: () => void): () => void {
  cssListeners.add(listener);
  return () => cssListeners.delete(listener);
}

/** Replaces the shared user stylesheet's rules and ensures it is adopted on `document`. */
export function setCustomCss(css: string): void {
  const nextCss = customCssDisabledByQuery() ? "" : css;
  const changed = nextCss !== appliedCss;
  const sheet = changed ? getCustomCssSheet() : sharedSheet;
  if (sheet === null) {
    return;
  }
  if (changed) {
    sheet.replaceSync(nextCss);
    appliedCss = nextCss;
  }
  // Also when unchanged: another sheet may have been adopted after this one since.
  if (nextCss.length > 0) {
    adoptUserSheet(document);
  }
  if (!changed) {
    return;
  }
  for (const listener of cssListeners) {
    listener();
  }
}

interface CustomCssStatusSnapshot {
  readonly notes: readonly string[];
  /** Configured styles folder path known to be missing in the vault, or `null`. */
  readonly missingFolder: string | null;
}

let statusSnapshot: CustomCssStatusSnapshot = { notes: [], missingFolder: null };
const statusListeners = new Set<() => void>();

function emitStatus(): void {
  for (const listener of statusListeners) {
    listener();
  }
}

function getStatusSnapshot(): CustomCssStatusSnapshot {
  return statusSnapshot;
}

export function subscribeCustomCssStatus(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

export function setCustomCssLoadedNotes(
  notes: readonly string[],
  options?: { missingFolder?: string | null },
): void {
  const missingFolder = options?.missingFolder ?? null;
  if (
    statusSnapshot.missingFolder === missingFolder &&
    notes.length === statusSnapshot.notes.length &&
    notes.every((name, index) => name === statusSnapshot.notes[index])
  ) {
    return;
  }
  statusSnapshot = { notes: [...notes], missingFolder };
  emitStatus();
}

export function getCustomCssStatusText(
  settings: Pick<AppSettings, "customCss" | "stylesFolder"> = getSettings(),
): string {
  if (customCssDisabledByQuery()) {
    return "Disabled for this load by ?nocss=1";
  }
  if (!settings.customCss) {
    return "Custom CSS is off";
  }
  if (statusSnapshot.notes.length > 0) {
    return `Loaded: ${statusSnapshot.notes.join(", ")}`;
  }
  if (statusSnapshot.missingFolder === settings.stylesFolder) {
    return `${settings.stylesFolder} does not exist`;
  }
  return `No style notes in ${settings.stylesFolder}`;
}

export function useCustomCssStatus(): string {
  const settings = useSettings();
  useSyncExternalStore(subscribeCustomCssStatus, getStatusSnapshot, getStatusSnapshot);
  return getCustomCssStatusText(settings);
}

const BOOT_TIMEOUT_MS = 300;

/**
 * Loads cached custom CSS from IndexedDB and applies it to `document` before React renders, so
 * reloads never flash unstyled. Bounded by `timeoutMs` so slow storage never blocks boot.
 */
export async function bootCustomCss(timeoutMs = BOOT_TIMEOUT_MS): Promise<void> {
  if (customCssDisabledByQuery() || !getSettings().customCss) {
    return;
  }
  const token = localCacheToken();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cached: CachedCustomCss | undefined;
  try {
    cached = await Promise.race([
      readCachedCustomCss(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
  if (
    cached === undefined ||
    token !== localCacheToken() ||
    customCssDisabledByQuery() ||
    !getSettings().customCss
  ) {
    return;
  }
  if (cached.css.length > 0) {
    setCustomCss(cached.css);
  }
  setCustomCssLoadedNotes(cached.notes);
}

/**
 * Calls `render` once custom CSS is ready: synchronously when no non-empty CSS is cached, else after
 * `bootCustomCss()` so cached styles apply before the first paint.
 */
export function renderAfterCustomCss(render: () => void): void {
  if (customCssDisabledByQuery() || !getSettings().customCss || !hasCachedCustomCssMarker()) {
    render();
    return;
  }
  void bootCustomCss().finally(render);
}

/** Clears the shared sheet, removes it from `document`, and resets cached query/status state. */
export function resetCustomCssForTests(): void {
  if (sharedSheet !== null) {
    sharedSheet.replaceSync("");
    if (typeof document !== "undefined" && "adoptedStyleSheets" in document) {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
        (entry) => entry !== sharedSheet,
      );
    }
  }
  appliedCss = "";
  statusSnapshot = { notes: [], missingFolder: null };
  cachedNoCss = null;
  emitStatus();
}

/**
 * Keeps the shared custom CSS stylesheet synchronized with the vault's styles folder, live edits,
 * Drive change polls, folder setting changes, vault switches, and account sign-out.
 */
export function useCustomCss({
  accountEmail,
  signedOut,
}: {
  accountEmail: string | undefined;
  signedOut: boolean;
}): void {
  const settings = useSettings();
  const disabledByQuery = customCssDisabledByQuery();
  const enabled = !disabledByQuery && settings.customCss && !signedOut;

  useVaultFolderNotes<number>({
    accountEmail,
    signedOut,
    enabled,
    folderPath: settings.stylesFolder,
    getRunToken: localCacheToken,
    isRunTokenCurrent: (token) => token === localCacheToken(),
    onReset: () => {
      setCustomCss("");
      setCustomCssLoadedNotes([]);
    },
    onResult: async (result, { folderPath }, token) => {
      if (result.state === "unknown") {
        return;
      }
      const { css, noteNames } = compileCustomCssWithNotes(result.notes);
      setCustomCss(css);
      setCustomCssLoadedNotes(noteNames, {
        missingFolder: result.resolution.status === "missing" ? folderPath : null,
      });
      await writeCachedCustomCss({ css, notes: noteNames }, token);
    },
  });
}
