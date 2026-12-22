// Query-block shadow-root theme and compatibility wrapper over the generic `fencePreviews` layer.
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  fenceCursorLineDown,
  fenceCursorLineUp,
  fenceDeleteBackward,
  fenceDeleteForward,
  fencePreviews,
  type FenceWidgetMode,
  FenceWidgetRegistry,
  type FenceWidgetSlot,
} from "./fencePreviews";
import { kanbanBoardRules } from "./fenceWidgetThemes";

export type QueryWidgetMode = FenceWidgetMode;
export type QueryWidgetSlot = FenceWidgetSlot;
export {
  fenceCursorLineDown as queryCursorLineDown,
  fenceCursorLineUp as queryCursorLineUp,
  fenceDeleteBackward as queryDeleteBackward,
  fenceDeleteForward as queryDeleteForward,
  FenceWidgetRegistry as QueryWidgetRegistry,
};

// Shadow-root styles for the shared `QueryBlock` rendered inside `.cm-query-widget`.
// Specificity comes from CodeMirror's theme scope class + `.cm-query-widget` (no `@layer`),
// beating unlayered editor rules under the strict CSP. Colors reuse existing `--cm-*` tokens.
export const queryPreviewTheme: Extension = EditorView.theme({
  ".cm-query-widget :where(.query-block, .query-block *, .query-block ::before, .query-block ::after, .query-block-error, .query-block-error *, .query-block-error ::before, .query-block-error ::after)":
    {
      boxSizing: "border-box",
      border: "0 solid",
      margin: "0",
    },
  ".cm-query-widget .query-block": {
    overflow: "hidden",
    borderRadius: "0.5rem",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "var(--cm-popup-border, #e5e5e5)",
    backgroundColor: "color-mix(in srgb, var(--cm-code-bg, #f5f5f5) 45%, transparent)",
    padding: "0",
    fontFamily:
      "var(--markyard-font-text, var(--default-font-family, ui-sans-serif, system-ui, sans-serif))",
    fontSize: "var(--markyard-text-size, 1rem)",
    lineHeight: "var(--markyard-line-height, var(--leading-relaxed, 1.625))",
    color: "var(--cm-fg, #171717)",
    whiteSpace: "normal",
  },
  ".cm-query-widget.cm-query-widget-live .query-block": {
    borderStyle: "dashed",
  },
  ".cm-query-widget .query-block-error": {
    display: "flex",
    flexDirection: "column",
    gap: "0.5rem",
    borderRadius: "0.5rem",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "color-mix(in srgb, var(--cm-code-deleted, #b91c1c) 30%, transparent)",
    backgroundColor: "color-mix(in srgb, var(--cm-code-deleted, #b91c1c) 8%, transparent)",
    padding: "0.75rem",
    fontFamily:
      "var(--markyard-font-text, var(--default-font-family, ui-sans-serif, system-ui, sans-serif))",
    fontSize: "0.875rem",
    lineHeight: "1.25rem",
    color: "var(--cm-code-deleted, #b91c1c)",
    whiteSpace: "normal",
  },
  ".cm-query-widget .query-block-error :where(p)": {
    margin: "0",
    padding: "0",
  },
  ".cm-query-widget .query-block-error .query-block-error-message": {
    fontWeight: "500",
  },
  ".cm-query-widget .query-block-error pre": {
    overflowX: "auto",
    borderRadius: "0.25rem",
    backgroundColor: "var(--cm-code-bg, #f5f5f5)",
    padding: "0.75rem",
    margin: "0",
    fontFamily: "var(--markyard-font-mono, var(--default-mono-font-family, monospace))",
    fontSize: "0.75rem",
    lineHeight: "1.5",
    color: "var(--cm-code-fg, #171717)",
    whiteSpace: "pre",
  },
  ".cm-query-widget .query-block-error pre code": {
    backgroundColor: "transparent",
    padding: "0",
    fontFamily: "inherit",
    fontSize: "inherit",
  },
  ".cm-query-widget .query-block :where(ul, li, p)": {
    listStyle: "none",
    padding: "0",
    margin: "0",
  },
  ".cm-query-widget .query-block .query-block-empty": {
    padding: "0.75rem 0.875rem",
    fontSize: "0.875rem",
    lineHeight: "1.25rem",
    color: "var(--cm-quote, #525252)",
  },
  ".cm-query-widget .query-block .query-block-list > li + li, .cm-query-widget .query-block .query-block-tasks > li + li":
    {
      borderTopWidth: "1px",
      borderTopStyle: "solid",
      borderTopColor: "color-mix(in srgb, var(--cm-popup-border, #e5e5e5) 80%, transparent)",
    },
  ".cm-query-widget .query-block .query-block-list-item": {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: "0.5rem",
    padding: "0.5rem 0.875rem",
    fontSize: "0.875rem",
    lineHeight: "1.25rem",
  },
  ".cm-query-widget .query-block .query-block-folder": {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: "0.75rem",
    lineHeight: "1rem",
    color: "var(--cm-quote, #525252)",
  },
  ".cm-query-widget .query-block .query-block-task-item": {
    display: "flex",
    alignItems: "flex-start",
    gap: "0.625rem",
    padding: "0.5rem 0.875rem",
    fontSize: "0.875rem",
    lineHeight: "1.25rem",
  },
  ".cm-query-widget .query-block .query-block-checkbox": {
    appearance: "none",
    padding: "0",
    font: "inherit",
    cursor: "pointer",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    width: "1rem",
    height: "1rem",
    flexShrink: "0",
    marginTop: "0.125rem",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "var(--cm-muted, #737373)",
    borderRadius: "0.25rem",
    backgroundColor: "var(--cm-popup-bg, #ffffff)",
    color: "#ffffff",
    transition: "color 150ms, background-color 150ms, border-color 150ms",
  },
  ".cm-query-widget .query-block .query-block-checkbox:hover": {
    borderColor: "var(--cm-quote, #525252)",
  },
  ".cm-query-widget .query-block .query-block-checkbox:focus-visible": {
    outline: "2px solid var(--markyard-accent, var(--cm-link, #2563eb))",
    outlineOffset: "2px",
  },
  ".cm-query-widget .query-block .query-block-checkbox:disabled": {
    cursor: "not-allowed",
    opacity: "0.6",
  },
  ".cm-query-widget .query-block .query-block-checkbox[data-checked]": {
    borderColor: "var(--markyard-accent, var(--cm-link, #2563eb))",
    backgroundColor: "var(--markyard-accent, var(--cm-link, #2563eb))",
  },
  ".cm-query-widget .query-block .query-block-checkbox-indicator": {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
  },
  ".cm-query-widget .query-block .query-block-checkbox-indicator svg": {
    width: "0.75rem",
    height: "0.75rem",
    flexShrink: "0",
  },
  ".cm-query-widget .query-block .query-block-task-text": {
    minWidth: "0",
    flex: "1 1 0%",
    overflowWrap: "break-word",
    color: "var(--cm-fg, #171717)",
  },
  ".cm-query-widget .query-block .query-block-task-done": {
    textDecoration: "line-through",
    color: "var(--cm-quote, #525252)",
  },
  ".cm-query-widget .query-block .query-block-due": {
    flexShrink: "0",
    borderRadius: "0.25rem",
    backgroundColor: "color-mix(in srgb, var(--cm-yaml-atom, #b45309) 14%, transparent)",
    padding: "0.125rem 0.375rem",
    fontSize: "0.75rem",
    lineHeight: "1rem",
    fontWeight: "500",
    fontVariantNumeric: "tabular-nums",
    color: "var(--cm-yaml-atom, #b45309)",
  },
  ".cm-query-widget .query-block .query-block-source-link": {
    flexShrink: "0",
    fontSize: "0.75rem",
    lineHeight: "1rem",
  },
  ".cm-query-widget .query-block .wikilink": {
    color: "var(--markyard-accent, var(--cm-link, #2563eb))",
    textDecoration: "none",
    cursor: "pointer",
    borderRadius: "0.125rem",
  },
  ".cm-query-widget .query-block .wikilink:hover": {
    textDecoration: "underline",
  },
  ".cm-query-widget .query-block .wikilink:focus-visible": {
    outline: "2px solid var(--markyard-accent, var(--cm-link, #2563eb))",
    outlineOffset: "2px",
  },
  ".cm-query-widget .query-block .wikilink-unresolved": {
    padding: "0",
    backgroundColor: "transparent",
    borderBottom: "1px dashed var(--cm-quote, #525252)",
    borderRadius: "0",
    color: "var(--cm-quote, #525252)",
    font: "inherit",
  },
  ".cm-query-widget .query-block a:not(.wikilink)": {
    color: "var(--markyard-accent, var(--cm-link, #2563eb))",
    textDecoration: "underline",
    textUnderlineOffset: "2px",
  },
  ".cm-query-widget .query-block code": {
    borderRadius: "0.25rem",
    backgroundColor: "var(--cm-code-bg, #f5f5f5)",
    padding: "0.125rem 0.25rem",
    fontFamily: "var(--markyard-font-mono, var(--default-mono-font-family, monospace))",
    fontSize: "0.85em",
    color: "var(--cm-code-fg, #171717)",
  },
  ".cm-query-widget .query-block .query-block-table-wrap": {
    width: "100%",
    overflowX: "auto",
  },
  ".cm-query-widget .query-block .query-block-table": {
    display: "table",
    width: "100%",
    borderCollapse: "collapse",
    borderSpacing: "0",
    textIndent: "0",
    textAlign: "left",
    fontSize: "0.875rem",
    lineHeight: "1.25rem",
    margin: "0",
  },
  ".cm-query-widget .query-block .query-block-table th, .cm-query-widget .query-block .query-block-table td":
    {
      textAlign: "left",
      fontWeight: "inherit",
      borderWidth: "0",
      borderBottomWidth: "1px",
      borderBottomStyle: "solid",
      borderBottomColor: "var(--cm-popup-border, #e5e5e5)",
      padding: "0.5rem 0.875rem",
    },
  ".cm-query-widget .query-block .query-block-table tbody tr:last-child td": {
    borderBottomWidth: "0",
  },
  ".cm-query-widget .query-block .query-block-table th": {
    backgroundColor: "color-mix(in srgb, var(--cm-code-bg, #f5f5f5) 80%, transparent)",
    fontSize: "0.75rem",
    lineHeight: "1rem",
    fontWeight: "600",
    letterSpacing: "0.025em",
    textTransform: "uppercase",
    color: "var(--cm-quote, #525252)",
  },
  ".cm-query-widget .query-block .query-block-tags": {
    display: "inline-flex",
    flexWrap: "wrap",
    gap: "0.25rem",
  },
  ".cm-query-widget .query-block .query-block-tag": {
    borderRadius: "9999px",
    backgroundColor: "color-mix(in srgb, var(--cm-popup-border, #e5e5e5) 80%, transparent)",
    padding: "0.125rem 0.5rem",
    fontSize: "0.75rem",
    lineHeight: "1rem",
    color: "var(--cm-fg, #171717)",
  },
  ".cm-query-widget .query-block .query-block-muted": {
    color: "var(--cm-quote, #525252)",
  },
  ".cm-query-widget .query-block .query-block-count": {
    display: "flex",
    alignItems: "baseline",
    gap: "0.625rem",
    padding: "0.875rem 1rem",
  },
  ".cm-query-widget .query-block .query-block-count-value": {
    fontSize: "1.875rem",
    lineHeight: "2.25rem",
    fontWeight: "600",
    letterSpacing: "-0.025em",
    fontVariantNumeric: "tabular-nums",
    color: "var(--cm-heading, #0a0a0a)",
  },
  ".cm-query-widget .query-block .query-block-count-label": {
    fontSize: "0.875rem",
    lineHeight: "1.25rem",
    color: "var(--cm-quote, #525252)",
  },
  // Query board (`view: board(...)`): the shared KanbanBoard, read-only here.
  ".cm-query-widget .query-block .query-block-board": {
    padding: "0.625rem 0.875rem",
  },
  ...kanbanBoardRules(".cm-query-widget .query-block"),
  ".cm-query-widget .query-block .query-block-meta": {
    margin: "0",
    borderTopWidth: "1px",
    borderTopStyle: "solid",
    borderTopColor: "var(--cm-popup-border, #e5e5e5)",
    backgroundColor: "color-mix(in srgb, var(--cm-code-bg, #f5f5f5) 50%, transparent)",
    padding: "0.375rem 0.875rem",
    fontSize: "0.75rem",
    lineHeight: "1rem",
    color: "var(--cm-quote, #525252)",
  },
});

/** Live inline previews for ` ```query ` blocks inside CodeMirror. */
export function queryPreviews(registry: FenceWidgetRegistry): Extension {
  return [fencePreviews(registry), queryPreviewTheme];
}
