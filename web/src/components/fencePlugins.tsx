import {
  type ComponentType,
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
} from "react";
import { BUILT_IN_FENCE_META, type FenceCapability, type FenceSurface } from "../fencePluginMeta";
import { type LazyModule, lazyModule, loadedModule } from "../lazyModule";
import { MermaidBlock } from "./MermaidBlock";
import { QueryBlock } from "./QueryBlock";

export type { FenceCapability, FenceSurface };

export interface FencePluginProps {
  source: string;
  /** 1-based position among the note's fences of this plugin, e.g. to name each board uniquely. */
  ordinal: number;
  /** Plain code block shown while a renderer initializes or if it falls back on error. */
  fallback?: ReactNode;
  /**
   * Present only for `rewrite-own-fence` plugins in an editable note whose fence can be spliced
   * byte-exactly; `source` is then the exact raw body. Returns false when the proposal is stale.
   */
  rewrite?: (nextSource: string) => boolean;
  /** Last known body height in CSS pixels when remounting a previously measured widget. */
  initialHeight?: number;
  /** Called once asynchronous or variable-height content settles so the host can re-measure. */
  onContentChange?: () => void;
}

export interface FencePlugin {
  /** Stable React key distinguishing plugin versions (defaults to `language`). */
  key?: string;
  language: string;
  aliases?: readonly string[];
  surfaces: readonly FenceSurface[];
  capabilities: readonly FenceCapability[];
  renderer: LazyModule<ComponentType<FencePluginProps>>;
}

/** Built-in failure banner shown above a fence's plain code block fallback. */
export function FencePluginError({ message }: { message: string }) {
  return (
    <div role="alert" className="fence-plugin-error">
      <p>{message}</p>
    </div>
  );
}

/** Loads a fence plugin's lazy renderer component, tracking load failure for fallback UI. */
export function useFenceRenderer(plugin: FencePlugin): {
  Renderer: ComponentType<FencePluginProps> | null;
  failed: boolean;
} {
  const [Renderer, setRenderer] = useState(() => plugin.renderer.loaded);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (Renderer !== null) return;
    let active = true;
    plugin.renderer.load().then(
      (loaded) => active && setRenderer(() => loaded),
      () => active && setFailed(true),
    );
    return () => {
      active = false;
    };
  }, [plugin, Renderer]);
  return { Renderer, failed };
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
    ...BUILT_IN_FENCE_META.mermaid,
    renderer: loadedModule(MermaidBlock),
  },
  {
    ...BUILT_IN_FENCE_META.query,
    renderer: loadedModule(PreviewQueryBlock),
  },
  {
    ...BUILT_IN_FENCE_META.kanban,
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
