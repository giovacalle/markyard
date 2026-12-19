---
status: accepted
---

# Vault storage sits behind a `VaultStore` port; identity is separate and conditional writes are mandatory

Until December 2026 every BFF use case called Google Drive HTTP helpers directly with a Google OAuth access token. Storage, user identity, and the Drive API were coupled together, so Markyard could not run against object storage (Cloudflare R2, MinIO, AWS S3) even though both hosts (Cloudflare Workers and Node 24) already isolate outbound HTTP behind the `Upstream` port.

## Decision

- **One `VaultStore` port.** Storage operations sit behind an Effect v4 `VaultStore` service (`bff/src/application/ports.ts`), beside `StateStore`. Use cases depend only on `VaultStore` and backend-neutral domain types (`bff/src/domain/vault.ts`), never on backend HTTP clients. Handlers construct and provide `VaultStore` after authentication without issuing upstream I/O up front.
- **Optional capabilities on the port.** Features that not every backend supports — `revisions`, `thumbnails`, `fullTextSearch`, `tags`, `trash`, and `changes` (`"delta" | "snapshot"`) — are declared as optional capabilities on `VaultStore` (#107) and reported to the web app through `GET /api/session` (#108), so the client hides or degrades unsupported features cleanly.
- **One backend per deployment (`VAULT_BACKEND`).** The adapter is selected once per deployment via `VAULT_BACKEND` (default `drive` when absent or blank, matched after trimming). Any unknown value fails configuration parsing with 500 `Server misconfigured: invalid VAULT_BACKEND` and never echoes the value. There is no per-user backend choice.
  - While `drive` is the only implemented backend, `host-node/host.mjs` (`BFF_ENV_NAMES`) and deploy templates do not forward `VAULT_BACKEND` yet, so an invalid value is ignored on the Node host while a Worker answers 500. That plumbing lands alongside the S3 backend configuration (#115).
- **Opaque adapter-owned IDs.** File and folder IDs remain opaque strings owned by the active adapter: Drive keeps Google Drive file IDs, and path-based backends (such as S3) will use base64url-encoded vault-relative paths. The web app never decodes IDs.
- **Identity is separate from storage.** Drive deployments keep Google OAuth with the `drive` scope and refresh-token-backed sessions. Non-Drive deployments will sign users in via Google OpenID Connect (`openid email profile`) without requesting Drive access (#114), while keeping `ALLOWED_EMAILS` and the optional state database unchanged.
- **Conditional writes are mandatory for every backend.** Every adapter must enforce compare-and-swap on saves via `If-Match` (generalising [ADR 0002](0002-save-is-a-drive-v2-if-match-compare-and-swap.md) to any backend's ETag). For creates, object and path backends (S3-compatible) must guard against races with `If-None-Match: *` (failing with `NameExists`); Google Drive instead uses a sibling-name check before create, with an accepted narrow race. Backends that ignore or reject conditional write headers (such as Garage or Backblaze B2) are refused with a clear error rather than allowing silent overwrites.
- **Existing BFF invariants hold across adapters.** Every adapter under `bff/src/` stays free of `node:` and Alchemy runtime imports (using `Upstream` and WebCrypto) and passes download and upload bodies through as unread Web `ReadableStream`s ([ADR 0003](0003-bff-on-cloudflare-workers-with-effect-v4.md)).

## Considered and rejected

- **An in-memory `VaultStore` adapter and a port-level contract test suite.** Rejected: the BFF already tests real HTTP behaviour, headers, streaming, and error mapping at the `Upstream` seam (`FakeGoogle`, and later `FakeS3`). Keeping one test seam avoids duplicating storage semantics in a fake adapter that can drift from real backends.
- **Per-user backend selection within one deployment.** Rejected: backend choice determines deployment credentials, OAuth/OIDC scopes, and operational dependencies.
- **Supporting object stores without conditional writes via read-before-write checks.** Rejected: checking an ETag and uploading in two separate requests leaves a race window that can silently lose edits.
