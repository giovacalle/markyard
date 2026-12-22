---
status: accepted
---

# User fence plugins: opaque-origin sandbox, CSP, and hash-pinned approvals

[ADR 0006](0006-fence-plugins-and-user-plugin-sandbox.md) introduced an internal typed registry for built-in fence blocks (`mermaid`, `query`, `kanban`) and reserved a vault plugins folder for user-authored blocks under one security invariant: user JavaScript may never run in the app origin because the PWA holds the user's Google Drive session. This ADR records the concrete sandbox architecture, Content Security Policy, approval model, plugin note format, host-sandbox protocol, known risks, and rejected alternatives for user fence plugins (spec #99).

## Scope

User plugins in v1 are **fence renderers** (`kind: fence`) rendered on the `preview` surface only, with two capabilities: `source` (read the fence body) and `rewrite-own-fence` (propose a replacement body for the plugin's own fence, validated and saved by the host per ADR 0006). `vault-read`, `live-preview`, palette commands, and lifecycle hooks are out of scope for this ADR. Amended December 2026 (#196): approved user plugins also render live inside the editor regardless of manifest `surfaces`; see [ADR 0010](0010-fence-plugins-render-live-in-the-editor.md). Amended December 2026 (#202): the separate Preview view has been removed, so approved user plugins render only in the editor while `surfaces: ["preview"]` remains accepted for compatibility; see [ADR 0011](0011-editor-is-the-only-note-view.md).

## Sandbox page and CSP

### Opaque-origin iframe isolation

Approved user plugins render inside an `<iframe sandbox="allow-scripts" src="/plugin-sandbox/?v=<runtime hash>">` — without `allow-same-origin` and without any other sandbox token. Omitting `allow-same-origin` assigns the frame an **opaque (`null`) origin**, isolating it from the app's cookies (`__Host-s`), `localStorage`, IndexedDB, service worker registration, parent DOM, and Google Drive session.

The sandbox document is served at `/plugin-sandbox/` (`web/dist/plugin-sandbox/index.html`) with its own CSP (`SANDBOX_CSP`, exported next to `CSP` in `bff/src/http/app.ts` as the single source of truth):

```text
default-src 'none'; script-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src data: blob:; connect-src 'none'; frame-ancestors 'self'
```

This policy deliberately permits `script-src 'self' blob:` (so the runtime can load plugin code via dynamic `import(blobUrl)`) and `style-src 'self' 'unsafe-inline'` (so plugin authors can style blocks freely without fighting the app's strict CSP). **That relaxation is safe only because the iframe runs in an opaque origin**: even arbitrary JavaScript executing inside `/plugin-sandbox/` cannot reach the app origin or its Drive credentials. `frame-ancestors 'self'` limits who may embed the page, and the app page CSP (`default-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`) remains completely unchanged.

### Classic IIFE runtime (no CORS headers)

Inside an opaque-origin iframe, Vite's default `<script type="module" crossorigin>` triggers CORS fetches with `Origin: null`, which Markyard's hosts reject because they intentionally send no `Access-Control-Allow-Origin` headers. Instead, `web/vite.config.ts` registers a Vite plugin (`pluginSandboxPage`) that compiles `web/src/pluginSandboxMain.ts` in `buildStart` (during non-SSR production builds) as a self-contained classic IIFE (`/assets/plugin-sandbox-<hash>.js`), exposes the 8-hex runtime hash via `virtual:plugin-sandbox-version` (`"dev"` outside builds, including tests), and emits `web/dist/plugin-sandbox/index.html` in `generateBundle` with a plain `<script src="/assets/plugin-sandbox-<hash>.js"></script>` (no `type="module"`, no `crossorigin`, no inline script or style). Classic scripts still support native dynamic `import(blobUrl)`, which `script-src 'self' blob:` allows.

Because `pluginSandboxPage` emits the sandbox assets only during production builds, `/plugin-sandbox/` is produced for production builds (`pnpm build`) and mock previews (`pnpm preview:mock`), not under `vite dev` (`pnpm dev`). Under `vite dev`, iframe requests receive Vite's SPA fallback and user plugin blocks cleanly time out after 5 seconds to the plain code block.

### Consistent CSP and immutable caching across all hosts

Every host must send **exactly one** `Content-Security-Policy` header equal to `SANDBOX_CSP` and `Cache-Control: public, max-age=31536000, immutable` on `/plugin-sandbox/` (and `/plugin-sandbox/?v=…`) while keeping the app CSP and existing cache policy on all other routes:

- **Cloudflare static assets (`web/public/_headers`)**: Cloudflare merges headers from all matching rules, so the `/plugin-sandbox/` block is placed after `/*` and uses detach syntax (`! Content-Security-Policy`) followed by `Content-Security-Policy: <SANDBOX_CSP>` and `Cache-Control: public, max-age=31536000, immutable`. The other security headers (`X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`) continue to apply from `/*`.
- **Cloudflare Worker (`alchemy.run.ts`, `bff/src/http/app.ts`)**: `runWorkerFirst: ["/api/*"]` routes only `/api/*` to the Worker, so the Worker never serves `/plugin-sandbox/` and `withSecurityHeaders` stays on the app CSP.
- **Node 24 static host & mock preview server (`host-node/static-host.mjs`, `scripts/mock-api.mjs`)**: imports `SANDBOX_CSP` directly from `bff/src/http/app.ts` and attaches `SANDBOX_SECURITY_HEADERS` and `CACHE_IMMUTABLE` only when serving `/plugin-sandbox/index.html` (including `/plugin-sandbox/`, `/plugin-sandbox/?v=…`, `HEAD`, and `304` responses). Every other route — including `/`, SPA fallback navigations, `/assets/*`, `/plugin-sandbox` without a trailing slash, and error responses — keeps the app CSP and its existing cache policy. `scripts/smoke.mjs` verifies the sandbox CSP, immutable `Cache-Control` (on both `/plugin-sandbox/` and `/plugin-sandbox/?v=<hash>`), classic runtime script tag, and `200 text/javascript` runtime fetch on both mock and target hosts.

### Service worker cache isolation

`web/src/sw-source.ts` precaches `/plugin-sandbox/` (never `/plugin-sandbox/index.html`, which Cloudflare redirects) and the hashed runtime asset `/assets/plugin-sandbox-<hash>.js` (failing the build if missing). Because `/plugin-sandbox/` now carries `Cache-Control: public, max-age=31536000, immutable`, the install handler fetches `/plugin-sandbox/` with `cache: "no-cache"` so a new service worker does not copy the previous deploy's sandbox page out of the HTTP cache. Navigations matching `/plugin-sandbox/` use their own cache key and offline fallback instead of writing to `/index.html`, preventing a sandbox navigation from poisoning the cached app shell. Neither `static-host.mjs` nor Cloudflare `_headers` can match on `?v=`, so unversioned `/plugin-sandbox/` and `/plugin-sandbox/index.html` also send `immutable`: the SW navigate branch's `self.fetch(request)` may therefore be answered from the HTTP cache, and pre-deploy shells requesting unversioned `/plugin-sandbox/` may pin it for a year. Both are harmless for the new app, which only requests `/plugin-sandbox/?v=<runtime hash>`. This SW precache remains a defensive guard for the app's own requests: browsers do not send the opaque-origin sandbox iframe's navigation through the service worker at all (see **Offline rendering via immutable HTTP cache** below).

## Approval model and settings

### Synced settings

Three synced settings extend `web/src/settings.ts`, `web/src/api.ts`, `bff/src/domain/state.ts`, and `bff/src/http/contract/state.ts`:

- `pluginsFolder` (default `_plugins`): vault-relative folder path with the same validation and case-insensitive (exact-case preferred) resolution as `stylesFolder`. Editable in **Settings → Plugins** (grouped with all plugin controls rather than Appearance). Direct `.md` children only; subfolders and other files are ignored.
- `userPlugins` (default `true`): master switch that turns all user plugins on or off across every device via Cloud State.
- `approvedPlugins` (default `[]`): sorted, deduplicated array of lower-case 64-hex SHA-256 hashes, capped at `MAX_APPROVED_PLUGINS = 64` in both the client sanitizer and BFF decoder so a client never pushes a payload rejected with `400`.

### Hash-pinned approvals and re-approval on change

Every user plugin is **off** until the vault owner approves it in **Settings → Plugins** through an `@ui-sdk/react` AlertDialog displaying the plugin's name, filename, language/aliases, and capabilities. Approval records the plugin's SHA-256 digest over canonical `JSON.stringify({ manifest, code })` with `manifest` keys fixed in order (`name`, `kind`, `language`, `aliases`, `surfaces`, `capabilities`, `version`, `description`). Because the file path is excluded, renaming or moving a plugin note preserves its approval; any edit to the manifest or code — whether local or synced from Google Drive — changes the hash and immediately disables the plugin until approved again. Revoking uses the same switch without a confirmation dialog.

### Device-local `changed` detection and safe pruning

A synced set of active hashes alone cannot distinguish an edited previously-approved plugin (`changed`) from a newly discovered plugin (`needs-approval`), and naive pruning against cached folder reads could wipe valid approvals in last-writer-wins Cloud State sync (for example when another device approves a new plugin before Drive changes propagate, or when the user switches vaults or types a missing `pluginsFolder`).

To resolve both safely, each device keeps a local map (`markyard:plugin-approval-seen` in `localStorage`, cleared alongside settings on sign-out and account switch) binding each note file id to `{ hash, rootId, folderPath }`. This is an intentional deviation from making catalog status a pure function of synced state; security is unchanged because both `changed` and `needs-approval` remain off and render the same approval notice.

The local map is updated before pruning runs. Pruning updates `approvedPlugins` (non-silently, so removals sync) **only** when:

1. the folder read is complete (`state: "known"`) and resolved (`found`, never `missing` or `unknown`);
2. the read is outside a vault-root or `pluginsFolder`-change transition epoch; and
3. the candidate hash was previously observed by **this device** bound to a plugin note in the same `(rootId, folderPath)` that no longer exists or now has a different hash.

Hashes never observed in the current folder on this device are never pruned.

### Precedence, conflicts, and recovery

- **Built-ins always win**: `resolveFencePlugin` checks built-ins (`mermaid`, `query`, `kanban`) before enabled user plugins. A user plugin claiming a built-in language or alias is marked `shadowed` and cannot run.
- **No order-dependent resolution**: if two or more approved user plugins claim the same language or alias, all of them enter `conflict` and stop rendering.
- **Recovery**: `?noplugins=1` disables all user plugins for the entire page load on that device without mutating synced settings; the **User plugins** switch in **Settings → Plugins** disables them across every device. Built-in plugins continue working under both.

## Plugin note format and Protocol v1

### Note format and catalog

Plugin notes are read exclusively through the shared vault folder-notes watcher (`web/src/useVaultFolderNotes.ts` / `readFolderNotes`) so plugin loading stays decoupled from Google Drive. Each `.md` note must have valid YAML frontmatter containing:

- `name` (required string), `kind: fence` (required), `language` (required non-whitespace string, lower-cased);
- optional `aliases` (non-whitespace strings, lower-cased), `surfaces` (defaults to `["preview"]`; unsupported surfaces are accepted with a warning while runtime registration is always restricted to `["preview"]` — amended December 2026 by [ADR 0010](0010-fence-plugins-render-live-in-the-editor.md) so approved user plugins register on both `["preview", "live-preview"]` and extra surfaces are ignored with a warning), `capabilities` (defaults to `["source"]`; only `source` and `rewrite-own-fence` are valid), `version`, and `description`;
- exactly one column-0 `js` fenced code block (` ```js ` or `~~~js`).

`buildPluginCatalog` (`web/src/pluginCatalog.ts`) maps notes and approval state to deterministic statuses: `enabled`, `needs-approval`, `changed`, `invalid`, `shadowed`, `conflict`, and `off`.

### Host ↔ sandbox protocol (`web/src/pluginProtocol.ts`)

All `postMessage` traffic uses plain objects validated by `parseHostMessage` and `parseSandboxMessage` (`v: 1`, exact keys, bounded sizes: 1 MiB for `code`/`source`/`body`, 2 KiB for `error.message`, up to 256 theme tokens matching `^--(markyard|ui)-[a-z0-9-]+$`). Both sides verify `event.source` against the expected `Window` and drop invalid, unexpected, or out-of-order messages.

- **Host → sandbox**:
  - `init { v: 1, type: "init", rev: 0, code, source, theme }` — sent once on iframe load; the runtime ignores any subsequent `init`, and ignores `update`/`theme` before `init`.
  - `update { v: 1, type: "update", rev, source }` — sent with monotonically increasing `rev` when the fence source changes; the runtime runs the previous cleanup function and invokes `render` again in the same iframe.
  - `theme { v: 1, type: "theme", theme }` — sent when light/dark mode or Custom CSS changes; the runtime updates CSS custom properties, `.dark`, and `color-scheme` on `document.documentElement` in place.
- **Sandbox → host**:
  - `ready { v: 1, type: "ready", rev }` — switches the host from the plain code-block fallback to the visible iframe.
  - `resize { v: 1, type: "resize", height }` — driven by `ResizeObserver`; the host applies the height via CSSOM `iframe.style.setProperty("height", ...)` (preserving the app's zero-inline-style CSP rule), capped at `80%` of `window.innerHeight` with scrolling inside.
  - `propose { v: 1, type: "propose", rev, body }` — accepted only if the plugin declares `rewrite-own-fence`, the note is editable, the fence is byte-exactly spliceable, `rev` matches the host's latest `rev`, and `source` has not changed since the last send. The host normalizes non-empty bodies without a trailing newline (appending `\n` or `\r\n` to match the fence), invokes the latest `FenceHost` `rewrite` callback through a ref (`spliceFence` → `onRewriteNote` → Drive v2 `If-Match` save path per ADR 0006), and forwards the saved result back via `update` with `rev + 1`.
  - `error { v: 1, type: "error", message }` — posted on load failure, missing default export, sync/async render failure, or uncaught `error`/`unhandledrejection`.

Iframes mount lazily via `IntersectionObserver` (`200px` rootMargin; immediately when unavailable), always attempt to load `/plugin-sandbox/?v=<runtime hash>` (online or offline), and show the plain code block until `ready`. When online, a load error, reported `error`, or 5-second `ready` timeout falls back to the plain code block with a `FencePluginError` alert. When offline, a 5-second timeout (or load error) falls back quietly to the plain code block with an "isn't available offline" note and no alert, then retries once when the browser fires `online`.

## Known risks and empirical findings

- **Data leakage through channels CSP does not cover.** The opaque-origin sandbox protects the app origin and Google Drive session, not the data passed into the plugin (`source` and `theme`). Side channels and browser APIs outside CSP (such as WebRTC or timing channels) may still leak data handed to an approved plugin. Explicit per-hash user approval is therefore mandatory, and any future `vault-read` capability will require separate, stronger consent.
- **Off-origin frame navigation (verified).** Browser verification in Chromium against `preview:mock` confirmed that a plugin executing `location.href = "https://example.com"` inside `/plugin-sandbox/` is blocked by the parent document's `default-src 'self'` (which governs `frame-src`), preventing off-origin navigation of the sandbox iframe.
- **Tab freeze risk (accepted).** Browsers may place an opaque-origin sandboxed iframe in the same renderer process as the host page, so a plugin stuck in a synchronous infinite loop can freeze the tab and prevent the host's 5-second timeout from firing. This is accepted for v1 because only user-approved plugins execute; reloading with `?noplugins=1` recovers the session so the user can edit, revoke, or remove the offending note.
- **Offline rendering via immutable HTTP cache (decision #139, implemented in #175).** Browsers never route an `<iframe sandbox="allow-scripts">` (opaque origin) navigation through the app's service worker. Following spike #139, Markyard keeps the iframe model (option B; QuickJS in a Web Worker / option C is shelved) and enables offline rendering by loading `/plugin-sandbox/?v=<runtime hash>`, serving `/plugin-sandbox/` with `Cache-Control: public, max-age=31536000, immutable` on all hosts, and mounting a hidden one-shot warm-up iframe (`PluginSandboxWarmup`) once per online page load when at least one user plugin is enabled so the opaque-origin HTTP cache partition is populated ahead of going offline. Known limits of this approach:
  - **Best-effort HTTP cache**: the browser HTTP cache can be evicted under storage pressure and is not covered by `navigator.storage.persist()`; an offline cache miss falls back quietly to the plain code block with the offline note.
  - **One online load per deploy**: after a deploy that changes the runtime hash, the new `/plugin-sandbox/?v=<hash>` URL is a cache miss offline until the user opens the app once while online (at which point the warm-up iframe populates it).
  - **Platform measurement**: Chromium offline rendering is verified by automated Playwright tests (`pnpm smoke:csp`); Safari on macOS was checked by hand by the maintainer during #139; installed PWA eviction on iOS stays unmeasured.
  - **Template and CSP versioning limit**: `?v=` is derived from the runtime script hash only (`assets/plugin-sandbox-<hash>.js`). A change solely to `web/src/pluginSandboxPage.ts` (the page template) or `SANDBOX_CSP` that leaves the runtime unchanged keeps the same `?v=` URL, so browsers that cached the old page may retain the old page and CSP for up to a year.
  - **Cloudflare `_headers` verification pending deploy**: Cloudflare applying `_headers` `Cache-Control` to `/plugin-sandbox/?v=…` mirrors the existing `/assets/*` rule and has not yet been verified on a live Cloudflare deploy (verify with `curl -sI` after the next deploy).

## Considered and rejected options

- **Declarative host-rendered output model** (running plugin logic in a Web Worker that returns a JSON/VDOM/AST tree rendered by host components): avoids iframe sizing, freeze coupling, and offline SW constraints, but severely limits visual freedom (no Canvas, custom SVG, or third-party charting/diagram libraries) and commits Markyard to designing and maintaining a custom UI schema.
- **Same-origin iframe (`allow-same-origin`) or running vault JS in the app origin**: rejected per ADR 0006 — exposes the Google Drive session and app storage to vault files.
- **`srcdoc` or `blob:` iframe documents for offline support**: rejected because both inherit the embedding app's strict CSP (`default-src 'self'; script-src 'self'`), which blocks `import(blob:)` and inline styles unless the app CSP itself is weakened.
- **Enabling CORS headers (`Access-Control-Allow-Origin`) so Vite module scripts load in an opaque origin**: rejected in favor of a single classic IIFE runtime script that requires no CORS relaxation.
- **Stateless pruning from synced `approvedPlugins` alone**: rejected because cached folder reads, missing folders, vault switches, and Cloud State last-writer-wins races could silently erase valid approvals created on another device.
