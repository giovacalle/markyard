import { type ComponentType, type ReactNode, useEffect, useState } from "react";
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

export const FENCE_PLUGINS: readonly FencePlugin[] = [
  {
    ...BUILT_IN_FENCE_META.mermaid,
    renderer: loadedModule(MermaidBlock),
  },
  {
    ...BUILT_IN_FENCE_META.query,
    renderer: loadedModule(QueryBlock),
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
