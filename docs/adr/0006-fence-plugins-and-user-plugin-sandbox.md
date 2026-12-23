---
status: accepted
---

# Fence plugins come from an internal typed registry; user plugins may only run in a sandboxed iframe

Notes render two kinds of live fenced blocks, ` ```mermaid ` diagrams and ` ```query ` blocks, and more are planned, starting with ` ```kanban ` boards. Until November 2026 each one was a hard-coded branch in the Preview renderer, with no shared contract for how a block loads, fails or writes back to the note. The vault already lets users extend the app with data (the Styles folder for Custom CSS, the Attachments folder), so user-made blocks are a natural next request. User-made code is a different matter: the PWA holds the user's Google Drive session, so whatever JavaScript runs in the app origin can read and rewrite the whole Drive the app can reach.

## Decision

- **Internal registry.** Preview dispatches every fenced code block through a typed registry (`web/src/components/fencePlugins.tsx`). An entry declares its language and optional aliases (matched case-insensitively), the surfaces it renders on (`preview`, `live-preview` for the Edit-mode live preview), its capabilities, and a lazy loader for its renderer. Unknown languages render as the plain code block. Amended December 2026 (#196): fence plugins also render live in the editor; see [ADR 0010](0010-fence-plugins-render-live-in-the-editor.md). Amended December 2026 (#202): the separate Preview renderer has been removed and the editor is the only note view; see [ADR 0011](0011-editor-is-the-only-note-view.md).
- **Capabilities** are explicit and minimal:
  - `source`: the fence text. Every plugin has it.
  - `vault-read`: cached vault documents. The host mounts the vault-documents provider only when the note has a fence of such a plugin.
  - `rewrite-own-fence`: proposing a new body for its own fence only.
- **The host applies rewrites.** A plugin never writes the note. It proposes a new fence body; the host checks that the fence text is unchanged since render (otherwise the proposal is stale and rejected), splices the body in, and hands the whole note to Preview's whole-note rewrite callback (`onRewriteNote`). That callback goes through the normal save path (Drive v2 `If-Match`, ADR 0002, and the sync queue). The host offers no rewrite for a fence it cannot splice byte-exactly: indented, nested in a blockquote or list, or unclosed.
- **Lazy loading.** A plugin's renderer is a separate chunk loaded only when the note has its fence, and is not added to the service worker precache. Until it loads, the fence shows as the plain code block; if loading fails, the code block shows with an alert. Parse and render errors are the plugin's own: it shows an alert with the source, as mermaid does. Amended December 2026 (#232): the query block is an exception. Its renderer ships with the editor and is precached, because a query must work offline before its first online use; it is about 6% of the editor's code.
- **Built-in exception.** The built-in query block writes outside its own fence: it toggles task checkboxes, and a query board (`view: board(field)`) sets the board's frontmatter field when a card moves. Both write the current note through the whole-note callback and other notes through the save path (Drive v2 `If-Match`, ADR 0002, and the sync queue), with their own stale check, never through `rewrite-own-fence`. Amended November 2026 (#66) to add query board moves and other notes. No other plugin gets either path.

## User plugins, later

User-authored plugins were not built when this ADR was written; their sandbox page, CSP, approval model, note format, and host protocol are now specified and accepted in [ADR 0009](0009-user-plugins-sandbox-and-approvals.md). They follow these foundational rules:

- Their code runs only inside a sandboxed `<iframe sandbox="allow-scripts">`, without `allow-same-origin`, so it gets an opaque origin: no access to the app's cookies, storage, service worker, DOM or Drive session.
- The host sends the plugin its data (the fence source, and later whatever its declared capabilities allow) by `postMessage`. The plugin replies by `postMessage` with proposals only, which the host validates and applies as above.
- Loading vault-provided JavaScript into the app origin (a `<script>`, `import()`, `eval`, or a same-origin iframe) is rejected. The PWA holds the user's Drive session, so a plugin file in the vault, or one synced in by another client, could take over the account.
- A user plugins folder in the vault, next to the Styles folder, is reserved for this phase. Its layout is not designed here.

## Considered and rejected

- **Hard-coded branches per block.** Every new block edits the core renderer and invents its own loading, failure and write-back rules.
- **Plugins writing the note themselves.** Each plugin would need its own stale check and byte-exact splice, and one bug would corrupt the note outside its fence.
- **User plugins in the app origin**, even behind a confirmation prompt: one approved plugin, or a vault file replaced by another device, gets the full Drive session.
