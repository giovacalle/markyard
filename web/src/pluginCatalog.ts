import { builtInFenceLanguages } from "./fencePluginMeta";
import { type EditableFrontmatterProperty, parseFrontmatterEditable } from "./frontmatter";

/** Manifest fields recognized in a user plugin note's YAML frontmatter, in canonical hash order. */
export const PLUGIN_MANIFEST_FIELDS = [
  "name",
  "kind",
  "language",
  "aliases",
  "surfaces",
  "capabilities",
  "version",
  "description",
] as const;

export type PluginManifestField = (typeof PLUGIN_MANIFEST_FIELDS)[number];

/** Every catalog status a user plugin entry can report. */
export const PLUGIN_STATUSES = [
  "invalid",
  "needs-approval",
  "enabled",
  "changed",
  "shadowed",
  "conflict",
  "off",
] as const;

export type PluginStatus = (typeof PLUGIN_STATUSES)[number];

export const SUPPORTED_PLUGIN_SURFACES = ["preview"] as const;
export const USER_PLUGIN_CAPABILITIES = ["source", "rewrite-own-fence"] as const;
export type UserPluginCapability = (typeof USER_PLUGIN_CAPABILITIES)[number];

export interface PluginManifest {
  readonly name: string;
  readonly kind: "fence";
  readonly language: string;
  readonly aliases: readonly string[];
  readonly surfaces: readonly string[];
  readonly capabilities: readonly UserPluginCapability[];
  readonly version?: string;
  readonly description?: string;
}

export type ParsePluginNoteResult =
  | {
      readonly ok: true;
      readonly manifest: PluginManifest;
      readonly code: string;
      readonly warnings: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly name?: string;
    };

export interface PluginNoteInput {
  readonly id: string;
  readonly name: string;
  readonly text: string;
}

export interface InvalidPluginEntry {
  readonly id: string;
  readonly fileName: string;
  readonly name: string;
  readonly status: "invalid";
  readonly reason: string;
  readonly approved: false;
  readonly warnings: readonly string[];
}

export interface ValidPluginEntry {
  readonly id: string;
  readonly fileName: string;
  readonly name: string;
  readonly status: Exclude<PluginStatus, "invalid">;
  readonly manifest: PluginManifest;
  readonly code: string;
  readonly hash: string;
  readonly approved: boolean;
  readonly warnings: readonly string[];
  readonly shadowedLanguages?: readonly string[];
  readonly conflictLanguages?: readonly string[];
  readonly conflictWith?: readonly string[];
}

export type PluginCatalogEntry = InvalidPluginEntry | ValidPluginEntry;

export interface BuildPluginCatalogOptions {
  readonly notes: readonly PluginNoteInput[];
  readonly approvedHashes: readonly string[];
  /** Device-local map from note id to the last approved hash seen for that note. */
  readonly seenApprovedByNoteId?: Readonly<Record<string, string>>;
  /** Master switch (`settings.userPlugins`). */
  readonly masterEnabled: boolean;
  /** Session recovery flag (`?noplugins=1`). */
  readonly disabledByQuery: boolean;
  /** Built-in claimed languages and aliases (lower-cased). Defaults to `builtInFenceLanguages()`. */
  readonly builtInLanguages?: readonly string[];
}

