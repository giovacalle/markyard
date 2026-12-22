// Shadow-root styles for fence-plugin renderers hosted inside `.cm-fence-widget`.
// Specificity comes from CodeMirror's theme scope class + `.cm-fence-widget` (no `@layer`),
// beating unlayered editor rules under the strict CSP. Colors reuse existing `--cm-*` tokens.
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

export const fenceWidgetTheme: Extension = EditorView.theme({
  ".cm-fence-widget :where(.mermaid-diagram, .mermaid-error, .mermaid-error *, .fence-plugin-error, .fence-plugin-error *, .cm-fence-fallback, .cm-fence-fallback *)":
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
  ".cm-fence-widget .mermaid-error, .cm-fence-widget .fence-plugin-error": {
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
  ".cm-fence-widget .mermaid-error :where(p), .cm-fence-widget .fence-plugin-error :where(p)": {
    margin: "0",
    padding: "0",
  },
  ".cm-fence-widget .mermaid-error pre": {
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
  ".cm-fence-widget .mermaid-error pre code": {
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
});
