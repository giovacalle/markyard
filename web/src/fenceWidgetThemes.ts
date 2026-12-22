// Shadow-root styles for fence-plugin renderers hosted inside `.cm-fence-widget`.
// Specificity comes from CodeMirror's theme scope class + `.cm-fence-widget` (no `@layer`),
// beating unlayered editor rules under the strict CSP. Colors reuse existing `--cm-*` tokens.
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

type ThemeSpec = Parameters<typeof EditorView.theme>[0];

/**
 * Shared shadow-root rules for `KanbanBoard`, applied under both `.cm-query-widget .query-block`
 * (read-only query boards) and `.cm-kanban-widget` (interactive kanban fences).
 */
export function kanbanBoardRules(prefix: string): ThemeSpec {
  return {
    [`${prefix} .kanban-status:empty`]: {
      display: "none",
    },
    [`${prefix} .kanban-columns`]: {
      display: "flex",
      gap: "0.75rem",
      overflowX: "auto",
      paddingBottom: "0.25rem",
    },
    [`${prefix} .kanban-column`]: {
      display: "flex",
      flexDirection: "column",
      gap: "0.5rem",
      width: "14rem",
      flexShrink: "0",
      borderRadius: "0.5rem",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "var(--cm-popup-border, #e5e5e5)",
      backgroundColor: "color-mix(in srgb, var(--cm-code-bg, #f5f5f5) 60%, transparent)",
      padding: "0.5rem",
    },
    [`${prefix} .kanban-column-title`]: {
      padding: "0 0.25rem",
      fontSize: "0.75rem",
      lineHeight: "1rem",
      fontWeight: "600",
      letterSpacing: "0.025em",
      textTransform: "uppercase",
      color: "var(--cm-quote, #525252)",
    },
    [`${prefix} .kanban-column-empty`]: {
      padding: "0 0.25rem",
      fontSize: "0.875rem",
      lineHeight: "1.25rem",
      color: "var(--cm-quote, #525252)",
    },
    [`${prefix} .kanban-cards`]: {
      display: "flex",
      flexDirection: "column",
      gap: "0.5rem",
    },
    [`${prefix} .kanban-card`]: {
      display: "flex",
      alignItems: "flex-start",
      gap: "0.25rem",
      borderRadius: "0.375rem",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "var(--cm-popup-border, #e5e5e5)",
      backgroundColor: "var(--cm-popup-bg, #ffffff)",
      padding: "0.5rem 0.625rem",
      fontSize: "0.875rem",
      lineHeight: "1.25rem",
      overflowWrap: "break-word",
    },
    [`${prefix} .kanban-card-body`]: {
      display: "flex",
      flexDirection: "column",
      minWidth: "0",
      flex: "1 1 0%",
    },
    [`${prefix} .kanban-card-text`]: {
      minWidth: "0",
      flex: "1 1 0%",
    },
    [`${prefix} .kanban-card-subtitle`]: {
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
      fontSize: "0.75rem",
      lineHeight: "1rem",
      color: "var(--cm-quote, #525252)",
    },
    [`${prefix} .kanban-card-fields`]: {
      display: "grid",
      gridTemplateColumns: "auto minmax(0, 1fr)",
      columnGap: "0.5rem",
      rowGap: "0.125rem",
      margin: "0.25rem 0 0",
      fontSize: "0.75rem",
      lineHeight: "1rem",
    },
    [`${prefix} .kanban-card-field`]: {
      display: "contents",
    },
    [`${prefix} .kanban-card-fields dt`]: {
      margin: "0",
      color: "var(--cm-quote, #525252)",
    },
    [`${prefix} .kanban-card-fields dd`]: {
      margin: "0",
      minWidth: "0",
      overflowWrap: "break-word",
    },
    [`${prefix} .kanban-card-actions`]: {
      display: "inline-flex",
      flexShrink: "0",
      margin: "-3px",
      padding: "5px",
      borderRadius: "0.25rem",
      backgroundColor: "transparent",
      color: "var(--cm-quote, #525252)",
      cursor: "pointer",
    },
    [`${prefix} .kanban-card-actions[aria-disabled="true"]`]: {
      cursor: "not-allowed",
      opacity: "0.4",
    },
    [`${prefix} .kanban-card-actions svg`]: {
      width: "0.875rem",
      height: "0.875rem",
    },
    // A card's "Move to" menu. Where the browser has a top layer, ui-sdk renders it in place (inside
    // this shadow root, which Tailwind never reaches), so it mirrors `menuStyles.ts` here; the
    // `--cm-*` tokens follow light and dark mode.
    [`${prefix} .kanban-menu`]: {
      width: "11rem",
      margin: "0",
      padding: "0.25rem",
      borderRadius: "0.75rem",
      border: "1px solid var(--cm-popup-border, #e5e5e5)",
      backgroundColor: "var(--cm-popup-bg, #ffffff)",
      color: "var(--cm-fg, #171717)",
      boxShadow: "0 10px 15px -3px rgba(0, 0, 0, 0.1), 0 4px 6px -4px rgba(0, 0, 0, 0.1)",
      outline: "none",
    },
    // A card actions tooltip, rendered in place like the menu: it mirrors `tooltipStyles.ts` as an
    // inverted chip, so the foreground and popup tokens swap.
    [`${prefix} .kanban-tooltip`]: {
      maxWidth: "20rem",
      margin: "0",
      border: "0",
      padding: "0.25rem 0.5rem",
      borderRadius: "0.375rem",
      backgroundColor: "var(--cm-fg, #171717)",
      color: "var(--cm-popup-bg, #ffffff)",
      fontSize: "0.75rem",
      lineHeight: "1rem",
      fontWeight: "500",
      overflowWrap: "break-word",
      boxShadow: "0 4px 6px -1px rgba(0, 0, 0, 0.1), 0 2px 4px -2px rgba(0, 0, 0, 0.1)",
    },
    [`${prefix} .kanban-menu-label`]: {
      padding: "0.375rem 0.625rem 0.25rem",
      fontSize: "0.6875rem",
      lineHeight: "1rem",
      fontWeight: "600",
      letterSpacing: "0.025em",
      textTransform: "uppercase",
      color: "var(--cm-quote, #525252)",
      userSelect: "none",
    },
    [`${prefix} .kanban-menu-item`]: {
      display: "flex",
      width: "100%",
      alignItems: "center",
      gap: "0.5rem",
      padding: "0.375rem 0.625rem",
      border: "0",
      borderRadius: "0.5rem",
      backgroundColor: "transparent",
      color: "var(--cm-fg, #171717)",
      font: "inherit",
      fontSize: "0.75rem",
      lineHeight: "1rem",
      fontWeight: "500",
      textAlign: "start",
      cursor: "pointer",
      outline: "none",
      userSelect: "none",
    },
    // ui-sdk marks the pointer's and the keyboard's item alike.
    [`${prefix} .kanban-menu-item[data-highlighted]`]: {
      backgroundColor: "var(--cm-code-bg, #f5f5f5)",
    },
    [`${prefix} .kanban-menu-item[data-disabled]`]: {
      cursor: "not-allowed",
      opacity: "0.4",
      backgroundColor: "transparent",
    },
  };
}