const OPEN_COL0_FENCE = /^(`{3,}|~{3,})(.*)$/;
const SUPPORTED_CAPABILITY_SET = new Set<string>(USER_PLUGIN_CAPABILITIES);
const SUPPORTED_SURFACE_SET = new Set<string>(SUPPORTED_PLUGIN_SURFACES);

function hasUncoveredFrontmatterLine(
  text: string,
  openEnd: number,
  closeStart: number,
  properties: readonly EditableFrontmatterProperty[],
): boolean {
  let offset = openEnd;
  while (offset < closeStart) {
    let lineEnd = offset;
    while (lineEnd < closeStart && text[lineEnd] !== "\n" && text[lineEnd] !== "\r") {
      lineEnd += 1;
    }
    const lineText = text.slice(offset, lineEnd);
    const covered = properties.some((prop) => offset >= prop.blockStart && offset <= prop.blockEnd);
    if (!covered && !/^\s*$/.test(lineText) && !/^\s*#/.test(lineText)) {
      return true;
    }
    if (lineEnd < closeStart && text[lineEnd] === "\r" && text[lineEnd + 1] === "\n") {
      offset = lineEnd + 2;
    } else {
      offset = lineEnd + 1;
    }
  }
  return false;
}

function readScalar(prop: EditableFrontmatterProperty | undefined): string | null | undefined {
  if (prop === undefined) {
    return undefined;
  }
  if (Array.isArray(prop.value) || prop.kind === "list" || prop.kind === "tags") {
    return null;
  }
  return prop.value.trim();
}

function readStringList(prop: EditableFrontmatterProperty | undefined): string[] | null {
  if (prop === undefined) {
    return [];
  }
  if (Array.isArray(prop.value)) {
    return prop.value.map((item) => item.trim()).filter((item) => item.length > 0);
  }
  const scalar = prop.value.trim();
  if (scalar === "") {
    return [];
  }
  return [scalar];
}

function extractSingleJsFence(
  body: string,
): { readonly ok: true; readonly code: string } | { readonly ok: false; readonly reason: string } {
  const lines = body.split(/\r\n|\n|\r/);
  const blocks: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLength = 0;
  let capturing = false;
  let current: string[] = [];

  for (const line of lines) {
    if (fenceChar === null) {
      const open = OPEN_COL0_FENCE.exec(line);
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
      capturing = info.trim() === "js";
      current = [];
      continue;
    }

    const closePattern = fenceChar === "`" ? /^(`{3,})[ \t]*$/ : /^(~{3,})[ \t]*$/;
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
    return { ok: false, reason: "Unclosed js code fence." };
  }
  if (blocks.length === 0) {
    return { ok: false, reason: "Missing a js code fence." };
  }
  if (blocks.length > 1) {
    return {
      ok: false,
      reason: `Found ${blocks.length} js code fences; a plugin note must have exactly one.`,
    };
  }
  return { ok: true, code: blocks[0] };
}

