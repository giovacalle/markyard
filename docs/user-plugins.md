# User Plugins

Markyard lets you add your own interactive code blocks in Preview and the editor—charts, timelines, trackers, or custom widgets—by writing plain Markdown notes in your vault. Each approved plugin runs inside an isolated opaque-origin iframe sandbox, keeping Markyard's strict app Content Security Policy intact.

## How it works

1. Create a plugins folder in your vault—`_plugins` at the vault root by default, or any vault-relative path with `/` between folder names such as `Meta/Plugins` (configurable in **Settings → Plugins → Plugins folder**).
2. Add a `.md` note directly inside that folder with a YAML frontmatter manifest and **one** `js` fenced code block (triple backticks ```` ```js ```` or triple tildes `~~~js`).
3. Open **Settings → Plugins**, toggle the switch next to your plugin, review its language and capabilities in the confirmation dialog, and click **Approve**.
4. Open any note in **Preview** or the **editor** containing a code fence with that plugin's language (or alias).

- **Path matching**: **Plugins folder** follows the same rules as **Styles folder**—single root folder or nested vault-relative path (such as `Meta/Plugins`), leading/trailing slashes and whitespace trimmed, case-insensitive matching with exact case preferred, and direct `.md` children only (subfolders and non-`.md` files are ignored). Markyard never creates the plugins folder automatically.
- **Live updates**: saving a plugin note in Markyard, receiving a Drive sync change, or moving/renaming the plugins folder updates the catalog in place without reloading. Remember that editing a plugin's manifest or code changes its hash and turns it off until you approve the updated version.
- **Built and preview runs**: the `/plugin-sandbox/` runtime is produced by `pnpm build`, so user plugins run in production deployments and `pnpm preview:mock`, not under `vite dev` (`pnpm dev`).
- **Offline behavior**: approved user plugins render offline after one online load, because the sandbox loads from a versioned, immutable URL (`/plugin-sandbox/?v=<runtime hash>`) kept in the browser's HTTP cache and warmed once per online load when you have an enabled plugin. Because the browser HTTP cache is best-effort (it can be evicted under storage pressure and needs one online load after a runtime update), an offline cache miss falls back quietly to the plain code block with a "Plugin … isn't available offline" note and retries once when the connection returns. A plugin already running when the connection drops keeps running. Built-in plugins, Custom CSS and notes work offline as usual. See the [decision on #139](https://github.com/giovacalle/markyard/issues/139), #175, and ADR 0009.

## Manifest fields

Every plugin note begins with YAML frontmatter declaring what the plugin renders and what it may do:

| Field | Required | Format | Meaning |
| --- | --- | --- | --- |
| `name` | yes | string | Display name shown in **Settings → Plugins** and approval notices |
| `kind` | yes | `"fence"` | Plugin type; currently only `fence` is supported |
| `language` | yes | string (no spaces) | Primary fenced code block language (matched case-insensitively) |
| `aliases` | no | list of strings (no spaces) | Additional language names that invoke this plugin (matched case-insensitively) |
| `surfaces` | no | list of strings | Accepted for compatibility; defaults to `["preview"]`. Approved plugins render in both Preview and the editor regardless of this field—`preview` is accepted without warning, and declaring another surface (such as `live-preview`) is accepted with a warning and ignored |
| `capabilities` | no | list of strings | Permissions requested by the plugin; defaults to `["source"]`. Supported values: `source` and `rewrite-own-fence`. Any other value marks the plugin `invalid` |
| `version` | no | string | Optional author version label (included in the approval hash) |
| `description` | no | string | Optional short summary shown in **Settings → Plugins** |

Below the frontmatter, include **exactly one** column-0 `js` code fence (```` ```js ```` or `~~~js`, with info string `js` only). Notes with zero `js` fences, an unclosed fence, or multiple `js` fences are reported as `invalid`. Prose or non-`js` fences around it are ignored.

## Plugin API

Your `js` fence is loaded as a single ES module whose default export is `render(root, context)`:

```js
export default function render(root, { source, theme, propose }) {
  // Build DOM inside `root`
  return () => {
    // Optional cleanup before the next render or teardown
  };
}
```

`render` may be synchronous or `async`.

- **`root`**: the `<div id="plugin-root">` container inside the sandbox document.
- **`source`**: string with the fenced code block's body.
  - When the plugin declares `rewrite-own-fence` and the note is editable on a top-level, byte-exactly spliceable fence, `source` is the **exact raw body including its trailing newline**.
  - Otherwise (read-only notes, `source`-only plugins, or fences that cannot be spliced such as indented, blockquoted, list-nested, or unclosed fences), `source` is trimmed of its trailing newline.
