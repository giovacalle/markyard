// The per-account UI state the web app syncs across devices (`GET`/`PUT /api/state`). Pure
// rules: what a valid state is, how a stored row and a `PUT` body decode. No I/O here.

import { isValidId } from "./drive.ts";
import { folderNameProblem, parseFolderPath } from "./folders.ts";
import { isU64, parseJson } from "./session.ts";
import { rustTrim } from "./text.ts";

/** The largest `PUT /api/state` body accepted, in bytes. */
export const MAX_STATE_BYTES = 16_384;
/** The most expanded folders one state may list. */
export const MAX_EXPANDED_FOLDERS = 500;
/** The most approved user plugin hashes one state may list. */
export const MAX_APPROVED_PLUGINS = 64;

export type ThemePreference = "light" | "dark" | "system";
export type LayoutPreference = "default" | "borderless";
export type EditorMode = "preview" | "edit";

export interface UserState {
  readonly theme?: ThemePreference;
  readonly lastOpenFileId?: string | null;
  readonly expandedFolders?: ReadonlyArray<string>;
  /** Retired global lock (#217): older clients still send it; newer clients ignore it. */
  readonly readOnly?: boolean;
  readonly focusMode?: boolean;
  readonly typewriterMode?: boolean;
  readonly infoDrawerOpen?: boolean;
  /** The account's chosen vault folder; `null` when none was chosen. */
  readonly rootFolderId?: string | null;
  /** Vault-relative folder path where image attachments are stored (e.g. `_attachments` or `Assets/Images`). */
  readonly attachmentsFolder?: string;
  /** Whether the attachments folder is shown in the tree and folder pickers. */
  readonly showAttachmentsFolder?: boolean;
  /** Where daily notes go: `""` is the vault root, otherwise a vault-relative folder path. */
  readonly dailyNotesFolder?: string;
  /** Vault-relative folder path whose notes provide templates. */
  readonly templatesFolder?: string;
  /** Vault-relative folder path whose notes provide custom CSS. */
  readonly stylesFolder?: string;
  /** Whether custom CSS from `stylesFolder` is applied. */
  readonly customCss?: boolean;
  /** Vault-relative folder path whose notes provide user fence plugins. */
  readonly pluginsFolder?: string;
  /** Whether approved user plugins from `pluginsFolder` are enabled. */
  readonly userPlugins?: boolean;
  /** Unique lower-case 64-hex SHA-256 hashes of approved user plugins (at most 64). */
  readonly approvedPlugins?: ReadonlyArray<string>;
  /** Chrome framing preset: edge-to-edge (`default`) or inset card (`borderless`). */
  readonly layout?: LayoutPreference;
  readonly defaultMode?: EditorMode;
  readonly linkPreviewsEnabled?: boolean;
}

export interface StoredUserState {
  readonly state: UserState;
  /** The client clock (ms) of the write; a write never replaces a newer one. */
  readonly updatedAt: number;
}

type Json = Record<string, unknown>;

const isObject = (u: unknown): u is Json =>
  typeof u === "object" && u !== null && !Array.isArray(u);

const THEMES: ReadonlyArray<unknown> = ["light", "dark", "system"];
const LAYOUTS: ReadonlyArray<unknown> = ["default", "borderless"];
const MODES: ReadonlyArray<unknown> = ["preview", "edit"];
const FLAGS = [
  // `readOnly` is kept so older clients do not get 400 during rollout; new clients ignore it (#217).
  "readOnly",
  "focusMode",
  "typewriterMode",
  "infoDrawerOpen",
  "showAttachmentsFolder",
  "linkPreviewsEnabled",
  "customCss",
  "userPlugins",
] as const;
/** Folder settings: `[key, allowEmpty, allowPath]`. Only `dailyNotesFolder` may be `""`. */
const FOLDER_SETTINGS = [
  ["attachmentsFolder", false, true],
  ["dailyNotesFolder", true, true],
  ["templatesFolder", false, true],
  ["stylesFolder", false, true],
  ["pluginsFolder", false, true],
] as const;

const isDriveId = (u: unknown): u is string => typeof u === "string" && isValidId(u);
const PLUGIN_HASH_RE = /^[0-9a-f]{64}$/;
const isPluginHash = (u: unknown): u is string => typeof u === "string" && PLUGIN_HASH_RE.test(u);

/** A folder setting normalized, or `undefined` when it is not a valid folder name/path. */
const folderSetting = (u: unknown, allowEmpty: boolean, allowPath: boolean): string | undefined => {
  if (typeof u !== "string") return undefined;
  if (allowPath) {
    const parsed = parseFolderPath(u, { allowEmpty });
    return parsed.ok ? parsed.normalized : undefined;
  }
  const name = rustTrim(u);
  if (name === "" && allowEmpty) return name;
  return folderNameProblem(name) === undefined ? name : undefined;
};

/**
 * A valid state, or `undefined` when any known key has a wrong value. Unknown keys are dropped,
 * so a row written by a newer app version still decodes.
 */
export const decodeUserState = (value: unknown): UserState | undefined => {
  if (!isObject(value)) return undefined;
  const out: { -readonly [K in keyof UserState]: UserState[K] } = {};

  const theme = value["theme"];
  if (theme !== undefined) {
    if (!THEMES.includes(theme)) return undefined;
    out.theme = theme as ThemePreference;
  }

  const last = value["lastOpenFileId"];
  if (last !== undefined) {
    if (last !== null && !isDriveId(last)) return undefined;
    out.lastOpenFileId = last;
  }

  const folders = value["expandedFolders"];
  if (folders !== undefined) {
    if (!Array.isArray(folders) || !folders.every(isDriveId)) return undefined;
    const unique = [...new Set(folders)];
    if (unique.length > MAX_EXPANDED_FOLDERS) return undefined;
    out.expandedFolders = unique;
  }

  const root = value["rootFolderId"];
  if (root !== undefined) {
    if (root !== null && !isDriveId(root)) return undefined;
    out.rootFolderId = root;
  }

  for (const [key, allowEmpty, allowPath] of FOLDER_SETTINGS) {
    const v = value[key];
    if (v === undefined) continue;
    const name = folderSetting(v, allowEmpty, allowPath);
    if (name === undefined) return undefined;
    out[key] = name;
  }

  const approved = value["approvedPlugins"];
  if (approved !== undefined) {
    if (!Array.isArray(approved) || !approved.every(isPluginHash)) return undefined;
    const unique = [...new Set(approved)];
    if (unique.length > MAX_APPROVED_PLUGINS) return undefined;
    out.approvedPlugins = unique;
  }

  const layout = value["layout"];
  if (layout !== undefined) {
    if (!LAYOUTS.includes(layout)) return undefined;
    out.layout = layout as LayoutPreference;
  }

  const mode = value["defaultMode"];
  if (mode !== undefined) {
    if (!MODES.includes(mode)) return undefined;
    out.defaultMode = mode as EditorMode;
  }

  for (const flag of FLAGS) {
    const v = value[flag];
    if (v === undefined) continue;
    if (typeof v !== "boolean") return undefined;
    out[flag] = v;
  }
  return out;
};

/** A `PUT /api/state` body: `{state, updatedAt}`, at most `MAX_STATE_BYTES`, or `undefined`. */
export const decodePutStateBody = (bytes: Uint8Array): StoredUserState | undefined => {
  if (bytes.byteLength > MAX_STATE_BYTES) return undefined;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  const json = parseJson(text);
  if (!isObject(json) || !isU64(json["updatedAt"])) return undefined;
  const state = decodeUserState(json["state"]);
  return state === undefined ? undefined : { state, updatedAt: json["updatedAt"] };
};
