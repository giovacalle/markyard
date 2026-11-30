import { type ComponentType, createContext, useContext } from "react";
import { type LazyModule, lazyModule, loadedModule } from "../lazyModule";
import { MermaidBlock } from "./MermaidBlock";
import { QueryBlock } from "./QueryBlock";

/** Where a fence plugin renders: the Preview, or the Edit-mode live preview. */
export type FenceSurface = "preview" | "live-preview";

/**
 * What a fence plugin may touch (ADR 0006): `source` (its fence text), `vault-read` (cached vault
 * documents) and `rewrite-own-fence` (proposing a new body for its own fence, applied by the host).
 */
export type FenceCapability = "source" | "vault-read" | "rewrite-own-fence";

export interface FencePluginProps {
  source: string;
  /** 1-based position among the note's fences of this plugin, e.g. to name each board uniquely. */
  ordinal: number;
  /**
   * Present only for `rewrite-own-fence` plugins in an editable note whose fence can be spliced
   * byte-exactly; `source` is then the exact raw body. Returns false when the proposal is stale.
   */
  rewrite?: (nextSource: string) => boolean;
}

export interface FencePlugin {
  language: string;
  aliases?: readonly string[];
  surfaces: readonly FenceSurface[];
  capabilities: readonly FenceCapability[];
  renderer: LazyModule<ComponentType<FencePluginProps>>;
}

/** The note a Preview renders, shared by the host and the built-in plugins. */
export const PreviewNoteContext = createContext<{
  text: string;
  onRewriteNote?: (nextText: string) => void;
  /** The newest note text: `text` until a rewrite is accepted, then the rewritten note. */
  latest: { text: string };
}>({ text: "", latest: { text: "" } });

function PreviewQueryBlock({ source, ordinal }: FencePluginProps) {
  // Built-in exception to `rewrite-own-fence`: query toggles tasks anywhere in the current note.
  const { text, onRewriteNote } = useContext(PreviewNoteContext);
  return (
    <QueryBlock
      source={source}
      ordinal={ordinal}
      currentNoteText={text}
      onToggleTask={onRewriteNote}
    />
  );
}

export const FENCE_PLUGINS: readonly FencePlugin[] = [
  {
    language: "mermaid",
    surfaces: ["preview"],
    capabilities: ["source"],
    renderer: loadedModule(MermaidBlock),
  },
  {
    language: "query",
    surfaces: ["preview", "live-preview"],
    capabilities: ["source", "vault-read"],
    renderer: loadedModule(PreviewQueryBlock),
  },
  {
    language: "kanban",
    surfaces: ["preview"],
    capabilities: ["source", "rewrite-own-fence"],
    // The first truly lazy renderer: its own chunk, fetched only for notes with a kanban fence.
    renderer: lazyModule(() => import("./KanbanBlock").then((module) => module.KanbanBlock)),
  },
];

function names(plugin: FencePlugin): string[] {
  return [plugin.language, ...(plugin.aliases ?? [])].map((name) => name.toLowerCase());
}

/** The plugin rendering `language` fences on `surface` (case-insensitive, aliases included). */
export function resolveFencePlugin(
  language: string | undefined,
  surface: FenceSurface,
  plugins: readonly FencePlugin[] = FENCE_PLUGINS,
): FencePlugin | undefined {
  const wanted = language?.toLowerCase();
  if (wanted === undefined) return undefined;
  return plugins.find(
    (plugin) => plugin.surfaces.includes(surface) && names(plugin).includes(wanted),
  );
}

/** Every language and alias a plugin claims, lower-cased. */
export function fencePluginLanguages(plugins: readonly FencePlugin[] = FENCE_PLUGINS): string[] {
  return plugins.flatMap(names);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whether `text` has a fence (indented, blockquoted or list-nested too) of a plugin declaring
 * `capability`, so the host can mount what that capability needs (e.g. vault documents).
 */
export function hasFenceWithCapability(
  text: string,
  capability: FenceCapability,
  plugins: readonly FencePlugin[] = FENCE_PLUGINS,
): boolean {
  const languages = plugins
    .filter((plugin) => plugin.capabilities.includes(capability))
    .flatMap(names)
    .map(escapeRegExp);
  if (languages.length === 0) return false;
  return new RegExp(
    `^[ \\t]*(?:>[ \\t]*|(?:[-*+]|\\d+[.)])[ \\t]+)*(?:\`{3,}|~{3,})[ \\t]*(?:${languages.join("|")})(?:\\s|$)`,
    "im",
  ).test(text);
}
