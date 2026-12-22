import { type ReactNode, useLayoutEffect } from "react";
import type { FenceWidgetSlot } from "../fencePreviews";
import { type FencePlugin, FencePluginError, useFenceRenderer } from "./fencePlugins";

/**
 * Renders one fence plugin inside a CodeMirror widget slot. Shows the plain code block fallback
 * while a lazy renderer loads (and an error alert if loading fails), releasing any reserved
 * `min-height` whenever the fallback renders.
 */
export function EditorFenceHost({
  slot,
  plugin,
  fallback,
  onContentChange,
}: {
  slot: FenceWidgetSlot;
  plugin: FencePlugin;
  fallback?: ReactNode;
  onContentChange?: () => void;
}) {
  const { Renderer, failed } = useFenceRenderer(plugin);

  useLayoutEffect(() => {
    if (Renderer === null) {
      onContentChange?.();
    }
  }, [Renderer, failed, slot.source, onContentChange]);

  const fallbackNode = fallback ?? (
    <pre className="cm-fence-fallback">
      <code>{slot.source}</code>
    </pre>
  );

  if (Renderer === null) {
    return (
      <>
        {failed && <FencePluginError message={`Unable to load this ${plugin.language} block.`} />}
        {fallbackNode}
      </>
    );
  }

  return (
    <Renderer
      source={slot.source}
      ordinal={slot.ordinal}
      fallback={fallbackNode}
      onContentChange={onContentChange}
    />
  );
}