/** Parses a plugin Markdown note into its manifest, JS code body, and any warnings. */
export function parsePluginNote(text: string): ParsePluginNoteResult {
  const fm = parseFrontmatterEditable(text);
  if (fm === null) {
    return { ok: false, reason: "Missing or unclosed YAML frontmatter." };
  }
  if (hasUncoveredFrontmatterLine(text, fm.openEnd, fm.closeStart, fm.properties)) {
    return { ok: false, reason: "Malformed YAML frontmatter." };
  }

  const byKey = new Map<string, EditableFrontmatterProperty>();
  for (const prop of fm.properties) {
    const key = prop.key.toLowerCase();
    if (byKey.has(key)) {
      return { ok: false, reason: `Duplicate frontmatter field “${prop.key}”.` };
    }
    if (prop.kind === "complex") {
      return { ok: false, reason: `Malformed frontmatter field “${prop.key}”.` };
    }
    byKey.set(key, prop);
  }

  const rawName = readScalar(byKey.get("name"));
  if (rawName === null) {
    return { ok: false, reason: "Field “name” must be a single string." };
  }
  if (rawName === undefined || rawName.length === 0) {
    return { ok: false, reason: "Missing required field “name”." };
  }
  const name = rawName;

  const rawKind = readScalar(byKey.get("kind"));
  if (rawKind === null) {
    return { ok: false, reason: "Field “kind” must be a single string.", name };
  }
  if (rawKind === undefined || rawKind.length === 0) {
    return { ok: false, reason: "Missing required field “kind”.", name };
  }
  if (rawKind !== "fence") {
    return {
      ok: false,
      reason: `Unsupported kind “${rawKind}” (only “fence” is supported).`,
      name,
    };
  }

  const rawLanguage = readScalar(byKey.get("language"));
  if (rawLanguage === null) {
    return { ok: false, reason: "Field “language” must be a single string.", name };
  }
  if (rawLanguage === undefined || rawLanguage.length === 0) {
    return { ok: false, reason: "Missing required field “language”.", name };
  }
  if (/\s/.test(rawLanguage)) {
    return { ok: false, reason: "Field “language” cannot contain whitespace.", name };
  }
  const language = rawLanguage.toLowerCase();

  const rawAliases = readStringList(byKey.get("aliases"));
  if (rawAliases === null) {
    return { ok: false, reason: "Field “aliases” must be a list of strings.", name };
  }
  const aliases: string[] = [];
  const seenAliases = new Set<string>([language]);
  for (const alias of rawAliases) {
    if (/\s/.test(alias)) {
      return { ok: false, reason: `Alias “${alias}” cannot contain whitespace.`, name };
    }
    const lower = alias.toLowerCase();
    if (!seenAliases.has(lower)) {
      seenAliases.add(lower);
      aliases.push(lower);
    }
  }

  const rawSurfaces = readStringList(byKey.get("surfaces"));
  if (rawSurfaces === null) {
    return { ok: false, reason: "Field “surfaces” must be a list of strings.", name };
  }
  const surfaces: string[] = [];
  const seenSurfaces = new Set<string>();
  for (const surface of rawSurfaces) {
    const lower = surface.toLowerCase();
    if (!seenSurfaces.has(lower)) {
      seenSurfaces.add(lower);
      surfaces.push(lower);
    }
  }
  if (surfaces.length === 0) {
    surfaces.push("preview");
  }

  const warnings: string[] = [];
  for (const surface of surfaces) {
    if (!SUPPORTED_SURFACE_SET.has(surface)) {
      warnings.push(
        `Surface “${surface}” is ignored; approved plugins render in Preview and the editor.`,
      );
    }
  }

  const rawCapabilities = readStringList(byKey.get("capabilities"));
  if (rawCapabilities === null) {
    return { ok: false, reason: "Field “capabilities” must be a list of strings.", name };
  }
  const capabilities: UserPluginCapability[] = [];
  const seenCapabilities = new Set<string>();
  for (const capability of rawCapabilities) {
    const lower = capability.toLowerCase();
    if (!SUPPORTED_CAPABILITY_SET.has(lower)) {
      return { ok: false, reason: `Unsupported capability “${capability}”.`, name };
    }
    if (!seenCapabilities.has(lower)) {
      seenCapabilities.add(lower);
      capabilities.push(lower as UserPluginCapability);
    }
  }
  if (capabilities.length === 0) {
    capabilities.push("source");
  }

  const rawVersion = readScalar(byKey.get("version"));
  if (rawVersion === null) {
    return { ok: false, reason: "Field “version” must be a single string.", name };
  }
  const version = rawVersion !== undefined && rawVersion.length > 0 ? rawVersion : undefined;

  const rawDescription = readScalar(byKey.get("description"));
  if (rawDescription === null) {
    return { ok: false, reason: "Field “description” must be a single string.", name };
  }
  const description =
    rawDescription !== undefined && rawDescription.length > 0 ? rawDescription : undefined;

  const fence = extractSingleJsFence(text.slice(fm.bodyStart));
  if (!fence.ok) {
    return { ok: false, reason: fence.reason, name };
  }

  const manifest: PluginManifest = {
    name,
    kind: "fence",
    language,
    aliases,
    surfaces,
    capabilities,
    ...(version !== undefined ? { version } : {}),
    ...(description !== undefined ? { description } : {}),
  };

  return { ok: true, manifest, code: fence.code, warnings };
}

/**
 * SHA-256 hex digest over `JSON.stringify({ manifest, code })` with manifest keys in the fixed
 * order `PLUGIN_MANIFEST_FIELDS`. Independent of note path and frontmatter key order.
 */
