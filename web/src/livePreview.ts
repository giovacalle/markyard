// Shared live-preview CodeMirror extension bundle for the editor.
// Subsequent rendering slices add their extensions here.
import type { Extension } from "@codemirror/state";
import { concealMarkup } from "./concealMarkup";

export function livePreview(): Extension {
  return [concealMarkup];
}
