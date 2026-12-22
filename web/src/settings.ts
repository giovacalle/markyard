import { useSyncExternalStore } from "react";
import { MAX_FOLDER_NAME_BYTES, parseFolderPath } from "./folderPath";
import { syncThemeColor } from "./theme";

// App-wide settings edited in the Settings dialog: vault folder names and editor defaults.
// Persisted per device in localStorage and, when the BFF has cloud sync, synced through
// `/api/state` by `cloudState.ts`.

export const SETTINGS_STORAGE_KEY = "markyard:settings";
/** Device-local map from plugin note id to its last seen approved hash (cleared with settings). */
export const PLUGIN_APPROVAL_SEEN_KEY = "markyard:plugin-approval-seen";
/** Maximum number of approved user plugin hashes stored in settings and synced to Cloud State. */
export const MAX_APPROVED_PLUGINS = 64;

const PLUGIN_HASH_RE = /^[0-9a-fA-F]{64}$/;
const EMPTY_APPROVED_PLUGINS: readonly string[] = Object.freeze([]);

export type DefaultMode = "preview" | "edit";
export type LayoutPreference = "default" | "borderless";

export interface AppSettings {
  /** Vault-relative folder path that receives uploaded images (e.g. `_attachments` or `Assets/Images`). */
  attachmentsFolder: string;
  /** Whether the attachments folder is shown in the file tree, move picker, command palette and New-from-template folder list. */
  showAttachmentsFolder: boolean;
  /** Vault-relative folder path for daily notes (e.g. `Daily` or `Journal/Daily`); empty means the vault root. */
  dailyNotesFolder: string;
  /** Vault-relative folder path whose notes are templates (e.g. `Templates` or `Meta/Templates`). */
  templatesFolder: string;
  /** Vault-relative folder path whose notes provide custom CSS (e.g. `_styles` or `Meta/Styles`). */
  stylesFolder: string;
  /** Whether custom CSS from `stylesFolder` is applied. */
  customCss: boolean;
  /** Vault-relative folder path whose notes define user fence plugins (e.g. `_plugins`). */
  pluginsFolder: string;
  /** Master switch for user plugins from `pluginsFolder`. */
  userPlugins: boolean;
  /** Sorted, unique lower-case 64-hex SHA-256 hashes of approved plugins (at most 64). */
  approvedPlugins: readonly string[];
  /** Chrome framing preset: edge-to-edge (`default`) or inset stage (`borderless`). */
  layout: LayoutPreference;
  /** How a note opens when read-only mode is off. */
  defaultMode: DefaultMode;
  /** Hover cards and bookmark cards for external links in the editor. */
  linkPreviewsEnabled: boolean;
}

export const DEFAULT_SETTINGS: Readonly<AppSettings> = Object.freeze({
  attachmentsFolder: "_attachments",
  showAttachmentsFolder: true,
  dailyNotesFolder: "",
  templatesFolder: "Templates",
  stylesFolder: "_styles",
  customCss: true,
  pluginsFolder: "_plugins",
  userPlugins: true,
  approvedPlugins: EMPTY_APPROVED_PLUGINS,
  layout: "default",
  defaultMode: "preview",
  linkPreviewsEnabled: true,
});

/** Every settings field, in a stable order (used for change detection). */
export const SETTINGS_KEYS = Object.keys(DEFAULT_SETTINGS) as (keyof AppSettings)[];

export type FolderSettingKey =
  | "attachmentsFolder"
  | "dailyNotesFolder"
  | "templatesFolder"
  | "stylesFolder"
  | "pluginsFolder";

export interface FolderSettingRule {
  /** Whether an empty value (the vault root) is accepted. */
  readonly allowEmpty: boolean;
}

/**
 * Validation rules for each folder setting; the picker and sanitizer both derive from this table.
 * Every folder setting accepts a vault-relative path (e.g. `Meta/Templates`).
 */
export const FOLDER_SETTING_RULES: Readonly<Record<FolderSettingKey, FolderSettingRule>> =
  Object.freeze({
    attachmentsFolder: { allowEmpty: false },
    dailyNotesFolder: { allowEmpty: true },
    templatesFolder: { allowEmpty: false },
    stylesFolder: { allowEmpty: false },
    pluginsFolder: { allowEmpty: false },
  });

const FOLDER_SETTING_KEYS = Object.keys(FOLDER_SETTING_RULES) as FolderSettingKey[];

export type FolderSettingResult = { ok: true; normalized: string } | { ok: false; error: string };

/** Parses, normalizes, and validates a folder setting value using the rule for `key`. */
export function parseFolderSetting(key: FolderSettingKey, input: string): FolderSettingResult {
  const parsed = parseFolderPath(input, FOLDER_SETTING_RULES[key]);
  return parsed.ok
    ? { ok: true, normalized: parsed.normalized }
    : { ok: false, error: parsed.error };
}

/** Settings fields synced to the cloud (`/api/state`), in a stable order. */
export const SYNCED_SETTINGS_KEYS = [
  "attachmentsFolder",
  "showAttachmentsFolder",
  "dailyNotesFolder",
  "templatesFolder",
  "stylesFolder",
  "customCss",
  "pluginsFolder",
  "userPlugins",
  "approvedPlugins",
  "layout",
  "defaultMode",
  "linkPreviewsEnabled",
] as const satisfies readonly (keyof AppSettings)[];

export type SyncedSettings = Pick<AppSettings, (typeof SYNCED_SETTINGS_KEYS)[number]>;

function copySyncedKey<K extends keyof SyncedSettings>(
  target: Partial<SyncedSettings>,
  source: Partial<AppSettings>,
  key: K,
): void {
  const value = source[key];
  if (value !== undefined) {
    target[key] = value;
  }
}