export const fenceWidgetTheme: Extension = EditorView.theme({
  ".cm-fence-widget :where(.mermaid-diagram, .mermaid-error, .mermaid-error *, .fence-plugin-error, .fence-plugin-error *, .kanban-error, .kanban-error *, .kanban-board, .kanban-board *, .kanban-board ::before, .kanban-board ::after, .user-plugin-block, .user-plugin-block *, .user-plugin-approval, .user-plugin-approval *, .cm-fence-fallback, .cm-fence-fallback *)":
    {
      boxSizing: "border-box",
    },
  ".cm-fence-widget .mermaid-diagram": {
    overflowX: "auto",
    borderRadius: "0.5rem",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "var(--cm-popup-border, #e5e5e5)",
    backgroundColor: "var(--cm-popup-bg, #ffffff)",
    padding: "0.75rem",
  },
  ".cm-fence-widget .mermaid-diagram[hidden]": {
    display: "none",
  },
  ".cm-fence-widget.cm-fence-widget-live .mermaid-diagram": {
    borderStyle: "dashed",
  },
  ".cm-fence-widget .mermaid-error, .cm-fence-widget .fence-plugin-error, .cm-fence-widget .kanban-error":
    {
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
  ".cm-fence-widget .mermaid-error :where(p), .cm-fence-widget .fence-plugin-error :where(p), .cm-fence-widget .kanban-error :where(p)":
    {
      margin: "0",
      padding: "0",
    },
  ".cm-fence-widget .mermaid-error pre, .cm-fence-widget .kanban-error pre": {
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
  ".cm-fence-widget .mermaid-error pre code, .cm-fence-widget .kanban-error pre code": {
    backgroundColor: "transparent",
    padding: "0",
    fontFamily: "inherit",
    fontSize: "inherit",
  },
  ".cm-fence-widget .cm-fence-fallback": {
    overflowX: "auto",
    borderRadius: "0.5rem",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "var(--cm-popup-border, #e5e5e5)",
    backgroundColor: "var(--cm-code-bg, #f5f5f5)",
    padding: "0.75rem",
    margin: "0",
    fontFamily: "var(--markyard-font-mono, var(--default-mono-font-family, monospace))",
    fontSize: "0.8125rem",
    lineHeight: "1.5",
    color: "var(--cm-code-fg, #171717)",
    whiteSpace: "pre",
  },
  ".cm-fence-widget .cm-fence-fallback code": {
    backgroundColor: "transparent",
    padding: "0",
    fontFamily: "inherit",
    fontSize: "inherit",
  },
  ".cm-fence-widget .fence-plugin-error + .cm-fence-fallback": {
    marginTop: "0.5rem",
  },
  // User plugin iframes, approval notices, and offline notices inside the editor shadow root.
  ".cm-fence-widget .user-plugin-block": {
    display: "flex",
    flexDirection: "column",
    gap: "0.5rem",
  },
  ".cm-fence-widget .user-plugin-frame": {
    display: "block",
    width: "100%",
    height: "0",
    maxHeight: "80vh",
    borderRadius: "0.5rem",
    border: "0",
    backgroundColor: "transparent",
  },
  ".cm-fence-widget .user-plugin-frame[hidden]": {
    display: "none",
  },
  ".cm-fence-widget .user-plugin-approval": {
    display: "flex",
    flexDirection: "column",
    gap: "0.5rem",
  },
  ".cm-fence-widget .user-plugin-approval-notice": {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "0.5rem",
    borderRadius: "0.5rem",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "color-mix(in srgb, var(--cm-yaml-atom, #b45309) 35%, transparent)",
    backgroundColor: "color-mix(in srgb, var(--cm-yaml-atom, #b45309) 10%, transparent)",
    padding: "0.5rem 0.75rem",
    fontFamily:
      'var(--markyard-font-ui, var(--default-font-family, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif))',
    fontSize: "0.75rem",
    lineHeight: "1rem",
    color: "var(--cm-yaml-atom, #b45309)",
    whiteSpace: "normal",
  },
  ".cm-fence-widget .user-plugin-approval-button": {
    flexShrink: "0",
    borderRadius: "0.375rem",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "color-mix(in srgb, var(--cm-yaml-atom, #b45309) 45%, transparent)",
    backgroundColor: "var(--cm-popup-bg, #ffffff)",
    padding: "0.25rem 0.625rem",
    fontFamily: "inherit",
    fontSize: "0.75rem",
    lineHeight: "1rem",
    fontWeight: "500",
    color: "var(--cm-yaml-atom, #b45309)",
    cursor: "pointer",
    transition: "background-color 150ms",
  },
  ".cm-fence-widget .user-plugin-approval-button:hover": {
    backgroundColor: "color-mix(in srgb, var(--cm-yaml-atom, #b45309) 15%, transparent)",
  },
  ".cm-fence-widget .user-plugin-approval-button:focus-visible": {
    outline: "2px solid var(--markyard-accent, var(--cm-link, #2563eb))",
    outlineOffset: "2px",
  },
  ".cm-fence-widget .user-plugin-offline-notice": {
    borderRadius: "0.5rem",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "var(--cm-popup-border, #e5e5e5)",
    backgroundColor: "var(--cm-code-bg, #f5f5f5)",
    padding: "0.5rem 0.75rem",
    fontFamily:
      'var(--markyard-font-ui, var(--default-font-family, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif))',
    fontSize: "0.75rem",
    lineHeight: "1rem",
    color: "var(--cm-quote, #525252)",
    whiteSpace: "normal",
  },
  // Interactive kanban fence widgets inside the editor shadow root.
  ".cm-kanban-widget .kanban-board": {
    fontFamily:
      "var(--markyard-font-text, var(--default-font-family, ui-sans-serif, system-ui, sans-serif))",
    fontSize: "var(--markyard-text-size, 1rem)",
    lineHeight: "var(--markyard-line-height, var(--leading-relaxed, 1.625))",
    color: "var(--cm-fg, #171717)",
    whiteSpace: "normal",
  },
  ".cm-kanban-widget .kanban-board :where(ul, li, p, h6)": {
    listStyle: "none",
    padding: "0",
    margin: "0",
  },
  ".cm-kanban-widget .sr-only": {
    position: "absolute",
    width: "1px",
    height: "1px",
    padding: "0",
    margin: "-1px",
    overflow: "hidden",
    clip: "rect(0, 0, 0, 0)",
    whiteSpace: "nowrap",
    borderWidth: "0",
  },
  ".cm-kanban-widget .kanban-status": {
    margin: "0 0 0.5rem",
    fontSize: "0.75rem",
    lineHeight: "1rem",
    color: "var(--cm-yaml-atom, #b45309)",
  },
  ...kanbanBoardRules(".cm-kanban-widget"),
  ".cm-kanban-widget.cm-kanban-widget-live .kanban-column": {
    borderStyle: "dashed",
  },
  ".cm-kanban-widget .kanban-card code": {
    borderRadius: "0.25rem",
    backgroundColor: "var(--cm-code-bg, #f5f5f5)",
    padding: "0.125rem 0.25rem",
    fontFamily: "var(--markyard-font-mono, var(--default-mono-font-family, monospace))",
    fontSize: "0.85em",
    color: "var(--cm-code-fg, #171717)",
  },
  ".cm-kanban-widget .kanban-card a": {
    color: "var(--markyard-accent, var(--cm-link, #2563eb))",
    textDecoration: "underline",
    textUnderlineOffset: "2px",
  },
  ".cm-kanban-widget .kanban-add": {
    display: "flex",
    alignItems: "center",
    gap: "0.25rem",
    padding: "0.25rem",
    border: "0",
    borderRadius: "0.375rem",
    backgroundColor: "transparent",
    fontFamily: "inherit",
    fontSize: "0.75rem",
    lineHeight: "1rem",
    fontWeight: "500",
    color: "var(--cm-quote, #525252)",
    cursor: "pointer",
    transition: "color 150ms, background-color 150ms",
  },
  ".cm-kanban-widget .kanban-add:enabled:hover": {
    backgroundColor: "color-mix(in srgb, var(--cm-popup-border, #e5e5e5) 70%, transparent)",
    color: "var(--cm-fg, #171717)",
  },
  ".cm-kanban-widget .kanban-add:disabled": {
    cursor: "not-allowed",
    opacity: "0.4",
  },
  ".cm-kanban-widget .kanban-add:focus-visible": {
    outline: "2px solid var(--markyard-accent, var(--cm-link, #2563eb))",
    outlineOffset: "2px",
  },
  ".cm-kanban-widget .kanban-add svg": {
    width: "0.875rem",
    height: "0.875rem",
    flexShrink: "0",
  },
  ".cm-kanban-widget .kanban-add-input": {
    width: "100%",
    borderRadius: "0.375rem",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "var(--cm-widget-border, #d4d4d4)",
    backgroundColor: "var(--cm-popup-bg, #ffffff)",
    padding: "0.375rem 0.5rem",
    fontFamily: "inherit",
    fontSize: "0.875rem",
    lineHeight: "1.25rem",
    color: "var(--cm-fg, #171717)",
    outline: "none",
  },
  ".cm-kanban-widget .kanban-add-input:focus": {
    borderColor: "var(--cm-muted, #737373)",
  },
  ".cm-kanban-widget .kanban-add-input::placeholder": {
    color: "var(--cm-quote, #525252)",
  },
  ".cm-kanban-widget .kanban-card-done": {
    color: "var(--cm-quote, #525252)",
    textDecoration: "line-through",
  },
  ".cm-kanban-widget .kanban-card-movable": {
    cursor: "grab",
  },
  ".cm-kanban-widget .kanban-board-dragging": {
    cursor: "grabbing",
    userSelect: "none",
  },
  ".cm-kanban-widget .kanban-card-dragging": {
    pointerEvents: "none",
    position: "relative",
    zIndex: "10",
    opacity: "0.8",
    boxShadow: "0 4px 6px -1px rgba(0, 0, 0, 0.1), 0 2px 4px -2px rgba(0, 0, 0, 0.1)",
    translate: "var(--kanban-drag-x, 0) var(--kanban-drag-y, 0)",
  },
  ".cm-kanban-widget .kanban-drop-before": {
    boxShadow: "0 -3px 0 0 var(--markyard-accent, var(--cm-link, #2563eb))",
  },
  ".cm-kanban-widget .kanban-drop-end": {
    borderColor: "var(--markyard-accent, var(--cm-link, #2563eb))",
    backgroundColor:
      "color-mix(in srgb, var(--markyard-accent, var(--cm-link, #2563eb)) 10%, transparent)",
  },
});
