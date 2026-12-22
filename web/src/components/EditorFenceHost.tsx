import type { EditorView } from "@codemirror/view";
import { useLayoutEffect, useMemo } from "react";
import { type FenceWidgetSlot, rewriteFenceBody } from "../fencePreviews";
import { type FencePlugin, FencePluginError, useFenceRenderer } from "./fencePlugins";

/**
 * Renders one fence plugin inside a CodeMirror widget slot. Shows the plain code block fallback
 * while a lazy renderer loads (and an error alert if loading fails), releasing any reserved
 * `min-height` whenever the fallback renders.
 */
export function EditorFenceHost({
  slot,
  plugin,
  view,
  readOnly = false,
  initialHeight,
  onContentChange,
}: {
  slot: FenceWidgetSlot;
  plugin: FencePlugin;
  view?: EditorView | null;
  /** The editor's read-only lock; passing it re-renders the host when the lock toggles. */
  readOnly?: boolean;
  initialHeight?: number;
  onContentChange?: () => void;
}) {
  const { Renderer, failed } = useFenceRenderer(plugin);

  useLayoutEffect(() => {
    if (Renderer === null) {
      onContentChange?.();
    }
  }, [Renderer, failed, slot.source, onContentChange]);

  const body = slot.body;
  const canRewrite =
    plugin.capabilities.includes("rewrite-own-fence") &&
    body !== null &&
    view != null &&
    !readOnly &&
    !view.state.readOnly;

  const rewrite = useMemo(
    () =>
      canRewrite && view != null && body !== null
        ? (nextSource: string) => rewriteFenceBody(view, slot.dom, body, nextSource)
        : undefined,
    [canRewrite, view, slot.dom, body],
  );

  const fallbackNode = (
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
      source={canRewrite && body !== null ? body : slot.source}
      ordinal={slot.ordinal}
      fallback={fallbackNode}
      rewrite={rewrite}
      initialHeight={initialHeight}
      onContentChange={onContentChange}
    />
  );
}
