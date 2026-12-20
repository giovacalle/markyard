# Markyard

**Your Markdown notes, stored in your Google Drive — fast, offline-first, and self-hosted on a Cloudflare Worker or in a Docker container.**

[Website](https://markyard.giova.dev) · [Docs](https://markyard.giova.dev/docs) · [Features](#features) · [Choose a host](#choose-a-host) · [Docker](#self-host-with-docker) · [Cloudflare](#self-host-on-cloudflare-workers) · [Development](#local-development) · [License](#license)

Your notes stay plain `.md` files in your own Google Drive folder—editable with Google Drive for desktop, Obsidian, or any editor, with zero vendor lock-in. **Markyard** adds a clean web & mobile PWA on top with conflict-safe saves, offline editing, PKM tools (`[[wikilinks]]`, backlinks, tasks, templates), inline image attachments, Drive version history, rich link previews, and optional multi-device state sync.

## Features

- **Google Drive as the single source of truth** — browse, create, rename, move (drag & drop or dialog), and delete Markdown files and folders directly in your configured Drive folder, including Drive folder shortcuts; collapse every folder or flip the sort order from the file tree header.
- **Conflict-safe saves (Compare-and-Swap)** — saves use Drive v2 `If-Match` ETags ([ADR 0002](docs/adr/0002-save-is-a-drive-v2-if-match-compare-and-swap.md)) so edits from another device, Drive for desktop or Drive's own editor are caught instead of silently overwritten (a writer that preserves the modification time, such as rclone, can still slip through; see the ADR); includes an interactive side-by-side merge view when conflicts occur.
- **Offline-first & Live Drive Sync** — IndexedDB local cache + offline edit queue, optional full-vault offline pinning, and incremental `changes.list` background sync.
- **Markdown Editor & Rich Preview** — warm CodeMirror 6 editor with instant Preview switching, GFM tables & checkboxes, syntax highlighting, KaTeX math, Mermaid diagrams, callouts, frontmatter properties, focus/typewriter/read-only modes, and a mirror right Document Info sidebar (Outline, Backlinks, Attachments, Stats).
- **PKM & Productivity** — `[[Wikilinks]]` with autocomplete & backlinks, global **Tasks** dashboard (with tag/folder/status filters and inline checkbox toggling), slash commands (`/`) & `Templates/`, live declarative `` ```query `` blocks ([Templates & Queries guide](docs/templates-and-queries.md)), `` ```kanban `` boards ([Kanban guide](docs/kanban.md)), sandboxed vault-based [User Plugins](docs/user-plugins.md) for custom Preview blocks, and a `Cmd+K` command palette with full-text search.
- **Inline Image Attachments & Drive Version History** — paste, drop, or pick images uploaded to `_attachments/` by default (or any configured vault-relative path, such as `Assets/Images`; changing it offers to move existing attachments, even offline) and served same-origin (Drive thumbnails for previews, kept on the device for offline viewing), manage/delete unused attachments from the **Attachments** view or per-note sidebar, and browse/diff/restore previous Google Drive revisions.
- **SSRF-Safe URL Link Previews** — hover preview cards on external links and inline Notion/Bear-style bookmark cards for standalone URLs in Preview mode, proxied through the BFF to preserve strict CSP.
- **Multi-Account & Vault Picker** — every signed-in Google account picks or creates its own isolated Drive vault folder on first sign-in (set `ALLOWED_EMAILS=*` to allow any Google account), switchable anytime from **Settings**.
- **Configurable Settings, Custom CSS, User Plugins & Optional Multi-Device Cloud Sync** — customize Attachments, Daily notes, Templates, Styles, and Plugins folders (all accept nested vault-relative paths such as `Assets/Images`, `Journal/Daily`, `Meta/Templates`, `Meta/Styles`, and `Meta/Plugins`, matched case-insensitively with exact case preferred, and picked from a searchable list of your vault folders or typed as a new path), default open mode, theme, link previews, [vault-based Custom CSS](docs/custom-css.md), [User Plugins](docs/user-plugins.md), and [Templates & Declarative Queries](docs/templates-and-queries.md) in **Settings** (`Cmd+K → Open Settings`). Sync vault selection, settings, last opened note, and expanded folders across devices in SQLite (Cloudflare D1 with `ENABLE_STATE_DB=1`, or a file on the Docker volume with `STATE_DB_FILE`); omit it to stay 100% stateless.
- **Security by Design** — full Backend-for-Frontend (BFF): Google OAuth tokens never leave the server, sessions live in AES-256-GCM sealed `HttpOnly` `__Host-` cookies, and the web app runs under a strict `default-src 'self'` Content Security Policy.

## Architecture

```
Browser (PWA: React 19 + Vite+ + Tailwind v4 + CodeMirror 6 + Dexie)
   │  same-origin cookies (__Host-s), strict CSP (default-src 'self')
   ▼
Host: Cloudflare Worker (deployed via Alchemy) or Node 24 container (host-node/, Docker Compose)
   │  both serve the same routes:
   ├── Static assets (web/dist)
   ├── /api/* → BFF (TypeScript + Effect v4) → Google Drive v2/v3 & OAuth 2.0
   └── /api/state → optional state store: Cloudflare D1 on the Worker,
                    a SQLite file on the Docker volume on the Node host
```

Architecture Decision Records live in [`docs/adr/`](docs/adr/):

- [ADR 0002](docs/adr/0002-save-is-a-drive-v2-if-match-compare-and-swap.md) — Conflict-safe saves via Drive v2 `If-Match` compare-and-swap
- [ADR 0003](docs/adr/0003-bff-on-cloudflare-workers-with-effect-v4.md) — TypeScript + Effect v4 BFF on Cloudflare Workers
- [ADR 0005](docs/adr/0005-second-host-node-24-in-docker.md) — A second host: Node 24 in Docker
- [ADR 0006](docs/adr/0006-fence-plugins-and-user-plugin-sandbox.md) — Fence plugins from an internal registry; user plugins only in a sandboxed iframe
- [ADR 0007](docs/adr/0007-vault-storage-behind-a-vaultstore-port.md) — Vault storage behind a `VaultStore` port; separate identity and mandatory conditional writes
- [ADR 0009](docs/adr/0009-user-plugins-sandbox-and-approvals.md) — User fence plugins: opaque-origin sandbox, CSP, and hash-pinned approvals

User guides (writing, wikilinks, queries, templates, Custom CSS, shortcuts, sync) live at [markyard.giova.dev/docs](https://markyard.giova.dev/docs).

## Choose a host

Both hosts run the same BFF and web app, so the features are identical. Pick by where you want it to run.

| | Docker | Cloudflare Workers |
| --- | --- | --- |
| You need | Docker with Compose v2 | Node.js 24+, pnpm, a Cloudflare account on the **Workers Paid** plan ([why](#self-host-on-cloudflare-workers)) |
| Runs on | Your laptop, a VPS, or a homelab | Cloudflare's network |
| HTTPS | Your reverse proxy (Caddy, Tailscale Serve), or `localhost` only | Provided, on `*.workers.dev` or your Cloudflare zone |
| Optional state sync | A SQLite file on a Docker volume (`STATE_DB_FILE`) | Cloudflare D1 (`ENABLE_STATE_DB=1`) |
| Config file | `.env.docker` | `.env` |
| Upgrade | `git pull && docker compose up -d --build` | `git pull && pnpm install && pnpm build && pnpm exec alchemy deploy --stage prod` |

Either way you first need a [Google OAuth client](#google-oauth-client).

## Google OAuth client

1. In [Google Cloud Console](https://console.cloud.google.com/), create or pick a project and enable the **Google Drive API** (APIs & Services → Library).
2. Configure the **OAuth consent screen**: user type **External**, publishing status **Testing**, and add every Google account that will sign in as a **test user**. Testing mode avoids Google's verification for personal use (see [Privacy & Google API Notice](#privacy--google-api-notice)). Google expires refresh tokens of Testing-mode apps after 7 days, so expect to sign in again about once a week.
3. Under **Credentials**, create an **OAuth client ID** of type **Web application** and copy the client ID and secret.
4. Add `${PUBLIC_ORIGIN}/api/auth/callback` to **Authorized redirect URIs**, one entry per origin you will open Markyard on:

   | Setup | Redirect URI |
   | --- | --- |
   | Docker on your machine | `http://localhost:8080/api/auth/callback` |
   | Local development (`pnpm dev`) | `http://localhost:5173/api/auth/callback` |
   | Docker behind HTTPS, or Cloudflare | `https://notes.example.com/api/auth/callback` (or your `*.workers.dev` / `*.ts.net` origin) |

   Google rejects a sign-in whose redirect URI is not on this list exactly (`redirect_uri_mismatch`), port included.

## Self-host with Docker

The container runs the same BFF on Node 24 ([ADR 0005](docs/adr/0005-second-host-node-24-in-docker.md)). It is built from source; no image is published.

### Configure and start

The container is published on `127.0.0.1` only, so it is reachable from the same machine. For the reverse-proxy setup below, run the proxy on the same host as the container, or set `MARKYARD_BIND` deliberately (see [below](#docker-published-port)).

```sh
git clone https://github.com/giovacalle/markyard.git && cd markyard
cp .env.docker.example .env.docker
echo "1:$(openssl rand -hex 32)"   # paste as COOKIE_KEYS
${EDITOR:-vi} .env.docker
docker compose up -d --build
```

`COOKIE_KEYS` ships empty on purpose: until you set it, every `/api/*` request (including the `/api/health` check) answers 500 and `docker compose ps` shows the container unhealthy, so a copy left unfilled never runs with a known key.

| Variable (`.env.docker`) | Required | Meaning |
| --- | --- | --- |
| `PUBLIC_ORIGIN` | yes | The origin the browser uses, no trailing slash: `http://localhost:8080`, or your HTTPS origin behind a proxy |
| `ALLOWED_EMAILS` | yes | Comma-separated Google accounts allowed to sign in; `*` allows any |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | yes | The [OAuth client](#google-oauth-client) |
| `COOKIE_KEYS` | yes | `<version>:<64 hex>` keys that seal the session cookie; keep them across upgrades or everyone is signed out ([rotation](#cookie-key-rotation)) |
| `STATE_DB_FILE` | no | Set to `/data/markyard.db` to turn on state sync |
| `PORT`, `HOST` | no | Listen address inside the container (default `8080`, `0.0.0.0`); leave them unless you change the image |

<a id="docker-published-port"></a>`MARKYARD_PORT` (default `8080`) sets the published host port and `MARKYARD_BIND` (default `127.0.0.1`) the host interface it is published on. Compose reads both from your shell or from a `.env` file next to `docker-compose.yml`, not from `.env.docker`. `MARKYARD_BIND=0.0.0.0` exposes the port on all interfaces; Docker's port publishing bypasses host firewalls such as ufw, so do this only when you mean it.

`docker compose logs -f` shows one access-log line per request; `docker compose ps` shows the health check. `pnpm smoke --target http://localhost:8080` runs the host smoke checks against the running container (needs Node.js 24, pnpm, and `pnpm install` in the clone).

### Supported setups

Exactly two setups can sign in:

1. **`http://localhost`**: Markyard on the machine you browse from. Set `PUBLIC_ORIGIN=http://localhost:8080` and open that URL.
2. **HTTPS through a reverse proxy**: a VPS or homelab. The proxy terminates TLS and forwards to the container; `PUBLIC_ORIGIN` is the public HTTPS origin. Run the proxy on the same host: the container is published on loopback by default, so plain HTTP never reaches the network.

   **Caddy** (automatic Let's Encrypt; point a DNS record at the server and open ports 80 and 443), in `/etc/caddy/Caddyfile`:

   ```
   notes.example.com {
   	reverse_proxy 127.0.0.1:8080
   }
   ```

   **Tailscale Serve** (reachable only from your tailnet; enable MagicDNS and HTTPS certificates in the Tailscale admin console):

   ```sh
   tailscale serve --bg 8080
   ```

   It prints `https://<machine>.<tailnet>.ts.net`; use that as `PUBLIC_ORIGIN` and in the OAuth redirect URI.

   After changing `PUBLIC_ORIGIN`, run `docker compose up -d` again.

**A plain-HTTP LAN address such as `http://192.168.1.10:8080` cannot work.** The session cookie is `__Host-s` with the `Secure` attribute, which browsers store only over HTTPS or on `localhost`, and Google refuses OAuth redirect URIs that are plain HTTP or a bare IP unless the host is `localhost`. Use one of the two setups above.

### Optional state sync

Set `STATE_DB_FILE=/data/markyard.db` in `.env.docker` and run `docker compose up -d`. The file lives in the `markyard-data` volume, so it survives restarts and upgrades; **Settings** then shows sync as *Active*. It stores UI preferences and (for OpenID Connect sessions) the per-account session epoch, never note contents. `docker compose down -v` deletes the volume.

### Upgrade

```sh
git pull
docker compose up -d --build
```

Sessions survive as long as `COOKIE_KEYS` stays the same, and the state volume is kept.

## Self-host on Cloudflare Workers

The design assumes the **Workers Paid** plan ([ADR 0001](docs/adr/0001-bff-on-cloudflare-workers-with-workers-rs.md)): the Free plan allows 10 ms of CPU per request, and cold starts of the earlier Rust Worker measured 9-15 ms. The current TypeScript Worker has not been measured against that limit yet ([ADR 0003](docs/adr/0003-bff-on-cloudflare-workers-with-effect-v4.md)). Deploys go through [Alchemy](https://alchemy.run), which keeps its state on your Cloudflare account.

1. Clone, install, and sign Alchemy in to Cloudflare:

   ```sh
   git clone https://github.com/giovacalle/markyard.git && cd markyard
   pnpm install
   pnpm exec alchemy login
   ```

2. Create `.env` from `.env.example` and fill it in:

   ```sh
   cp .env.example .env
   echo "1:$(openssl rand -hex 32)"   # paste as COOKIE_KEYS
   ```

   Replace the all-zero `COOKIE_KEYS` placeholder from `.env.example`: it is a valid key, and it is public.

   | Variable (`.env`) | Required | Meaning |
   | --- | --- | --- |
   | `PUBLIC_ORIGIN` | yes | `https://notes.example.com`, or your `https://<worker>.<account>.workers.dev` URL, no trailing slash |
   | `ALLOWED_EMAILS` | yes | Comma-separated Google accounts allowed to sign in; `*` allows any |
   | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | yes | The [OAuth client](#google-oauth-client); deployed as Worker secrets |
   | `COOKIE_KEYS` | yes | `<version>:<64 hex>` keys that seal the session cookie; deployed as a Worker secret ([rotation](#cookie-key-rotation)) |
   | `CUSTOM_DOMAIN` | no | A hostname in one of your Cloudflare zones, attached on `--stage prod` deploys; omit to serve on `*.workers.dev` |
   | `ENABLE_STATE_DB` | no | `1` provisions and migrates a Cloudflare D1 database for state sync; omit to stay stateless |

   Add `${PUBLIC_ORIGIN}/api/auth/callback` to the OAuth client's redirect URIs.

3. Build and deploy:

   ```sh
   pnpm build
   pnpm exec alchemy deploy --stage prod
   ```

   The deploy prints the Worker URLs. To upgrade, `git pull && pnpm install`, then run step 3 again.

## Cookie key rotation

`COOKIE_KEYS` takes several comma-separated versioned keys, for example `1:<old 64 hex>,2:<new 64 hex>`. The highest version seals new session cookies; a cookie sealed with any listed version still opens.

1. Add a key with a higher version next to the current one, then restart (`docker compose up -d`) or redeploy.
2. Leave both keys in place while signed-in devices pick up the new key. A device's cookie is sealed again on its first request after its Google access token expires (about an hour), and an unused cookie expires after 30 days, so 30 days covers every device.
3. Remove the old key and restart or redeploy again. A device whose cookie still uses the old key signs in again.

## Local development

Development runs the Worker locally through Alchemy, so it needs Node.js 24+, pnpm, and the Alchemy sign-in from the Cloudflare steps above (`pnpm exec alchemy login`).

1. `pnpm install`
2. `cp .env.example .env`, fill it in (`PUBLIC_ORIGIN=http://localhost:5173`), and add `http://localhost:5173/api/auth/callback` to the OAuth client.
3. `pnpm dev` starts the Worker on `:8787` and Vite+ on `:5173`, which proxies `/api`. Open `http://localhost:5173`.

To check the signed-in UI without Google OAuth, run `pnpm build && pnpm preview:mock`. Contributor rules are in [`AGENTS.md`](AGENTS.md) and [`CODING_STANDARDS.md`](CODING_STANDARDS.md).

### Scripts

| Command | Description |
| --- | --- |
| `pnpm dev` | Run local Alchemy Worker (`:8787`) and Vite+ dev server (`:5173`) |
| `pnpm preview:mock` | Serve built `web/dist` (`:4173`) with production CSP and a fixture `/api`; `GET /__mock/csp-reports` lists CSP violations |
| `pnpm smoke` | Build, serve `web/dist` with the fixture `/api` on a free port, and run the request and CSP-report smoke matrix |
| `pnpm smoke:csp` | Run the headless Chromium CSP end-to-end check against the built `web/dist` (requires `pnpm build` first) |
| `pnpm smoke --target <url>` | Run the host smoke matrix against a running host, such as the Docker container (`http://localhost:8080`) |
| `pnpm test:scripts` | Run local script and Node host tests (`scripts/`, `host-node/`) |
| `pnpm build` | Build production web bundle (`web/dist`) and verify BFF types/lint |
| `pnpm check:web` | Format, lint, and typecheck `web/` |
| `pnpm test:web` | Run Web test suite |
| `pnpm check:bff` | Format, lint, and typecheck `bff/` |
| `pnpm test:bff` | Run BFF test suite |

## Privacy & Google API Notice

Markyard is designed to be **self-hosted**: your Cloudflare Worker or Docker container talks directly to Google Drive using your own Google Cloud OAuth credentials, and no data is sent to the project author or any third-party analytics service. OAuth tokens remain server-side in AES-256-GCM sealed `HttpOnly` cookies, and optional state sync (Cloudflare D1 or SQLite) stores only UI preferences (never note contents).

Markyard requests the `https://www.googleapis.com/auth/drive` scope so it can read and edit existing Markdown files in your chosen vault folder. For personal use, keeping your Google Cloud OAuth consent screen in **Testing** mode (with test users matching `ALLOWED_EMAILS`) avoids public OAuth verification. If you operate a public multi-user instance, you are responsible for completing Google OAuth verification, publishing a Privacy Policy, and complying with the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy) (including the Limited Use requirements).

## Disclaimer & Trademarks

Markyard is an independent open-source project and is not affiliated with, endorsed by, or sponsored by Google LLC. Google and Google Drive are trademarks of Google LLC. Cloudflare, Docker, Tailscale, Obsidian, and any other product names mentioned are trademarks of their respective owners.

Markyard is provided "as is" under the [MIT License](LICENSE), without warranty of any kind.

## License

[MIT](LICENSE)