- **`theme`**: `{ mode: "light" | "dark", tokens: Record<string, string> }` snapshot of the active theme mode and CSS custom properties.
- **`propose(newBody)`**: proposes a replacement string for the plugin's own fence body.
  - Only active when the plugin declares `rewrite-own-fence`, the note is editable, and the fence can be spliced byte-exactly; otherwise calls to `propose` are ignored.
  - **Trailing newline handling**: if `newBody` is non-empty and does not end with a trailing newline, Markyard automatically appends `\n` (or `\r\n` when the current fence uses CRLF) before splicing so the last body line never merges with the closing fence. Pass `""` to clear the fence body. Proposals identical to the current `source` are ignored.
  - Accepted proposals go through Markyard's stale-checked splice and normal save path (Drive v2 `If-Match` and offline sync queue), then trigger a re-render with the new `source`. Stale proposals (for example, if the fence was edited elsewhere) are dropped safely.
- **Cleanup and re-renders**: if `render` returns a function, the runtime calls that cleanup function before re-running `render` in the same iframe whenever the fence `source` changes (or on teardown). Release timers, observers, and event listeners in cleanup, and replace or update `root`'s children cleanly.
- **Sizing, lazy loading, and timeouts**:
  - Iframes mount lazily when their fence nears the viewport.
  - The plain code block stays visible until `render` finishes and reports ready.
  - A `ResizeObserver` on `root` automatically resizes the iframe to fit its content up to 80% of the viewport height, scrolling inside beyond that.
  - If loading fails, `render` throws or rejects, an uncaught error occurs, or the plugin does not finish within 5 seconds, Markyard falls back to the plain code block with an alert banner.

## Theme tokens

Markyard sends the active theme on startup and whenever the theme or Custom CSS changes. The sandbox runtime toggles `.dark` on `<html>`, sets `color-scheme`, and writes every token as a CSS custom property on `:root` (`document.documentElement`). Styling your plugin with `var(--ui-*)`, `var(--markyard-*)`, and `.dark` selectors lets your block follow light/dark switches immediately without re-running `render`.

### Markyard tokens (`--markyard-*`)

- `--markyard-font-ui`, `--markyard-font-text`, `--markyard-font-mono`
- `--markyard-text-size`, `--markyard-line-height`, `--markyard-text-width`
- `--markyard-accent`, `--markyard-stage-inset`, `--markyard-stage-radius`

### UI tokens (`--ui-*`)

- `--ui-background`, `--ui-foreground`, `--ui-muted`, `--ui-muted-foreground`
- `--ui-border`, `--ui-input`, `--ui-primary`, `--ui-primary-foreground`, `--ui-destructive`
- `--ui-ring`, `--ui-ring-border`, `--ui-overlay`, `--ui-shadow`
- `--ui-radius`, `--ui-spacing`, `--ui-font-size`, `--ui-line-height`, `--ui-font-sans`, `--ui-font-mono`

## Sandbox limits

Every plugin runs inside `<iframe sandbox="allow-scripts">` with an opaque origin and a dedicated sandbox CSP:

- **No network access**: `connect-src 'none'` and `default-src 'none'` block `fetch`, `XMLHttpRequest`, WebSockets, and remote images, scripts, or fonts.
- **No external module imports**: bare specifiers, relative imports, and remote ES module URLs are blocked. Bundle any helper code or library into the single `js` fence (maximum 1 MiB).
- **No app or Drive access**: the opaque origin cannot read Markyard's DOM, cookies, `localStorage`, IndexedDB, or Google Drive session.
- **Allowed inside the sandbox**: inline `<style>` elements and `element.style`, `data:` and `blob:` images, Canvas, and inline SVG.

## Statuses and approval

Plugins are **off by default**. Approving a plugin stores a SHA-256 hash of its canonical manifest and code in your synced settings (up to 64 approved plugins via Cloud State). Because the file path is not part of the hash, renaming or moving a plugin note keeps its approval; editing the manifest or code invalidates the hash and turns the plugin off until you approve it again. Approvals for plugins removed or edited in the current plugins folder are pruned automatically.

Built-in fence plugins (`mermaid`, `query`, `kanban`) always take precedence over user plugins.

| Status | Meaning |
| --- | --- |
| `enabled` | Approved and actively rendering matching fences in Preview and the editor |
| `needs-approval` | Valid plugin note not yet approved; matching fences show the plain code block with an **Open Plugins settings** button |
| `changed` | Previously approved on this device, then edited; disabled with an approval notice until re-approved |
| `invalid` | Missing/malformed frontmatter, unsupported `kind` or capability, or zero/multiple `js` fences; **Settings → Plugins** shows the exact reason |
| `shadowed` | Claims a language or alias already owned by a built-in plugin (`mermaid`, `query`, `kanban`); cannot run |
| `conflict` | Two or more approved user plugins claim the same language or alias; all conflicting plugins stop rendering until one is revoked or renamed |
| `off` | Approved, but user plugins are currently disabled by the **User plugins** switch or `?noplugins=1` |

