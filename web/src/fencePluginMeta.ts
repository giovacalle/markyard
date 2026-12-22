/** Where a fence plugin renders: `live-preview` is the editor; `preview` (the removed Preview) is kept for plugin manifests. */
export type FenceSurface = "preview" | "live-preview";

/**
 * What a fence plugin may touch (ADR 0006): `source` (its fence text), `vault-read` (cached vault
 * documents) and `rewrite-own-fence` (proposing a new body for its own fence, applied by the host).
 */
export type FenceCapability = "source" | "vault-read" | "rewrite-own-fence";

export interface FencePluginMeta {
  readonly language: string;
  readonly aliases?: readonly string[];
  readonly surfaces: readonly FenceSurface[];
  readonly capabilities: readonly FenceCapability[];
}

/**
 * Pure metadata for the built-in fence plugins. Kept separate from `fencePlugins.tsx` so pure
 * modules (such as the user plugin catalog) can inspect built-in language claims without pulling
 * React or lazy preview renderers into the module graph.
 */
export const BUILT_IN_FENCE_META = {
  mermaid: {
    language: "mermaid",
    surfaces: ["preview", "live-preview"],
    capabilities: ["source"],
  },
  query: {
    language: "query",
    surfaces: ["preview", "live-preview"],
    capabilities: ["source", "vault-read"],
  },
  kanban: {
    language: "kanban",
    surfaces: ["preview", "live-preview"],
    capabilities: ["source", "rewrite-own-fence"],
  },
} as const satisfies Record<string, FencePluginMeta>;

/** Every language and alias claimed by a built-in fence plugin, lower-cased. */
export function builtInFenceLanguages(): string[] {
  return Object.values(BUILT_IN_FENCE_META).flatMap((plugin) =>
    [plugin.language, ...("aliases" in plugin ? (plugin.aliases as readonly string[]) : [])].map(
      (name) => name.toLowerCase(),
    ),
  );
}
