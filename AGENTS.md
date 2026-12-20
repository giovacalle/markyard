# markyard

Self-hosted Markdown notes PWA backed by Google Drive, served by a TypeScript + Effect v4 BFF on Cloudflare Workers (deployed with Alchemy) or on a Node 24 Docker host (`host-node/`, ADR 0005). See `README.md` and `docs/adr/` for architecture and constraints.

## Architecture invariants

- **BFF (`bff/`, ADR 0003)**:
  - Keep `bff/src/` free of `node:` imports and free of `alchemy` / `@alchemy.run/cloudflare` runtime imports (`alchemy.run.ts` is the only file that imports Alchemy).
  - File downloads/uploads and binary proxies stream unread Web `ReadableStream` bodies without buffering on the JS heap.
  - Saves use Google Drive v2 `If-Match` ETags (ADR 0002).
  - Optional Cloudflare D1 (`STATE_DB`) is duck-typed and gracefully disabled when unbound.
- **Web (`web/`)**:
  - **ui-sdk first** (ADR 0004): build every interactive widget (select, menu, toggle, switch, list, popup, toast, ...) on the matching `@ui-sdk/react` component, starting from `web/node_modules/@ui-sdk/react/docs/llms.txt`. Plain buttons and standalone text inputs stay native; anything else off ui-sdk states why in the commit body.
  - Strict Content Security Policy (`web/public/_headers`): `default-src 'self'`. Zero JSX `style={...}`, zero `setAttribute("style", ...)`, zero inline `<style>` tags (use CSSOM `element.style.setProperty(...)` or `adoptedStyleSheets` when dynamic positioning/styles are required).
    - Enforced by `scripts/check-csp-source.mjs` during `pnpm check:web` (checks `style={`, `<style`, `setAttribute("style"`, `createElement("style")`; skips comment lines and test files).
  - Keep `skipHtml` enabled in `Preview.tsx` and keep `web/public/sw.js` precaching lean.

## Review

Reviewing or writing a change: apply the rules in `CODING_STANDARDS.md`.

## Commands

Prerequisites: Node 24, `pnpm`.

- Dev (Worker on `:8787`, Vite+ on `:5173` proxying `/api`): `pnpm dev`
  - Reads a root `.env` (git-ignored; see `.env.example`).
- Production build (web bundle + BFF check): `pnpm build`
- Web check / test: `pnpm check:web`, `pnpm test:web`
- BFF check / test: `pnpm check:bff`, `pnpm test:bff`
- Script tests: `pnpm test:scripts`
- A web test fails only under load: reproduce it as in `docs/agents/testing.md`.
- Whole-app smoke check: `pnpm smoke`
- CSP end-to-end check against the built app (requires `pnpm build` first): `pnpm smoke:csp`
- Local-only Worker run (no Cloudflare state writes, port 8788):
  `ALCHEMY_LOCAL_STATE=1 BFF_DEV_PORT=8788 pnpm exec alchemy dev --stage local`
- Signed-in UI checks without OAuth: `pnpm build && pnpm preview:mock` (serves `web/dist` with the production CSP and a fixture `/api`; `GET /__mock/csp-reports` lists CSP violations seen).

## Deploy

Once changes are tested, committed, and pushed to `origin/main`:

```sh
pnpm install --frozen-lockfile && pnpm build && NODE_OPTIONS="--dns-result-order=ipv4first" pnpm exec alchemy deploy --stage prod --yes
```

## Agent skills

- Issue tracker conventions: `docs/agents/issue-tracker.md`
- Triage labels: `docs/agents/triage-labels.md`
- Domain docs (`docs/adr/`): `docs/agents/domain.md`