To revoke an approved plugin, turn off its switch in **Settings → Plugins** (no confirmation dialog required).

## Recovery

If a plugin misbehaves or freezes the tab:

- **One-load bypass**: open Markyard with `?noplugins=1` in the URL (for example, `https://notes.example.com/?noplugins=1`). All user plugins stay off for that entire page load on that device only, so you can edit, revoke, or delete the plugin note.
- **Persistent toggle**: open **Settings → Plugins** and turn off **User plugins**. Because the switch syncs via Cloud State, this disables user plugins on every device.

Built-in plugins (`mermaid`, `query`, `kanban`) continue working in both recovery modes.

## Worked example

Save the following note as `_plugins/counter.md` in your vault, then approve **Tally Counter** in **Settings → Plugins**:

````markdown
---
name: Tally Counter
kind: fence
language: counter
aliases:
  - tally
surfaces:
  - preview
capabilities:
  - source
  - rewrite-own-fence
version: "1.0"
description: Interactive counters that save counts back to the code fence.
---

```js
export default function render(root, { source, propose }) {
  const items = source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const match = /^(.+?):\s*(\d+)$/.exec(line);
      return match
        ? { label: match[1].trim(), count: Number.parseInt(match[2], 10) }
        : { label: line, count: 0 };
    });

  const controller = new AbortController();
  const style = document.createElement("style");
  style.textContent = `
    .counter-list {
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      padding: 0.75rem;
      border: 1px solid var(--ui-border);
      border-radius: var(--ui-radius);
      background: var(--ui-background);
      color: var(--ui-foreground);
      font-family: var(--markyard-font-ui);
      font-size: var(--ui-font-size);
    }
    .counter-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
    }
    .counter-controls {
      display: inline-flex;
      align-items: center;
      gap: 0.375rem;
    }
    .counter-value {
      min-width: 2rem;
      text-align: center;
      font-family: var(--markyard-font-mono);
      font-weight: 600;
    }
    .counter-btn {
      width: 1.75rem;
      height: 1.75rem;
      border: 1px solid var(--ui-border);
      border-radius: calc(var(--ui-radius) * 0.75);
      background: var(--ui-muted);
      color: var(--ui-foreground);
      cursor: pointer;
      font: inherit;
    }
    .counter-btn:hover {
      border-color: var(--markyard-accent);
    }
  `;

  const list = document.createElement("div");
  list.className = "counter-list";

  const updateItem = (index, delta) => {
    const next = items.map((item, i) =>
      i === index ? { ...item, count: Math.max(0, item.count + delta) } : item,
    );
    const body = `${next.map((item) => `${item.label}: ${item.count}`).join("\n")}\n`;
    propose(body);
  };

  if (items.length === 0) {
    const empty = document.createElement("span");
    empty.textContent = "Add lines like Espresso: 0";
    list.append(empty);
  } else {
    items.forEach((item, index) => {
      const row = document.createElement("div");
      row.className = "counter-row";

      const label = document.createElement("span");
      label.textContent = item.label;

      const controls = document.createElement("div");
      controls.className = "counter-controls";

      const minus = document.createElement("button");
      minus.type = "button";
      minus.className = "counter-btn";
      minus.textContent = "-";
      minus.setAttribute("aria-label", `Decrease ${item.label}`);
      minus.addEventListener("click", () => updateItem(index, -1), {
        signal: controller.signal,
      });

      const value = document.createElement("span");
      value.className = "counter-value";
      value.textContent = String(item.count);

      const plus = document.createElement("button");
      plus.type = "button";
      plus.className = "counter-btn";
      plus.textContent = "+";
      plus.setAttribute("aria-label", `Increase ${item.label}`);
      plus.addEventListener("click", () => updateItem(index, 1), {
        signal: controller.signal,
      });

      controls.append(minus, value, plus);
      row.append(label, controls);
      list.append(row);
    });
  }

  root.replaceChildren(style, list);
  return () => controller.abort();
}
```
````

Then add a `counter` (or `tally`) block to any note and view it in Preview or the editor:

````markdown
```counter
Espresso: 2
Water: 5
```
````

Clicking **+** or **-** proposes the updated counts to Markyard, saves the note through the normal conflict-safe save path, and re-renders the block in place.
