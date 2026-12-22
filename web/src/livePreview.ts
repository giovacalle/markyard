// Shared live-preview CodeMirror extension bundle for the editor.
// Subsequent rendering slices add their extensions here.
import type { Extension } from "@codemirror/state";
import { concealMarkup } from "./concealMarkup";
import { editorCallouts } from "./editorCallouts";
import { type EditorLinkSlot, editorLinks } from "./editorLinks";
import { editorMath } from "./editorMath";
import { editorTasks } from "./editorTasks";
import type { WidgetSlotRegistry } from "./editorWidgetSlots";

export interface LivePreviewOptions {
  readonly linkSlots?: WidgetSlotRegistry<EditorLinkSlot> | null;
}

export function livePreview(options: LivePreviewOptions = {}): Extension {
  return [
    concealMarkup,
    editorCallouts,
    editorLinks({ registry: options.linkSlots }),
    editorTasks,
    editorMath(),
  ];
}
