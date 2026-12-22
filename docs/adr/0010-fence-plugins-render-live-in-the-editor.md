---
status: accepted
---

# Fence plugins render live inside the editor; Preview will be removed in phase 2

Amends [ADR 0006](0006-fence-plugins-and-user-plugin-sandbox.md) (spec #196).

Switching between the CodeMirror editor and the separate rendered Preview flickers: entering edit mode unmounts Preview, and returning re-parses the note, re-renders Mermaid asynchronously, and recreates user-plugin iframes. Previously only `` ```query `` blocks rendered live inside the editor through a query-specific CodeMirror extension (`web/src/queryPreviews.ts`), while Mermaid, kanban, and user plugins only rendered in Preview.

## Decision

- **One generic live-preview layer.** A single fence-agnostic CodeMirror extension (`web/src/fencePreviews.ts`) replaces the query-specific widget machinery. It reads plugin metadata (`web/src/fencePluginMeta.ts`) for every plugin that declares the `live-preview` surface, matches fence info tokens case-insensitively against `language` and `aliases`, and numbers ordinals per primary language in document order (matching Preview). `query` runs on this layer with identical behaviour.
- **Fold, live preview, and Edit chrome.** When the cursor is outside a closed top-level fence, the source folds into a block widget with an **Edit** button and keyboard unfolding (ArrowUp/ArrowDown, Ctrl-n/Ctrl-p on macOS, Backspace/Delete on adjacent lines). When the cursor is inside the fence — or when the fence is nested in a blockquote or list — the source stays editable and a live preview renders below the closing fence. Unclosed fences stay plain text.
- **Stable widget identity and portals.** `Editor` consumes a slot registry (`FenceWidgetRegistry` via `useSyncExternalStore`) and renders each plugin's React component into its slot body through `createPortal` inside the existing React tree. Widget identity is `(language, ordinal, source)` plus mode for chrome: moving the cursor elsewhere or editing text outside the fence keeps the same container node, body node, and registry snapshot without remounting Mermaid SVGs, kanban boards, or user-plugin iframes.
- **CSSOM height reservation.** Before a widget re-renders for updated source (or remounts for a known `(language, ordinal)`), its body preserves the last measured height via CSSOM `element.style.setProperty("min-height", ...)` (zero inline `style={...}` or `setAttribute("style", ...)`, obeying the strict `default-src 'self'` CSP). Once rendered content settles, `FenceWidgetRegistry.settle(dom)` clears the property and removes an empty `style` attribute.
- **Lazy renderers.** `fencePreviews.ts` depends only on pure plugin metadata, never on React components or renderer chunks. Built-in renderers (Mermaid, kanban) remain lazy chunks loaded only when a note uses them.
- **In-editor rewrites as one transaction.** Plugins with `rewrite-own-fence` (kanban and approved user plugins) propose a new body; the editor verifies the current body is unchanged (rejecting stale proposals) and applies the splice to the fence body range in a single CodeMirror transaction with `isolateHistory.of("full")`, so one undo restores the previous fence and changes flow through `onChange` and the normal save path (ADR 0002). Rewrites are disabled while `EditorState.readOnly` is true.
- **Approved user plugins render in both surfaces.** Because Preview is removed in phase 2, every approved user plugin renders in the editor as well as Preview regardless of its manifest `surfaces` field (which stays accepted for compatibility). Sandbox isolation, CSP, hash-pinned approvals, and capability checks remain unchanged (ADR 0009).
- **Phase 2 removes Preview.** Phase 1 brings every fence plugin (query, Mermaid, interactive kanban, and approved user plugins) into the editor. Phase 2 will add inline rendering for math, callouts, tables, clickable links, and checkboxes in the editor, replace the read-only lock with a read-only editor, and remove the separate Preview view. Amended December 2026 (#202): phase 2 is complete and the separate Preview view has been removed; see [ADR 0011](0011-editor-is-the-only-note-view.md).

## Considered and rejected

- **Per-widget React roots (`createRoot` per widget).** Each widget would run outside the app's React context providers (PKM, query client, vault documents, sync queue, settings) and pay root mount/teardown overhead on every widget lifecycle change. Portals from `Editor` share one tree and all providers.
- **Keeping query-specific CodeMirror code alongside a second layer for other fences.** Duplicating fence scanning, fold/live switching, keyboard unfolding, and slot lifecycle would diverge over time and complicate phase 2's unified editor view.
