# Markyard

**Your Markdown notes, stored in your Google Drive or S3-compatible object storage — fast, offline-first, and self-hosted on a Cloudflare Worker or in a Docker container.**

[Website](https://markyard.giova.dev) · [Docs](https://markyard.giova.dev/docs) · [Features](#features) · [Choose a host](#choose-a-host) · [Storage](#storage-backends) · [Docker](#self-host-with-docker) · [Cloudflare](#self-host-on-cloudflare-workers) · [Development](#local-development) · [License](#license)

Your notes stay plain `.md` files in your own Google Drive folder (the default) or in an S3-compatible bucket (Cloudflare R2, AWS S3, MinIO)—editable with Google Drive for desktop, Obsidian, or any editor, with zero vendor lock-in. **Markyard** adds a clean web & mobile PWA on top with conflict-safe saves, offline editing, PKM tools (`[[wikilinks]]`, relative note links, backlinks, tasks, templates), image attachments referenced by portable relative paths, Drive version history, rich link previews, and optional multi-device state sync.

## Features

- **Your storage as the single source of truth** — browse, create, rename, move (drag & drop or the **Move** dialog), and delete Markdown files and folders directly in your configured Google Drive folder (including Drive folder shortcuts) or S3-compatible bucket ([Storage backends](#storage-backends)); collapse every folder or flip the sort order from the file tree header.
- **Conflict-safe saves (Compare-and-Swap)** — every backend must enforce `If-Match` ETags on saves (Drive v2 per [ADR 0002](docs/adr/0002-save-is-a-drive-v2-if-match-compare-and-swap.md), generalised to S3 by [ADR 0007](docs/adr/0007-vault-storage-behind-a-vaultstore-port.md)) so edits from another device, Drive for desktop or Drive's own editor are caught instead of silently overwritten (on Drive, a writer that preserves the modification time, such as rclone, can still slip through; see ADR 0002); includes an interactive side-by-side merge view when conflicts occur.
- **Offline-first & Live Vault Sync** — IndexedDB local cache + offline edit queue, optional full-vault offline pinning, and background sync every 60 s (Drive's incremental `changes.list` feed, or vault-index snapshot diffs on S3).
- **Live-Preview Markdown Editor** — warm CodeMirror 6 editor where every note opens directly in one live-preview view with concealed markup, inline GFM tables & checkboxes, syntax highlighting, KaTeX math, Mermaid diagrams, callouts, frontmatter properties, focus/typewriter modes, per-note read-only locks, and a mirror right Document Info sidebar (Outline, Backlinks, Attachments, Stats) ([ADR 0011](docs/adr/0011-editor-is-the-only-note-view.md)).
- **PKM & Productivity** — `[[Wikilinks]]` with autocomplete & backlinks, relative Markdown links between notes (`[x](../other.md#Heading)`) that open in-app and are rewritten when a note is renamed or moved, global **Tasks** dashboard (with tag/folder/status filters and inline checkbox toggling), slash commands (`/`) & `Templates/`, live declarative `` ```query `` blocks ([Templates & Queries guide](docs/templates-and-queries.md)), `` ```kanban `` boards ([Kanban guide](docs/kanban.md)), sandboxed vault-based [User Plugins](docs/user-plugins.md) for custom interactive code blocks, and a `Cmd+K` command palette with full-text search.
- **Portable Image Attachments & Drive Version History** — paste, drop, or pick images uploaded to `_attachments/` by default (or any configured vault-relative path, such as `Assets/Images`; changing it offers to move existing attachments, even offline), inserted as standard relative Markdown paths that other editors understand ([ADR 0008](docs/adr/0008-attachment-references-are-relative-paths.md)), and served same-origin (Drive thumbnails for previews, kept on the device for offline viewing). Obsidian image embeds (`![[image.png]]`, `![[image.png|300]]`) render too. Manage/delete unused attachments from the **Attachments** view or per-note sidebar, run **Convert legacy links** and **Repair links** from **Settings → Vault** to turn old `/api/files/<id>/blob` links and fallback references into note-relative paths, and browse/diff/restore previous Google Drive revisions.
- **SSRF-Safe URL Link Previews** — hover preview cards on external links and inline Notion/Bear-style bookmark cards for standalone URLs, proxied through the BFF to preserve strict CSP.
- **Multi-Account & Vault Picker** — every signed-in Google account picks or creates its own isolated vault folder on first sign-in (in its Google Drive, or under its own prefix in the S3 bucket; set `ALLOWED_EMAILS=*` to allow any Google account), switchable anytime from **Settings**; S3 deployments can instead run single-user [access-code sign-in](#access-code-sign-in-s3-only) with no Google account at all.
- **Configurable Settings, Custom CSS, User Plugins & Optional Multi-Device Cloud Sync** — customize Attachments, Daily notes, Templates, Styles, and Plugins folders (all accept nested vault-relative paths such as `Assets/Images`, `Journal/Daily`, `Meta/Templates`, `Meta/Styles`, and `Meta/Plugins`, matched case-insensitively with exact case preferred, and picked from a searchable list of your vault folders or typed as a new path), theme, link previews, [vault-based Custom CSS](docs/custom-css.md), [User Plugins](docs/user-plugins.md), and [Templates & Declarative Queries](docs/templates-and-queries.md) in **Settings** (`Cmd+K → Open Settings`). Sync vault selection, settings, last opened note, and expanded folders across devices in SQLite, which on S3 also holds the per-account session epoch behind **Sign out everywhere** and (in access-code mode) sign-in failure counters (Cloudflare D1 with `ENABLE_STATE_DB=1` or automatic in code mode, or a file on the Docker volume with `STATE_DB_FILE`); omit it on Google-auth deployments to stay 100% stateless.
- **Security by Design** — full Backend-for-Frontend (BFF): Google OAuth tokens never leave the server (S3 deployments sign in with Google OpenID Connect or a PBKDF2-SHA-256 access code and store no Google token at all), sessions live in AES-256-GCM sealed `HttpOnly` `__Host-` cookies, and the web app runs under a strict `default-src 'self'` Content Security Policy.

## Architecture

```
Browser (PWA: React 19 + Vite+ + Tailwind v4 + CodeMirror 6 + Dexie)
   │  same-origin cookies (__Host-s), strict CSP (default-src 'self')
   ▼
Host: Cloudflare Worker (deployed via Alchemy) or Node 24 container (host-node/, Docker Compose)
   │  both serve the same routes:
   ├── Static assets (web/dist)
   ├── /api/* → BFF (TypeScript + Effect v4) → VaultStore port: Google Drive v2/v3 (OAuth 2.0)
   │                                          or S3-compatible storage (Google OIDC or access-code sign-in)
   └── /api/state → state store (optional for Google auth, required for access-code mode):
                    Cloudflare D1 on the Worker, SQLite file on the Docker volume on the Node host
```

Architecture Decision Records live in [`docs/adr/`](docs/adr/):

- [ADR 0002](docs/adr/0002-save-is-a-drive-v2-if-match-compare-and-swap.md) — Conflict-safe saves via Drive v2 `If-Match` compare-and-swap
- [ADR 0003](docs/adr/0003-bff-on-cloudflare-workers-with-effect-v4.md) — TypeScript + Effect v4 BFF on Cloudflare Workers
- [ADR 0005](docs/adr/0005-second-host-node-24-in-docker.md) — A second host: Node 24 in Docker
- [ADR 0006](docs/adr/0006-fence-plugins-and-user-plugin-sandbox.md) — Fence plugins from an internal registry; user plugins only in a sandboxed iframe
- [ADR 0007](docs/adr/0007-vault-storage-behind-a-vaultstore-port.md) — Vault storage behind a `VaultStore` port; separate identity and mandatory conditional writes
- [ADR 0008](docs/adr/0008-attachment-references-are-relative-paths.md) — Attachment references in Markdown are vault-relative paths resolved in the client
- [ADR 0009](docs/adr/0009-user-plugins-sandbox-and-approvals.md) — User fence plugins: opaque-origin sandbox, CSP, and hash-pinned approvals
- [ADR 0010](docs/adr/0010-fence-plugins-render-live-in-the-editor.md) — Fence plugins render live inside the editor; Preview will be removed in phase 2
- [ADR 0011](docs/adr/0011-editor-is-the-only-note-view.md) — The editor is the only note view; Preview is removed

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

Pick one [storage backend](#storage-backends) per deployment. Google Drive (and S3 with default Google sign-in) needs a [Google OAuth client](#google-oauth-client); S3 with [access-code sign-in](#access-code-sign-in-s3-only) needs no Google account or OAuth client at all.

## Storage backends

Storage sits behind a `VaultStore` port ([ADR 0007](docs/adr/0007-vault-storage-behind-a-vaultstore-port.md)). `VAULT_BACKEND` picks one backend per deployment, on either host:

- **`drive`** (the default when unset or blank): each account's vault is a folder in its own Google Drive, and sign-in is Google OAuth with the `drive` scope.
- **`s3`**: vaults live in one S3-compatible bucket (Cloudflare R2, AWS S3, MinIO), each account confined to `<S3_PREFIX>/<lowercased email>/`. Sign-in defaults to Google OpenID Connect (`AUTH_MODE=google`: `openid email profile`, no Drive access, no Google token in the session, `ALLOWED_EMAILS` still applies), or can use a single-user access code (`AUTH_MODE=code`; see [Access-code sign-in](#access-code-sign-in-s3-only)) with no Google OAuth at all.

Any other value fails with `Server misconfigured: invalid VAULT_BACKEND`. For S3, set these in `.env.docker` or `.env` (commented examples are in both `.env*.example` files):

| Variable | Required | Meaning |
| --- | --- | --- |
| `VAULT_BACKEND` | yes | `s3` |
| `S3_ENDPOINT` | yes | `http(s)` endpoint URL, such as `https://<account-id>.r2.cloudflarestorage.com` |
| `S3_REGION` | yes | Signing region, such as `auto` for R2 |
| `S3_BUCKET` | yes | Bucket name |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | yes | Credentials for the bucket; deployed as Worker secrets on Cloudflare |
| `S3_PREFIX` | no | Key prefix the account folders sit under; omit to use the bucket root |
| `S3_FORCE_PATH_STYLE` | no | `true` or `1` for path-style URLs (common with MinIO); default `false` |

The store must honour conditional writes (`If-Match` on saves, `If-None-Match: *` on creates). Choosing a vault runs a probe first, and a store that ignores or rejects those headers (such as Garage or Backblaze B2) is refused rather than risking silent overwrites.

It must also keep user metadata on folder markers (empty objects whose key ends in `/`), which folder rename, move and delete rely on. The same probe refuses a store that drops it (such as SeaweedFS 4.59).

On the Docker host, `S3_ENDPOINT` may be a private address, such as a MinIO container on the same network. Link previews still cannot reach private addresses.

The BFF reports what the backend supports in `GET /api/session`, and the web app degrades to match. On S3:

- **No version history**: the button and palette command are hidden.
- **No thumbnails**: previews load the full image (still same-origin and cached for offline use).
- **No server full-text search**: `Cmd+K` searches cached notes and suggests pinning the vault offline to search every note.
- **Snapshot sync**: background sync diffs the vault index instead of following a change feed.
- **Trash is a folder**: deleted notes, folders and attachments move to a hidden `.trash/` in the bucket, recoverable from storage, not from the app.
- **Attachment tags** live in a `.markyard-attachments.json` file in the attachments folder. A Drive deployment can write that file with **Settings → Vault → Export attachment tags** before moving.
- **Sign out everywhere** appears in the account menu whenever the state store is bound (`STATE_DB_FILE`, `ENABLE_STATE_DB=1`, or automatically in code mode): it bumps a per-account session epoch stored there.

### Access-code sign-in (S3 only)

An S3 deployment can sign in a single owner with an access code instead of Google OAuth (`VAULT_BACKEND=s3` and `AUTH_MODE=code`). Setting `AUTH_MODE=code` with the `drive` backend fails at startup (`invalid AUTH_MODE`). In code mode, `ALLOWED_EMAILS`, `GOOGLE_CLIENT_ID`, and `GOOGLE_CLIENT_SECRET` are not needed.

1. **Generate the hash** (minimum 12 characters):

   ```sh
   printf '%s' 'your-long-access-code' | pnpm -s hash-access-code
   ```

   This prints `pbkdf2-sha256$100000$<salt-b64>$<hash-b64>` using a random 16-byte salt and 100,000 PBKDF2-SHA-256 iterations (the Cloudflare Workers cap). The BFF verifies candidate codes in constant time with WebCrypto and never stores or logs the plaintext code.

2. **Set the code-mode variables** alongside `PUBLIC_ORIGIN`, `COOKIE_KEYS`, `VAULT_BACKEND=s3`, and `S3_*`:

   | Variable | Required | Meaning |
   | --- | --- | --- |
   | `AUTH_MODE` | yes | `code` (omit or `google` for Google OIDC) |
   | `OWNER_EMAIL` | yes | Owner identifier used as the S3 prefix (`<S3_PREFIX>/<lowercased email>/`), state-store key, session epoch key, and browser cache key — reusing the same email keeps data written under Google OIDC reachable |
   | `ACCESS_CODE_HASH` | yes | Output of `pnpm -s hash-access-code`; deployed as a Worker secret on Cloudflare |

   **Quoting `$` in Docker Compose:** Docker Compose expands `$...` in unquoted `env_file` values (`.env.docker`). Either wrap the value in single quotes (`ACCESS_CODE_HASH='pbkdf2-sha256$100000$...'`) or escape every `$` as `$$` (`ACCESS_CODE_HASH=pbkdf2-sha256$$100000$$...`).

3. **Bind `STATE_DB`:** code mode requires the SQLite/D1 state store for brute-force rate limiting and session epochs — startup fails with `Server misconfigured: missing STATE_DB` without it.
   - **Docker:** set `STATE_DB_FILE=/data/markyard.db` in `.env.docker`.
   - **Cloudflare Workers:** `alchemy.run.ts` automatically provisions and migrates the D1 database when `VAULT_BACKEND=s3` and `AUTH_MODE=code` (even if `ENABLE_STATE_DB` is unset).

**Rate limits and reverse proxies:** failed attempts on `POST /api/auth/code` are limited to **5 per client IP** and **50 overall** per 15-minute window; once a limit is reached, the endpoint answers `429` with a `Retry-After` header before hashing. A successful sign-in clears that IP's failure bucket. On Cloudflare Workers the client IP is read from `CF-Connecting-IP`; on the Node/Docker host it is the TCP socket peer address (forged `CF-Connecting-IP` headers are ignored). Behind a reverse proxy such as Caddy or Tailscale Serve, the Node host sees the proxy as the peer, so all clients share one IP bucket (the 5-per-IP and 50-overall limits still hold).

**Session lifetimes:** the sign-in screen has a **Remember me** checkbox. Checked, it sets a 30-day `__Host-s` cookie with daily sliding renewal; unchecked, it issues a browser-session cookie (no `Max-Age`) capped at 24 hours on the server with no renewal. **Sign out everywhere** bumps the epoch in `STATE_DB` and immediately invalidates existing cookies.

## Google OAuth client

1. In [Google Cloud Console](https://console.cloud.google.com/), create or pick a project and, for the Drive backend, enable the **Google Drive API** (APIs & Services → Library). The S3 backend only needs Google sign-in.
2. Configure the **OAuth consent screen**: user type **External**, publishing status **Testing**, and add every Google account that will sign in as a **test user**. Testing mode avoids Google's verification for personal use (see [Privacy & Google API Notice](#privacy--google-api-notice)). On the Drive backend, Google expires refresh tokens of Testing-mode apps after 7 days, so expect to sign in again about once a week; S3 sessions keep no refresh token and slide over 30 days instead.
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
| `ALLOWED_EMAILS` | Google auth | Comma-separated Google accounts allowed to sign in; `*` allows any (omit when `VAULT_BACKEND=s3` and `AUTH_MODE=code`) |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google auth | The [OAuth client](#google-oauth-client) (omit when `VAULT_BACKEND=s3` and `AUTH_MODE=code`) |
| `COOKIE_KEYS` | yes | `<version>:<64 hex>` keys that seal the session cookie; keep them across upgrades or everyone is signed out ([rotation](#cookie-key-rotation)) |
| `STATE_DB_FILE` | code auth | Set to `/data/markyard.db` for state sync; **required** when `AUTH_MODE=code` |
| `VAULT_BACKEND`, `S3_*` | no | Omit for Google Drive; see [Storage backends](#storage-backends) for S3 |
| `AUTH_MODE`, `OWNER_EMAIL`, `ACCESS_CODE_HASH` | no | Single-user code sign-in on S3 ([Access-code sign-in](#access-code-sign-in-s3-only)); quote `ACCESS_CODE_HASH` in single quotes or double `$` as `$$` |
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

Set `STATE_DB_FILE=/data/markyard.db` in `.env.docker` and run `docker compose up -d` (required when `AUTH_MODE=code`, optional otherwise). The file lives in the `markyard-data` volume, so it survives restarts and upgrades; **Settings** then shows sync as *Active*. It stores UI preferences, the per-account session epoch (on S3), and short-lived failed-attempt counters (in code mode), never note contents. `docker compose down -v` deletes the volume.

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
   | `ALLOWED_EMAILS` | Google auth | Comma-separated Google accounts allowed to sign in; `*` allows any (omit when `VAULT_BACKEND=s3` and `AUTH_MODE=code`) |
   | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google auth | The [OAuth client](#google-oauth-client); deployed as Worker secrets (omit when `VAULT_BACKEND=s3` and `AUTH_MODE=code`) |
   | `COOKIE_KEYS` | yes | `<version>:<64 hex>` keys that seal the session cookie; deployed as a Worker secret ([rotation](#cookie-key-rotation)) |
   | `CUSTOM_DOMAIN` | no | A hostname in one of your Cloudflare zones, attached on `--stage prod` deploys; omit to serve on `*.workers.dev` |
   | `ENABLE_STATE_DB` | no | `1` provisions and migrates a Cloudflare D1 database for state sync; provisioned automatically when `VAULT_BACKEND=s3` and `AUTH_MODE=code` |
   | `VAULT_BACKEND`, `S3_*` | no | Omit for Google Drive; see [Storage backends](#storage-backends) for S3 |
   | `AUTH_MODE`, `OWNER_EMAIL`, `ACCESS_CODE_HASH` | no | Single-user code sign-in on S3 ([Access-code sign-in](#access-code-sign-in-s3-only)); `ACCESS_CODE_HASH` is deployed as a Worker secret |

   When using Google sign-in, add `${PUBLIC_ORIGIN}/api/auth/callback` to the OAuth client's redirect URIs.

3. Build and deploy:

   ```sh
   pnpm build
   pnpm exec alchemy deploy --stage prod
   ```

   The deploy prints the Worker URLs. To upgrade, `git pull && pnpm install`, then run step 3 again.

## Cookie key rotation

`COOKIE_KEYS` takes several comma-separated versioned keys, for example `1:<old 64 hex>,2:<new 64 hex>`. The highest version seals new session cookies; a cookie sealed with any listed version still opens.

1. Add a key with a higher version next to the current one, then restart (`docker compose up -d`) or redeploy.
2. Leave both keys in place while signed-in devices pick up the new key. A device's cookie is sealed again on its first request after its Google access token expires (about an hour, on Drive) or once its session is a day old (on S3), and an unused cookie expires after 30 days, so 30 days covers every device.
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
| `pnpm preview:mock` | Serve built `web/dist` (`:4173`) with production CSP and a fixture `/api` (`--auth-mode code` previews code sign-in); `GET /__mock/csp-reports` lists CSP violations |
| `pnpm -s hash-access-code` | Read an access code (12+ chars) from stdin and print `ACCESS_CODE_HASH` for `AUTH_MODE=code` |
| `pnpm smoke` | Build, serve `web/dist` with the fixture `/api` on a free port, and run the request and CSP-report smoke matrix |
| `pnpm smoke:csp` | Run the headless Chromium CSP end-to-end check against the built `web/dist` (requires `pnpm build` first) |
| `pnpm smoke --target <url>` | Run the host smoke matrix against a running host, such as the Docker container (`http://localhost:8080`); add `--compressed` for the container, to check its compressed files too |
| `pnpm test:scripts` | Run local script and Node host tests (`scripts/`, `host-node/`) |
| `pnpm build` | Build production web bundle (`web/dist`) and verify BFF types/lint |
| `pnpm check:web` | Format, lint, and typecheck `web/` |
| `pnpm test:web` | Run Web test suite |
| `pnpm check:bff` | Format, lint, and typecheck `bff/` |
| `pnpm test:bff` | Run BFF test suite |

## Privacy & Google API Notice

Markyard is designed to be **self-hosted**: your Cloudflare Worker or Docker container talks directly to Google Drive or to your S3-compatible bucket using your own credentials, and no data is sent to the project author or any third-party analytics service. OAuth tokens remain server-side in AES-256-GCM sealed `HttpOnly` cookies, and the state store (Cloudflare D1 or SQLite) holds UI preferences, per-account session epochs (on S3), and short-lived failed-attempt counters (in access-code mode) — never note contents or plaintext access codes.

On the Drive backend, Markyard requests the `https://www.googleapis.com/auth/drive` scope; on S3 with Google sign-in it requests only `openid email profile`, and on S3 with `AUTH_MODE=code` it calls no Google APIs at all. The Drive scope lets it read and edit existing Markdown files in your chosen vault folder. For personal use, keeping your Google Cloud OAuth consent screen in **Testing** mode (with test users matching `ALLOWED_EMAILS`) avoids public OAuth verification. If you operate a public multi-user instance, you are responsible for completing Google OAuth verification, publishing a Privacy Policy, and complying with the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy) (including the Limited Use requirements).

## Disclaimer & Trademarks

Markyard is an independent open-source project and is not affiliated with, endorsed by, or sponsored by Google LLC. Google and Google Drive are trademarks of Google LLC. Cloudflare, Docker, Tailscale, Obsidian, and any other product names mentioned are trademarks of their respective owners.

Markyard is provided "as is" under the [MIT License](LICENSE), without warranty of any kind.

## License

[MIT](LICENSE)