export async function hashPlugin(manifest: PluginManifest, code: string): Promise<string> {
  const payload = JSON.stringify({
    manifest: {
      name: manifest.name,
      kind: manifest.kind,
      language: manifest.language,
      aliases: [...manifest.aliases],
      surfaces: [...manifest.surfaces],
      capabilities: [...manifest.capabilities],
      version: manifest.version,
      description: manifest.description,
    },
    code,
  });
  const bytes = new TextEncoder().encode(payload);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fallbackDisplayName(fileName: string): string {
  return fileName.replace(/\.md$/i, "") || fileName;
}

function claimedLanguages(manifest: PluginManifest): string[] {
  return [manifest.language, ...manifest.aliases];
}

/** Builds the deterministic user plugin catalog from folder notes and approval state. */
export async function buildPluginCatalog({
  notes,
  approvedHashes,
  seenApprovedByNoteId,
  masterEnabled,
  disabledByQuery,
  builtInLanguages = builtInFenceLanguages(),
}: BuildPluginCatalogOptions): Promise<PluginCatalogEntry[]> {
  const sortedNotes = [...notes].sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
  const builtInSet = new Set(builtInLanguages.map((lang) => lang.toLowerCase()));
  const approvedSet = new Set(approvedHashes);

  interface PreparedValid {
    readonly kind: "valid";
    readonly id: string;
    readonly fileName: string;
    readonly manifest: PluginManifest;
    readonly code: string;
    readonly hash: string;
    readonly warnings: readonly string[];
    readonly approved: boolean;
    readonly shadowedLanguages: readonly string[];
  }
  interface PreparedInvalid {
    readonly kind: "invalid";
    readonly entry: InvalidPluginEntry;
  }

  const prepared: (PreparedValid | PreparedInvalid)[] = await Promise.all(
    sortedNotes.map(async (note): Promise<PreparedValid | PreparedInvalid> => {
      const parsed = parsePluginNote(note.text);
      if (!parsed.ok) {
        return {
          kind: "invalid",
          entry: {
            id: note.id,
            fileName: note.name,
            name: parsed.name ?? fallbackDisplayName(note.name),
            status: "invalid",
            reason: parsed.reason,
            approved: false,
            warnings: [],
          },
        };
      }
      const hash = await hashPlugin(parsed.manifest, parsed.code);
      const shadowedLanguages = claimedLanguages(parsed.manifest).filter((lang) =>
        builtInSet.has(lang),
      );
      return {
        kind: "valid",
        id: note.id,
        fileName: note.name,
        manifest: parsed.manifest,
        code: parsed.code,
        hash,
        warnings: parsed.warnings,
        approved: approvedSet.has(hash),
        shadowedLanguages,
      };
    }),
  );

  // Detect conflicts among approved, non-shadowed user plugins claiming the same language or alias.
  const ownersByLanguage = new Map<string, PreparedValid[]>();
  for (const item of prepared) {
    if (item.kind !== "valid" || !item.approved || item.shadowedLanguages.length > 0) {
      continue;
    }
    for (const lang of claimedLanguages(item.manifest)) {
      const owners = ownersByLanguage.get(lang);
      if (owners === undefined) {
        ownersByLanguage.set(lang, [item]);
      } else {
        owners.push(item);
      }
    }
  }

  const globallyActive = masterEnabled && !disabledByQuery;

  return prepared.map((item): PluginCatalogEntry => {
    if (item.kind === "invalid") {
      return item.entry;
    }
    if (item.shadowedLanguages.length > 0) {
      return {
        id: item.id,
        fileName: item.fileName,
        name: item.manifest.name,
        status: "shadowed",
        manifest: item.manifest,
        code: item.code,
        hash: item.hash,
        approved: item.approved,
        warnings: item.warnings,
        shadowedLanguages: item.shadowedLanguages,
      };
    }
    if (!item.approved) {
      const prevApprovedHash = seenApprovedByNoteId?.[item.id];
      const changed = prevApprovedHash !== undefined && prevApprovedHash !== item.hash;
      return {
        id: item.id,
        fileName: item.fileName,
        name: item.manifest.name,
        status: changed ? "changed" : "needs-approval",
        manifest: item.manifest,
        code: item.code,
        hash: item.hash,
        approved: false,
        warnings: item.warnings,
      };
    }

    const conflictLanguages: string[] = [];
    const conflictNames = new Set<string>();
    for (const lang of claimedLanguages(item.manifest)) {
      const owners = ownersByLanguage.get(lang);
      if (owners !== undefined && owners.length > 1) {
        conflictLanguages.push(lang);
        for (const other of owners) {
          if (other.id !== item.id) {
            conflictNames.add(other.manifest.name);
          }
        }
      }
    }
    if (conflictLanguages.length > 0) {
      return {
        id: item.id,
        fileName: item.fileName,
        name: item.manifest.name,
        status: "conflict",
        manifest: item.manifest,
        code: item.code,
        hash: item.hash,
        approved: true,
        warnings: item.warnings,
        conflictLanguages,
        conflictWith: Array.from(conflictNames),
      };
    }

    return {
      id: item.id,
      fileName: item.fileName,
      name: item.manifest.name,
      status: globallyActive ? "enabled" : "off",
      manifest: item.manifest,
      code: item.code,
      hash: item.hash,
      approved: true,
      warnings: item.warnings,
    };
  });
}
