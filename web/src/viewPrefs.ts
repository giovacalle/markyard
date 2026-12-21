import { useSyncExternalStore } from "react";

// Reading and editing modes shared by the document header, the formatting row and the command
// palette, plus the file tree sort order. Read-only, focus and typewriter modes, the sort order and
// the formatting row survive reloads; the Info Drawer does not, so a phone never reopens on an
// overlay sheet. Until the formatting row is toggled, it follows the viewport (open at md and up),
// so its key is only written once chosen.

export const VIEW_PREFS_STORAGE_KEY = "markyard:view-prefs:v1";

export interface ViewPrefs {
  readOnly: boolean;
  focusMode: boolean;
  typewriterMode: boolean;
  infoDrawerOpen: boolean;
  /** File tree lists names Z to A, folders and files together. */
  treeSortDesc: boolean;
  /** The note header shows its second row, the Markdown formatting toolbar, while editing. */
  formattingToolbarOpen: boolean;
}

export type ViewPrefKey = keyof ViewPrefs;

const PERSISTED_KEYS = ["readOnly", "focusMode", "typewriterMode", "treeSortDesc"] as const;

let current: ViewPrefs | null = null;
/** formattingToolbarOpen is stored, so it no longer follows the viewport. */
let formattingToolbarChosen = false;
const listeners = new Set<() => void>();

function load(): ViewPrefs {
  const prefs: ViewPrefs = {
    readOnly: false,
    focusMode: false,
    typewriterMode: false,
    infoDrawerOpen: false,
    treeSortDesc: false,
    formattingToolbarOpen: !(window.matchMedia?.("(max-width: 47.99rem)").matches ?? false),
  };
  formattingToolbarChosen = false;
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(VIEW_PREFS_STORAGE_KEY) ?? "{}");
    if (typeof parsed === "object" && parsed !== null) {
      for (const key of PERSISTED_KEYS) {
        prefs[key] = (parsed as Record<string, unknown>)[key] === true;
      }
      const stored = (parsed as Record<string, unknown>).formattingToolbarOpen;
      if (typeof stored === "boolean") {
        prefs.formattingToolbarOpen = stored;
        formattingToolbarChosen = true;
      }
    }
  } catch {
    // Corrupt or unavailable storage: keep the defaults.
  }
  return prefs;
}

export function getViewPrefs(): ViewPrefs {
  current ??= load();
  return current;
}

export function setViewPref(key: ViewPrefKey, value: boolean): void {
  const prev = getViewPrefs();
  if (prev[key] === value) {
    return;
  }
  current = { ...prev, [key]: value };
  if (key === "formattingToolbarOpen") {
    formattingToolbarChosen = true;
  }
  if (key !== "infoDrawerOpen") {
    const persisted: Record<string, boolean> = Object.fromEntries(
      PERSISTED_KEYS.map((k) => [k, current?.[k] ?? false]),
    );
    if (formattingToolbarChosen) {
      persisted.formattingToolbarOpen = current.formattingToolbarOpen;
    }
    try {
      window.localStorage.setItem(VIEW_PREFS_STORAGE_KEY, JSON.stringify(persisted));
    } catch {
      // Ignore storage quota / privacy mode errors: the mode still applies to this session.
    }
  }
  for (const listener of listeners) {
    listener();
  }
}

export function toggleViewPref(key: ViewPrefKey): void {
  setViewPref(key, !getViewPrefs()[key]);
}

/** Drops the in-memory state so the next read reloads storage (tests, sign-out). */
export function resetViewPrefs(): void {
  current = null;
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeViewPrefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useViewPrefs(): ViewPrefs {
  return useSyncExternalStore(subscribeViewPrefs, getViewPrefs);
}
