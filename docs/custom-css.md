# Custom CSS

Markyard lets you restyle the app using plain Markdown notes in your vault—without loosening its strict Content Security Policy.

## How it works

1. Create a styles folder in your vault—`_styles` at the vault root by default, or any vault-relative path with `/` between folder names such as `Meta/Styles` (configurable in **Settings → Appearance → Styles folder**).
2. Add one or more `.md` notes inside that folder containing fenced `css` code blocks (either triple backticks ```` ```css ```` or triple tildes `~~~css`).
3. Save the note. Markyard extracts every `css` fenced block and applies it immediately—no reload needed.

- **Path matching**: **Styles folder** accepts either a single root-level folder name or a nested vault-relative path (such as `Meta/Styles`). Leading and trailing slashes and whitespace around segments are trimmed automatically; empty middle segments, `.`/`..`, and folder names longer than 255 UTF-8 bytes are rejected. Matching is case-insensitive at every level, with exact case preferred when multiple folders differ only by case. Folder names that themselves contain `/` cannot be addressed by a configured path. Markyard only reads the configured styles folder and never creates it automatically.
- **Load order**: notes in the styles folder are sorted alphabetically by filename (`localeCompare`), and blocks within each note are applied in document order. To disable a style note without deleting it, move it out of the styles folder.
- **Live updates**: saving a style note in Markyard, receiving a Drive sync change for a style note, or renaming, moving, creating, or deleting the styles folder or any ancestor folder along its path re-resolves the path and updates the active stylesheet in place.
- **No flash on reload**: the compiled CSS is cached in IndexedDB on the device and applied before first paint at boot.
- **Synced settings**: the **Styles folder** path and the **Custom CSS** switch sync across your devices via Cloud State, like the other settings. Turning the switch off turns custom CSS off on every device. The style notes themselves live in Google Drive and sync with your vault like any other note.
- **Errors**: there is no CSS validator; browsers ignore invalid rules. **Settings → Appearance** displays a status line listing which style notes are currently loaded, whether the configured path has no style notes or does not exist, or why custom CSS is off.

## Stable styling surface

Tailwind utility classes are an internal implementation detail and may change in any release. Build your styles on the documented CSS custom properties, `data-region` hooks, `.cm-md-*` editor content classes, and `.dark` theme class below.

### CSS custom properties (`--markyard-*`)

Markyard leaves every `--markyard-*` variable unset by default so each region keeps its own default value. Setting a variable on `:root` (or `:root.dark`) overrides every region that reads it, including inside the CodeMirror editor shadow root.

| Variable | Applies to | Default fallback |
| --- | --- | --- |
| `--markyard-font-ui` | App UI chrome (`html`) and widget chrome | System UI sans stack (`--default-font-family`) |
| `--markyard-font-text` | Editor body and embedded board text | System sans stack |
| `--markyard-font-mono` | Editor inline/fenced code and inline Markdown code in Tasks | System monospace stack (`--default-mono-font-family`) |
| `--markyard-text-size` | Editor body | `0.9375rem` |
| `--markyard-line-height` | Editor body | `1.7` |
| `--markyard-text-width` | Note column max width (loaded and loading states) | `48rem` |
| `--markyard-accent` | Editor links, wikilinks, task checkboxes, footnote links, focus rings, and inline Markdown links in Tasks | Blue accent (`--cm-link` in Editor, `blue-600` / `blue-400` in Tasks) |
| `--markyard-stage-inset` | Outer margin around the inset stage in the **Borderless** layout (`>= 768px`) | `0.5rem` |
| `--markyard-stage-radius` | Corner radius of the inset stage in the **Borderless** layout (`>= 768px`) | `0.75rem` |

### CodeMirror variables (`--cm-*`)

The CodeMirror editor shadow root reads these variables from `:root` and `:root.dark`:

- **Core**: `--cm-bg`, `--cm-fg`, `--cm-heading`, `--cm-muted`, `--cm-caret`, `--cm-selection`, `--cm-code-bg`, `--cm-code-fg`, `--cm-link`, `--cm-quote`, `--cm-active-line`, `--cm-popup-bg`, `--cm-popup-border`, `--cm-widget-border`
- **YAML & code syntax**: `--cm-yaml-key`, `--cm-yaml-string`, `--cm-yaml-atom`, `--cm-yaml-comment`, `--cm-yaml-fence`, `--cm-code-keyword`, `--cm-code-type`, `--cm-code-function`, `--cm-code-deleted`
- **Callout palettes**: `--cm-callout-<type>-border`, `--cm-callout-<type>-bg`, and `--cm-callout-<type>-title`, where `<type>` is `note`, `tip`, `important`, `warning`, or `caution`

### Dark mode

Dark mode toggles the `.dark` class on `<html>`.

- In the main document (sidebar, headers, dialogs, panels), scope dark-only overrides with `:root.dark { … }` or `.dark [data-region="…"] { … }`.
- Inside the editor shadow root (`.cm-editor .cm-md-…`), `.dark` on `<html>` does not cross the shadow boundary; define your own CSS custom properties on `:root` and `:root.dark` (or override `--markyard-*` / `--cm-*`) and read them inside `.cm-editor .cm-md-…` rules so dark mode works in every browser.

### Layout

**Settings → Appearance → Layout** switches between **Default** and **Borderless** (synced via Cloud State). When **Borderless** is active, Markyard sets `data-layout="borderless"` on `<html>`; scope borderless-only overrides with `:root[data-layout="borderless"] …`, or tune its spacing and corners with `--markyard-stage-inset` and `--markyard-stage-radius`.

### Region hooks (`data-region`)

| Selector | Region |
| --- | --- |
| `[data-region="sidebar"]` | Left file tree and workspace navigation sidebar |
| `[data-region="note-header"]` | Note title bar, toolbar actions and, when unlocked, the formatting row (`[data-slot="formatting-row"]`) |
| `[data-region="editor"]` | Note column (the single note view, including loading and loaded states) |
| `[data-region="info-drawer"]` | Right-hand Document info panel (Outline, Backlinks, Attachments, Stats) |
| `[data-region="tasks"]` | Global Tasks workspace panel |
| `[data-region="attachments"]` | Global Attachments workspace panel |
| `[data-region="palette"]` | Command palette dialog (`Cmd+K`) |
| `[data-region="settings"]` | Settings dialog |

`[data-region="editor"]` is the note column; it contains `[data-region="note-header"]` (the title bar) and the editor body, so rules targeting `[data-region="editor"]` also reach the title bar—use `.cm-editor` or `.cm-editor .cm-md-…` to style only the note content inside the editor shadow root.

`[data-region="info-drawer"]` (the Document info panel) sits beside the note column, outside `[data-region="editor"]`, so rules on `[data-region="editor"]` do not reach it; target `[data-region="info-drawer"]` directly.

### Editor content classes (`.cm-md-*`)

Markyard renders Markdown live inside the CodeMirror 6 editor shadow root. Every built-in live-preview theme rule is kept at `(0, 2, 0)` specificity (CodeMirror's generated scope class plus one class), and your custom stylesheet is adopted last in the shadow root. Prefix any documented class with `.cm-editor` (for example `.cm-editor .cm-md-h1`) to beat the editor theme without `!important`.

| Element | Classes | Notes |
| --- | --- | --- |
| Headings | `.cm-md-heading`, `.cm-md-h1`, `.cm-md-h2`, `.cm-md-h3`, `.cm-md-h4`, `.cm-md-h5`, `.cm-md-h6` | Line classes on `#`–`######` ATX headings and Setext headings; text inherits color, font size, weight, and line height directly |
| Blockquotes | `.cm-md-blockquote` | Line class on plain blockquotes |
| Horizontal rules | `.cm-md-hr` | `<hr>` widget when the cursor is off the `---` line |
| External & standard links | `.cm-md-link` | Concealed link anchor |
| Wikilinks & note links | `.cm-md-wikilink`, `.cm-md-wikilink-unresolved` | Resolved links and missing-note links (`[[...]]` and relative `.md` links) |
| Standalone URL bookmarks | `.cm-md-bookmark` | Bare-URL card widget (inner parts: `.cm-md-bookmark-body`, `.cm-md-bookmark-title`, `.cm-md-bookmark-desc`, `.cm-md-bookmark-meta`, `.cm-md-bookmark-site`, `.cm-md-bookmark-site-label`, `.cm-md-bookmark-image`) |
| Bullets | `.cm-md-bullet` | `•` widget on unordered list items when the cursor is off the marker |
| Task checkboxes | `.cm-md-task` | `<input type="checkbox">` widget on `- [ ]` / `- [x]` lines |
| Math (KaTeX) | `.cm-md-math`, `.cm-md-math-inline`, `.cm-md-math-block`, `.cm-md-math-loading`, `.cm-md-math-error` | Inline `$…$` and display `$$…$$` math widgets |
| Callouts | `.cm-md-callout`, `.cm-md-callout-note`, `.cm-md-callout-tip`, `.cm-md-callout-important`, `.cm-md-callout-warning`, `.cm-md-callout-caution`, `.cm-md-callout-first`, `.cm-md-callout-last`, `.cm-md-callout-title`, `.cm-md-callout-icon` | Line classes on every callout line plus the title widget |
| Tables (GFM) | `.cm-md-table-wrap`, `.cm-md-table` | Rendered grid widget when the cursor is outside the table; target cells with `.cm-editor .cm-md-table th` / `.cm-editor .cm-md-table td` and alignment with `.cm-md-table-align-left`, `.cm-md-table-align-center`, `.cm-md-table-align-right` |
| Plain code blocks | `.cm-md-codeblock`, `.cm-md-codeblock-begin`, `.cm-md-codeblock-end`, `.cm-md-codeblock-header`, `.cm-md-codeblock-language`, `.cm-md-codeblock-copy` | Line classes on framed non-plugin fences plus the header widget |
| Footnotes | `.cm-md-footnote-ref`, `.cm-md-footnote-ref-button`, `.cm-md-footnote-def`, `.cm-md-footnote-def-label`, `.cm-md-footnote-backref` | Superscript reference, definition lines, numbered label, and jump-back button |
| Raw HTML | `.cm-md-html` | Dimmed raw HTML source spans (`skipHtml`) |

## Cascade & known limits

Markyard applies your CSS via a single shared unlayered constructable stylesheet adopted last on both `document` and every shadow root (`Editor`, `ConflictMerge`, `RevisionDiff`, Mermaid SVGs).

- In the main document, unlayered user CSS beats Markyard's layered `@layer` rules at any specificity without `!important`; however, inside the CodeMirror shadow roots Markyard's theme styles live in unlayered style-mod sheets scoped by a generated class (specificity `(0, 2, 0)`), so a bare `.cm-md-h1 { … }` or `.cm-content { … }` selector loses to them. Prefix editor selectors with `.cm-editor` (`.cm-editor .cm-md-h1`, `.cm-editor .cm-content`), or set `--markyard-*` / `--cm-*` variables on `:root` / `:root.dark`.
- KaTeX math styles are also adopted as an unlayered sheet inside the editor shadow root (placed before the user stylesheet), so overriding KaTeX internals requires matching or exceeding KaTeX's selector specificity.

## CSP limits

Markyard preserves its strict `default-src 'self'` Content Security Policy and never creates `<style>` tags or inline style attributes. Because styles are applied through `CSSStyleSheet.prototype.replaceSync()` under this CSP:

- `@import` rules are ignored by the browser.
- `url()` only loads same-origin resources; remote fonts and external images are blocked. Use system or locally installed fonts in `font-family`.

## Recovery

If custom CSS hides controls or breaks the layout:

- **One-load bypass**: open Markyard with `?nocss=1` in the URL (for example, `https://notes.example.com/?nocss=1`). Custom CSS stays disabled for that entire page load, on that device only, so you can edit or move your style notes.
- **Persistent toggle**: open **Settings → Appearance** and turn off **Custom CSS**. The switch syncs via Cloud State, so this turns custom CSS off on every device.

## Migrating from Preview selectors

The separate rendered Preview view and its `.markdown-preview` / `[data-region="preview"]` hooks have been removed ([ADR 0011](adr/0011-editor-is-the-only-note-view.md)). Existing rules targeting `.markdown-preview` or `[data-region="preview"]` stop applying and can be migrated using this table:

| Old Preview selector | New Editor selector |
| --- | --- |
| `[data-region="preview"]` | `[data-region="editor"]` |
| `.markdown-preview` (typography / colors) | `:root` variables (`--markyard-font-text`, `--markyard-text-size`, `--markyard-line-height`, `--cm-fg`) or `.cm-editor .cm-content` |
| `.markdown-preview h3` … `h6` | `.cm-editor .cm-md-h1` … `.cm-editor .cm-md-h6` (or `.cm-editor .cm-md-heading` for all levels; `#` is now `.cm-md-h1`, not shifted to `h3`) |
| `.markdown-preview a` | `.cm-editor .cm-md-link` (or `--markyard-accent`) |
| `.markdown-preview .wikilink`, `.markdown-preview .wikilink-unresolved` | `.cm-editor .cm-md-wikilink`, `.cm-editor .cm-md-wikilink-unresolved` |
| `.markdown-preview blockquote` | `.cm-editor .cm-md-blockquote` |
| `.markdown-preview hr` | `.cm-editor .cm-md-hr` |
| `.markdown-preview .callout`, `.callout-<type>`, `.callout-title` | `.cm-editor .cm-md-callout`, `.cm-editor .cm-md-callout-<type>`, `.cm-editor .cm-md-callout-title` (or `--cm-callout-<type>-*` variables) |
| `.markdown-preview table`, `th`, `td` | `.cm-editor .cm-md-table`, `.cm-editor .cm-md-table th`, `.cm-editor .cm-md-table td` |
| `.markdown-preview .code-block`, `.code-block-header`, `.code-block-language`, `.code-block-copy` | `.cm-editor .cm-md-codeblock`, `.cm-editor .cm-md-codeblock-header`, `.cm-editor .cm-md-codeblock-language`, `.cm-editor .cm-md-codeblock-copy` |
| `.markdown-preview input[type="checkbox"]` | `.cm-editor .cm-md-task` |
| `.markdown-preview .katex-display` | `.cm-editor .cm-md-math-block` (and `.cm-editor .cm-md-math-inline` / `.cm-editor .cm-md-math`) |
| `.dark [data-region="preview"] .markdown-preview …` | Define a variable on `:root` and `:root.dark`, and read it inside `.cm-editor .cm-md-…` |

## Examples

### 1. Editorial reading typography and wider note column

````markdown
```css
:root {
  --markyard-font-text: Georgia, "Iowan Old Style", serif;
  --markyard-text-size: 1.0625rem;
  --markyard-line-height: 1.8;
  --markyard-text-width: 56rem;
  --markyard-accent: #b45309;
}

:root.dark {
  --markyard-accent: #f59e0b;
}
```
````

### 2. Warm paper palette for Editor and Sidebar

````markdown
```css
:root {
  --cm-fg: #2c241b;
  --cm-heading: #1c1610;
  --cm-code-bg: #efe9dc;
}

[data-region="editor"] {
  background-color: #faf6ee;
}

[data-region="sidebar"] {
  background-color: #f3ede0;
}

.dark [data-region="editor"] {
  background-color: #181512;
}

.dark [data-region="sidebar"] {
  background-color: #12100e;
}
```
````

### 3. Accent headings in the Editor and a tinted Document info panel

````markdown
```css
:root {
  --my-h1-rule: #d4d4d4;
}

:root.dark {
  --my-h1-rule: #404040;
}

.cm-editor .cm-md-h1 {
  border-bottom: 1px solid var(--my-h1-rule);
  padding-bottom: 0.25rem;
}

[data-region="info-drawer"] {
  background-color: #f5f3ff;
}

.dark [data-region="info-drawer"] {
  background-color: #1e1b2e;
}
```
````