export function pickSyncedSettings(settings: AppSettings): SyncedSettings;
export function pickSyncedSettings(settings: Partial<AppSettings>): Partial<SyncedSettings>;
export function pickSyncedSettings(settings: Partial<AppSettings>): Partial<SyncedSettings> {
  const out: Partial<SyncedSettings> = {};
  for (const key of SYNCED_SETTINGS_KEYS) {
    copySyncedKey(out, settings, key);
  }
  return out;
}

/** Why `name` cannot be a single vault subfolder name, or `null` when it can. */
export function validateFolderSetting(
  name: string,
  { allowEmpty = false }: { allowEmpty?: boolean } = {},
): string | null {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    return allowEmpty ? null : "Enter a folder name.";
  }
  if (trimmed.includes("/")) {
    return "A folder name cannot contain “/”.";
  }
  if (trimmed === "." || trimmed === "..") {
    return "“.” and “..” are not valid folder names.";
  }
  if (new TextEncoder().encode(trimmed).length > MAX_FOLDER_NAME_BYTES) {
    return "This folder name is too long.";
  }
  return null;
}

function isDefaultMode(value: unknown): value is DefaultMode {
  return value === "preview" || value === "edit";
}

function isLayoutPreference(value: unknown): value is LayoutPreference {
  return value === "default" || value === "borderless";
}

/** Applies the active layout attribute to `<html>` and keeps `theme-color` aligned. */
export function applyLayout(layout: LayoutPreference): void {
  if (typeof document === "undefined") {
    return;
  }
  if (layout === "borderless") {
    document.documentElement.dataset.layout = "borderless";
  } else {
    document.documentElement.removeAttribute("data-layout");
  }
  syncThemeColor();
}

function sanitizeApprovedPlugins(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const unique = new Set<string>();
  for (const item of raw) {
    if (typeof item === "string" && PLUGIN_HASH_RE.test(item)) {
      unique.add(item.toLowerCase());
    }
  }
  const sorted = Array.from(unique).sort();
  if (sorted.length > MAX_APPROVED_PLUGINS) {
    sorted.length = MAX_APPROVED_PLUGINS;
  }
  return Object.freeze(sorted);
}

function settingValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, index) => value === b[index]);
  }
  return false;
}

/** The valid fields of `raw`, normalized; anything else is dropped. */
export function sanitizeSettings(raw: unknown): Partial<AppSettings> {
  if (typeof raw !== "object" || raw === null) {
    return {};
  }
  const input = raw as Record<string, unknown>;
  const out: Partial<AppSettings> = {};
  for (const key of FOLDER_SETTING_KEYS) {
    const value = input[key];
    if (typeof value !== "string") {
      continue;
    }
    const parsed = parseFolderSetting(key, value);
    if (parsed.ok) {
      out[key] = parsed.normalized;
    }
  }
  if (typeof input.customCss === "boolean") {
    out.customCss = input.customCss;
  }
  if (typeof input.userPlugins === "boolean") {
    out.userPlugins = input.userPlugins;
  }
  const approvedPlugins = sanitizeApprovedPlugins(input.approvedPlugins);
  if (approvedPlugins !== undefined) {
    out.approvedPlugins = approvedPlugins;
  }
  if (isLayoutPreference(input.layout)) {
    out.layout = input.layout;
  }
  if (isDefaultMode(input.defaultMode)) {
    out.defaultMode = input.defaultMode;
  }
  if (typeof input.showAttachmentsFolder === "boolean") {
    out.showAttachmentsFolder = input.showAttachmentsFolder;
  }
  if (typeof input.linkPreviewsEnabled === "boolean") {
    out.linkPreviewsEnabled = input.linkPreviewsEnabled;
  }
  return out;
}

export interface SettingsChange {
  /** The change came from the cloud, not from the user: nothing to push back. */
  silent: boolean;
}

let current: AppSettings | null = null;
const listeners = new Set<(change: SettingsChange) => void>();

function load(): AppSettings {
  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    return { ...DEFAULT_SETTINGS, ...sanitizeSettings(raw === null ? {} : JSON.parse(raw)) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function emit(change: SettingsChange): void {
  for (const listener of listeners) {
    listener(change);
  }
}

export function getSettings(): AppSettings {
  current ??= load();
  return current;
}

/**
 * Applies the valid fields of `patch`. `silent` marks changes adopted from the cloud, so cloud
 * sync does not echo them back as local edits.
 */
export function updateSettings(
  patch: Partial<AppSettings>,
  { silent = false }: { silent?: boolean } = {},
): void {
  const prev = getSettings();
  const next = { ...prev, ...sanitizeSettings(patch) };
  if (SETTINGS_KEYS.every((key) => settingValuesEqual(prev[key], next[key]))) {
    return;
  }
  current = next;
  if (prev.layout !== next.layout) {
    applyLayout(next.layout);
  }
  try {
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage blocked: the settings still apply to this session.
  }
  emit({ silent });
}

/**
 * Back to the defaults and drops the stored copy (sign-out, account switch). `keepStorage` only
 * drops the in-memory copy, so the next read reloads storage (tests).
 */
export function resetSettings({ keepStorage = false }: { keepStorage?: boolean } = {}): void {
  current = null;
  if (!keepStorage) {
    try {
      window.localStorage.removeItem(SETTINGS_STORAGE_KEY);
      window.localStorage.removeItem(PLUGIN_APPROVAL_SEEN_KEY);
    } catch {
      // Ignore storage errors.
    }
    applyLayout(DEFAULT_SETTINGS.layout);
  }
  emit({ silent: true });
}

export function subscribeSettings(listener: (change: SettingsChange) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSettings(): AppSettings {
  return useSyncExternalStore(subscribeSettings, getSettings);
}
