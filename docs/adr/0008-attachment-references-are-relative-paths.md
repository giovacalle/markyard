---
status: accepted
---

# Attachment references in Markdown are vault-relative paths resolved in the client

Until December 2026 every image pasted, dropped, or inserted into a note was written as `![alt](/api/files/<id>/blob)` using the active backend's opaque file ID. That tied note content to Google Drive file IDs: notes became non-portable across Markdown tools and could not migrate cleanly to path-based backends such as S3 ([ADR 0007](0007-vault-storage-behind-a-vaultstore-port.md)).

## Decision

- **Uploads write standard relative Markdown links.** Uploading an image inserts `![stem](<relative path from note dir to <attachmentsFolder>/<name>>)` using the sanitized filename stem as alt text. Paths containing whitespace or parentheses are wrapped in CommonMark angle brackets (`![My Shot](<../_attachments/My Shot.png>)`) rather than percent-encoded, keeping Markdown readable. When the note's directory is not yet known, uploads fall back to a vault-root path (`/_attachments/name.png`). Combined with unique generated attachment names (#109), new uploads have deterministic, collision-free paths.
- **Deterministic client-side resolution.** Both Preview and Editor live previews resolve Markdown image references in the browser through one pure resolver (`web/src/attachmentResolver.ts`) against `GET /api/vault/index`, fetched lazily only when a note contains a non-legacy, non-external image reference:
  1. **Legacy pass-through:** `/api/files/<id>/blob` and `/api/files/<id>/thumb` (with optional query/fragment) pass through unchanged so existing Drive notes continue to render without migration.
  2. **Note-relative path** (skipped for `/`-rooted paths or when the note directory is unknown).
  3. **Vault-root path** (leading `/` always means the vault root, never the web origin).
  4. **File name in the configured attachments folder** (`settings.attachmentsFolder`).
  5. **Unique file name across the vault** (only when unambiguously matching one image).
  - **Normalization & security:** Angle brackets are stripped, query/fragment suffixes are ignored during lookup, and valid UTF-8 percent-escapes are decoded while leaving literal `%` intact. Any path whose `..` segments escape above the vault root resolves immediately to `outside_vault` with no fallback. External URLs (`https://`, `//`, `javascript:`, `data:`) remain blocked; `safeImageSrc` only ever receives resolved `/api/files/<id>/…` URLs.
  - **Tie-breaks:** Exact case beats case-insensitive match. Among remaining duplicates at the same path, the oldest `createdTime` wins (missing `createdTime` sorted last), breaking further ties lexicographically by `id`.
  - **Broken reasons:** Unresolved references stay unfolded in the Editor and display an explicit reason (`Image not found`, `Image outside vault`, or `Image index truncated`) in both Editor and Preview.
- **Vault index includes images under a shared 10,000-entry cap.** `GET /api/vault/index` adds `images: [{ id, name, parentId, modifiedTime, createdTime? }]` for live files whose extension is in the attachment allowlist (`png`, `jpg`, `jpeg`, `webp`, `gif`, case-insensitive). `files` stays Markdown-only. `files` and `images` share `MAX_INDEX_FILES = 10_000` (raised from 5,000), setting `truncated: true` when exceeded.
  - *Tradeoff:* Sharing one cap keeps index memory and Worker/Drive traversal bounded in a single pass, at the cost that a vault with thousands of images can crowd notes and images toward truncation sooner than separate caps would. When `truncated: true`, unresolved relative references report `Image index truncated` rather than falsely claiming `Image not found`.
- **Service Worker image cache stays keyed by file ID.** Because relative references resolve to `/api/files/<id>/blob` and `/api/files/<id>/thumb` before `<img src>` is set, `web/src/sw-source.ts` and `web/src/imageCache.ts` remain untouched and offline image caching continues to work identically under the strict `default-src 'self'` CSP.
- **Moving a note rewrites relative references through `If-Match`.** Moving a Markdown note between folders rewrites any non-`/`, non-legacy relative image reference that would break or change target, saving the updated note through `syncQueue.enqueueSave` (preserving unsaved edits and updating CodeMirror in place when open, adopting the post-move ETag when clean, and reconciling cleanly after offline replay without false 412 conflicts). If rewriting fails (for example, while fetching an uncached note), the move itself still succeeds and surfaces a non-blocking notice. Renaming a note in place leaves its text untouched.

## Considered and rejected

- **A server-side `/api/attachments/resolve` route.** Rejected: resolving per image adds a network roundtrip per reference, leaks path-resolution logic across client and BFF, and breaks offline rendering. Reusing `GET /api/vault/index` keeps resolution synchronous, offline-capable, and identical in Preview, Editor, and move rewrites.
- **Keeping opaque `/api/files/<id>/blob` URLs in Markdown.** Rejected: Drive file IDs are meaningless outside Google Drive, break local Markdown editors, and block migrating vaults to S3-compatible backends.
- **Silently rewriting legacy `/api/files/<id>/blob` URLs on open or save.** Rejected: mutating note content unexpectedly creates noisy Drive revisions, surprises users inspecting version history, and risks 412 conflicts on read-only or concurrent sessions. Legacy links continue to render as-is.
