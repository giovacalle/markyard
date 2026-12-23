// Image attachment use cases: `GET /api/attachments` lists the stored images newest first
// (optionally only those uploaded in a time window),
// `POST /api/attachments` stores an image in the attachments folder (`_attachments` unless the
// request names another) directly under the account's vault root,
// `GET /api/files/{id}/blob` serves an image of the root folder's subtree inline, and
// `GET /api/files/{id}/thumb` serves a thumbnail when the backend provides one (falling back to
// the original). Only the strict image allowlist ever goes in or out (no SVG, no HTML).

import * as Effect from "effect/Effect";

import {
  ATTACHMENTS_FOLDER,
  ATTACHMENT_SIDECAR_NAME,
  EMPTY_SIDECAR,
  MAX_ATTACHMENT_BYTES,
  MAX_SIDECAR_BYTES,
  attachmentName,
  attachmentRenameExtensionProblem,
  blobUrl,
  decodeAttachmentSidecar,
  decodeRenameAttachmentBody,
  decodeUpdateTagsBody,
  encodeAttachmentSidecar,
  imageMimeOf,
  newestAttachmentsFirst,
  toAttachmentItem,
  uniqueAttachmentName,
  utcInstant,
  withSidecarEntry,
  type Attachment,
  type AttachmentItem,
  type AttachmentSidecar,
  type ImageMime,
  type SidecarEntry,
  type UploadedRange,
} from "../domain/attachments.ts";
import { isHeaderValue, isValidId } from "../domain/drive.ts";
import {
  driveUnreachable,
  invalidRequest,
  lengthRequired,
  notFound,
  notImplemented,
  tooLarge,
  uploadInterrupted,
  type Conflict,
  type Forbidden,
  type InvalidRequest,
  type LengthRequired,
  type NameExists,
  type NotImplemented,
  type TooLarge,
} from "../domain/errors.ts";
import { matchFolderByName, parseFolderPath } from "../domain/folders.ts";
import {
  isLiveFileItem,
  isLiveFolderItem,
  parentOf,
  type BlobItem,
  type UploadBody,
} from "../domain/vault.ts";
import { readAtMost, type SaveBody } from "./files.ts";
import { pathToRoot } from "./move.ts";
import { Entropy, VaultStore, type StoreFailure } from "./ports.ts";
import { rustTrim } from "../domain/text.ts";

export const NOT_AN_IMAGE = "Only PNG, JPEG, WebP and GIF images are allowed.";
export const EMPTY_IMAGE = "The image is empty.";

type AttachmentFailure = StoreFailure | InvalidRequest | TooLarge;

/**
 * The attachments folder path segments a request asked for: `["_attachments"]` when it named none
 * (or a blank string), else the validated vault-relative segments, or 400 when invalid.
 */
export const attachmentsFolderPath = (
  raw: string | null | undefined,
): Effect.Effect<ReadonlyArray<string>, InvalidRequest> => {
  if (rustTrim(raw ?? "") === "") return Effect.succeed([ATTACHMENTS_FOLDER]);
  const parsed = parseFolderPath(raw ?? "", { allowEmpty: false });
  return parsed.ok ? Effect.succeed(parsed.segments) : Effect.fail(invalidRequest(parsed.error));
};

export const BAD_UPLOADED_BOUND =
  "uploadedFrom and uploadedBefore must be UTC instants like 2026-11-01T00:00:00.000Z.";

/**
 * The `[uploadedFrom, uploadedBefore)` window a request asked for; an absent parameter leaves that
 * side open, anything else that is not a UTC RFC 3339 instant (even an empty one) is a 400.
 */
export const uploadedRange = (
  from: string | null,
  before: string | null,
): Effect.Effect<UploadedRange, InvalidRequest> => {
  const range: { from?: string; before?: string } = {};
  for (const [key, raw] of [
    ["from", from],
    ["before", before],
  ] as const) {
    if (raw === null) continue;
    const instant = utcInstant(raw);
    if (instant === undefined) return Effect.fail(invalidRequest(BAD_UPLOADED_BOUND));
    range[key] = instant;
  }
  return Effect.succeed(range);
};

/** Where attachments live: the vault root and the vault-relative folder path segments under it. */
export interface AttachmentsLocation {
  readonly rootFolderId: string;
  readonly folderPath: ReadonlyArray<string>;
}

const findLiveChildFolder = (
  parentId: string,
  segment: string,
): Effect.Effect<string | undefined, StoreFailure, VaultStore> =>
  Effect.gen(function* () {
    const found = yield* (yield* VaultStore).listSubfoldersOldestFirst(parentId);
    const live = found.filter((f) => isLiveFolderItem(f) && isValidId(f.id));
    return matchFolderByName(live, segment)?.id;
  });

/**
 * Resolves a vault-relative folder path segment by segment under `rootFolderId`, case-insensitively
 * with exact case preferred. Returns `undefined` when any segment is missing (never creates).
 */
export const resolveFolderPath = (
  rootFolderId: string,
  segments: ReadonlyArray<string>,
): Effect.Effect<string | undefined, StoreFailure, VaultStore> =>
  Effect.gen(function* () {
    let currentId = rootFolderId;
    for (const segment of segments) {
      const next = yield* findLiveChildFolder(currentId, segment);
      if (next === undefined) return undefined;
      currentId = next;
    }
    return currentId;
  });

/**
 * Resolves a vault-relative folder path under `rootFolderId`, creating any missing segments along
 * the way.
 */
export const ensureFolderPath = (
  rootFolderId: string,
  segments: ReadonlyArray<string>,
): Effect.Effect<string, StoreFailure | NameExists, VaultStore> =>
  Effect.gen(function* () {
    const store = yield* VaultStore;
    let currentId = rootFolderId;
    let creating = false;
    for (const segment of segments) {
      if (!creating) {
        const existing = yield* findLiveChildFolder(currentId, segment);
        if (existing !== undefined) {
          currentId = existing;
          continue;
        }
        creating = true;
      }
      const created = yield* store.createFolder(currentId, segment);
      if (!isValidId(created.id)) return yield* Effect.fail(driveUnreachable());
      currentId = created.id;
    }
    return currentId;
  });

/** The id of the live attachments folder at `folderPath`, if every segment exists. */
const findAttachmentsFolder = ({
  rootFolderId,
  folderPath,
}: AttachmentsLocation): Effect.Effect<string | undefined, StoreFailure, VaultStore> =>
  resolveFolderPath(rootFolderId, folderPath);

/** The id of the live attachments folder at `folderPath`, creating any missing segments. */
const attachmentsFolder = ({
  rootFolderId,
  folderPath,
}: AttachmentsLocation): Effect.Effect<string, StoreFailure | NameExists, VaultStore> =>
  ensureFolderPath(rootFolderId, folderPath);

/**
 * `POST /api/attachments`: checks the type and size before the backend is asked, then ensures the
 * configured attachments folder path and performs one upload into it. A body with a
 * `Content-Length` is streamed through untouched; one without is read into memory up to the cap.
 */
export const uploadAttachment = (
  location: AttachmentsLocation,
  contentType: string | null,
  filename: string | null,
  body: SaveBody,
): Effect.Effect<
  Attachment,
  AttachmentFailure | NameExists | LengthRequired,
  VaultStore | Entropy
> =>
  Effect.gen(function* () {
    const mimeType = imageMimeOf(contentType);
    if (mimeType === undefined) return yield* Effect.fail(invalidRequest(NOT_AN_IMAGE));
    const store = yield* VaultStore;
    let upload: UploadBody;
    let length: number;
    if (body.contentLength !== undefined) {
      if (body.contentLength > MAX_ATTACHMENT_BYTES) return yield* Effect.fail(tooLarge());
      if (body.contentLength === 0 || body.stream === null)
        return yield* Effect.fail(invalidRequest(EMPTY_IMAGE));
      upload = { stream: body.stream, length: body.contentLength };
      length = body.contentLength;
    } else {
      if (store.uploadNeedsContentLength) return yield* Effect.fail(lengthRequired());
      const bytes =
        body.stream === null
          ? new Uint8Array(0)
          : yield* readAtMost(body.stream, MAX_ATTACHMENT_BYTES).pipe(
              Effect.mapError(uploadInterrupted),
            );
      if (bytes === undefined) return yield* Effect.fail(tooLarge());
      if (bytes.length === 0) return yield* Effect.fail(invalidRequest(EMPTY_IMAGE));
      upload = bytes;
      length = bytes.length;
    }
    const name = attachmentName(filename, mimeType, yield* (yield* Entropy).nowSeconds);
    const folderId = yield* attachmentsFolder(location);
    const created = yield* store.uploadBlob(folderId, name, mimeType, upload);
    if (!isValidId(created.id)) return yield* Effect.fail(driveUnreachable());
    return {
      id: created.id,
      name: created.name,
      mimeType,
      size: created.size ?? length,
      url: blobUrl(created.id),
    };
  });

/** What `GET /api/files/{id}/blob` answers: the checked image type and the unread body stream. */
export interface ImageBlob {
  readonly mimeType: ImageMime;
  /** Raw media body, unread (ADR 0003 constraint 1). */
  readonly body: ReadableStream<Uint8Array> | null;
}

/**
 * A live file inside the root folder's subtree (404 otherwise, so nothing outside it is even
 * confirmed to exist) of an allowlisted image type (400): its checked image MIME type.
 */
const checkedImage = (
  rootFolderId: string,
  meta: BlobItem,
): Effect.Effect<ImageMime, StoreFailure | InvalidRequest, VaultStore> =>
  Effect.gen(function* () {
    if (!meta.live || !meta.blob) return yield* Effect.fail(notFound());
    const parent = parentOf(meta);
    if (parent === undefined) return yield* Effect.fail(notFound());
    yield* pathToRoot(rootFolderId, parent);
    const mimeType = imageMimeOf(meta.mimeType);
    if (mimeType === undefined) return yield* Effect.fail(invalidRequest(NOT_AN_IMAGE));
    return mimeType;
  });

/** The raw media stream of a checked image, refused when over 10 MiB (413). */
const original = (
  meta: BlobItem,
  mimeType: ImageMime,
): Effect.Effect<ImageBlob, AttachmentFailure, VaultStore> =>
  Effect.gen(function* () {
    if (meta.size === undefined) return yield* Effect.fail(driveUnreachable());
    if (meta.size > MAX_ATTACHMENT_BYTES) return yield* Effect.fail(tooLarge());
    const body = yield* (yield* VaultStore).openFile(meta.id);
    return { mimeType, body };
  });

/**
 * `GET /api/files/{id}/blob`: a live file inside the root folder's subtree (404 otherwise, so
 * nothing outside it is even confirmed to exist), of an allowlisted image type (400), at most
 * 10 MiB (413); then the raw media stream.
 */
export const readBlob = (
  rootFolderId: string,
  id: string,
): Effect.Effect<ImageBlob, AttachmentFailure, VaultStore> =>
  Effect.gen(function* () {
    if (!isValidId(id)) return yield* Effect.fail(notFound());
    const meta = yield* (yield* VaultStore).blobMeta(id);
    const mimeType = yield* checkedImage(rootFolderId, meta);
    return yield* original(meta, mimeType);
  });

/** What `GET /api/files/{id}/thumb` answers: a blob, and whether a thumbnail was used. */
export interface ImageThumb extends ImageBlob {
  readonly source: "thumbnail" | "original";
}

/**
 * `GET /api/files/{id}/thumb?size=`: the blob route's checks, then the backend's thumbnail at
 * `size` pixels on its longest edge when supported. The original image is served instead when the
 * backend has no thumbnail capability, has no thumbnail yet, or fetching it fails or answers
 * anything other than an allowlisted image.
 */
export const readThumb = (
  rootFolderId: string,
  id: string,
  size: number,
): Effect.Effect<ImageThumb, AttachmentFailure, VaultStore> =>
  Effect.gen(function* () {
    if (!isValidId(id)) return yield* Effect.fail(notFound());
    const store = yield* VaultStore;
    if (store.thumbnails !== undefined) {
      const meta = yield* store.thumbnails.meta(id);
      const mimeType = yield* checkedImage(rootFolderId, meta);
      const thumb = yield* store.thumbnails.open(meta.thumbnail, size);
      if (thumb !== undefined) return { ...thumb, source: "thumbnail" };
      return { ...(yield* original(meta, mimeType)), source: "original" };
    }
    const meta = yield* store.blobMeta(id);
    const mimeType = yield* checkedImage(rootFolderId, meta);
    return { ...(yield* original(meta, mimeType)), source: "original" };
  });

/** The answer of `GET /api/attachments`. */
export interface AttachmentList {
  /** `null` when the configured attachments folder path does not exist yet (created on upload). */
  readonly folderId: string | null;
  readonly attachments: ReadonlyArray<AttachmentItem>;
}

/**
 * `GET /api/attachments`: the allowlisted images in the configured attachments folder uploaded
 * within `range`, newest first. The folder path is looked up, never created: without it the list
 * is empty.
 */
export const listAttachments = (
  location: AttachmentsLocation,
  range: UploadedRange = {},
): Effect.Effect<AttachmentList, StoreFailure, VaultStore> =>
  Effect.gen(function* () {
    const folderId = yield* findAttachmentsFolder(location);
    if (folderId === undefined) return { folderId: null, attachments: [] };
    const items = yield* (yield* VaultStore).listAttachments(folderId, range);
    return { folderId, attachments: newestAttachmentsFirst(items) };
  });

/**
 * `GET /api/attachments/{id}`: metadata and direct tags of one live allowlisted image inside the
 * root folder's subtree.
 */
export const getAttachment = (
  rootFolderId: string,
  id: string,
): Effect.Effect<AttachmentItem, StoreFailure | InvalidRequest, VaultStore> =>
  Effect.gen(function* () {
    if (!isValidId(id)) return yield* Effect.fail(notFound());
    const record = yield* (yield* VaultStore).attachment(id);
    const mimeType = yield* checkedImage(rootFolderId, record);
    return toAttachmentItem(record, mimeType);
  });

/**
 * `PATCH /api/attachments/{id}`: renames a live allowlisted image attachment inside the root
 * folder's subtree, disambiguating collisions against live siblings with `uniqueAttachmentName`.
 */
export const renameAttachment = (
  rootFolderId: string,
  id: string,
  body: Uint8Array,
): Effect.Effect<AttachmentItem, StoreFailure | InvalidRequest, VaultStore> =>
  Effect.gen(function* () {
    const parsed = decodeRenameAttachmentBody(body);
    if (!parsed.ok) return yield* Effect.fail(invalidRequest(parsed.message));
    if (!isValidId(id)) return yield* Effect.fail(notFound());
    const store = yield* VaultStore;
    const record = yield* store.attachment(id);
    const mimeType = yield* checkedImage(rootFolderId, record);
    const extProblem = attachmentRenameExtensionProblem(parsed.name, mimeType);
    if (extProblem !== undefined) return yield* Effect.fail(invalidRequest(extProblem));
    const parent = parentOf(record);
    if (parent === undefined) return yield* Effect.fail(notFound());
    // The whole folder is listed only when another item has the wanted name.
    const sameName = yield* store.findChildrenByName(parent, parsed.name);
    const siblings = sameName.some((s) => s.id !== record.id)
      ? yield* store.listChildren(parent)
      : [];
    const taken = new Set(
      siblings.filter((sibling) => sibling.live && sibling.id !== record.id).map((s) => s.name),
    );
    const finalName = uniqueAttachmentName(parsed.name, taken);
    if (finalName === record.name) return toAttachmentItem(record, mimeType);
    const updated = yield* store.updateNote(record.id, { name: finalName });
    return toAttachmentItem(
      {
        ...record,
        id: updated.node.id,
        name: updated.node.name,
        modifiedTime: updated.node.modifiedTime,
      },
      mimeType,
    );
  });

/**
 * `PATCH /api/attachments/{id}/tags`: replaces the direct tags of an image attachment and returns
 * the updated attachment.
 */
export const updateAttachmentTags = (
  rootFolderId: string,
  id: string,
  body: Uint8Array,
): Effect.Effect<
  AttachmentItem,
  StoreFailure | InvalidRequest | Forbidden | NotImplemented,
  VaultStore
> =>
  Effect.gen(function* () {
    const parsed = decodeUpdateTagsBody(body);
    if (!parsed.ok) return yield* Effect.fail(invalidRequest(parsed.message));
    if (!isValidId(id)) return yield* Effect.fail(notFound());
    const { tags } = yield* VaultStore;
    if (tags === undefined) return yield* Effect.fail(notImplemented());
    const editor = yield* tags.edit(id);
    const mimeType = yield* checkedImage(rootFolderId, editor.record);
    const updated = yield* editor.replace(parsed.tags);
    return toAttachmentItem(updated, mimeType);
  });

/** The answer of `POST /api/attachments/export-tags`. */
export interface ExportAttachmentTagsResult {
  readonly folderId: string | null;
  readonly exported: number;
  readonly changed: boolean;
}

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

const createdTimeMs = (raw: string | undefined): number => {
  if (raw === undefined) return Number.POSITIVE_INFINITY;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
};

/** Oldest `createdTime` first (missing last), ties broken lexicographically by `id`. */
const compareOldestFirst = <T extends { readonly id: string; readonly createdTime?: string }>(
  a: T,
  b: T,
): number =>
  createdTimeMs(a.createdTime) - createdTimeMs(b.createdTime) ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const decodeSidecarBytes = (bytes: Uint8Array): AttachmentSidecar | undefined => {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  return decodeAttachmentSidecar(text);
};

/**
 * `POST /api/attachments/export-tags`: merges the attachments folder's tags and creation times
 * into `.markyard-attachments.json` using the shared sidecar codec, without touching backend
 * attachment metadata. Preserves other files' entries and unknown keys, refuses to overwrite a
 * malformed existing sidecar, and skips writing when the encoded bytes are already identical.
 */
export const exportAttachmentTags = (
  location: AttachmentsLocation,
): Effect.Effect<
  ExportAttachmentTagsResult,
  StoreFailure | InvalidRequest | Conflict | NameExists,
  VaultStore
> =>
  Effect.gen(function* () {
    const folderId = yield* findAttachmentsFolder(location);
    if (folderId === undefined) return { folderId: null, exported: 0, changed: false };
    const store = yield* VaultStore;
    const items = yield* store.listAttachments(folderId);
    if (items.length === 0) return { folderId, exported: 0, changed: false };

    const byName = new Map<string, AttachmentItem>();
    for (const item of items) {
      const prev = byName.get(item.name);
      if (prev === undefined || compareOldestFirst(item, prev) < 0) {
        byName.set(item.name, item);
      }
    }
    const uniqueItems = [...byName.values()].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );

    const sameName = yield* store.findChildrenByName(folderId, ATTACHMENT_SIDECAR_NAME);
    const existing = sameName.filter(isLiveFileItem).sort(compareOldestFirst)[0];

    let sidecar: AttachmentSidecar = EMPTY_SIDECAR;
    let existingBytes: Uint8Array | undefined;
    let existingEtag: string | undefined;

    if (existing !== undefined) {
      const rev = yield* store.noteRevision(existing.id);
      if (!rev.readable || !isHeaderValue(rev.etag)) return yield* Effect.fail(driveUnreachable());
      existingEtag = rev.etag;
      const stream = yield* store.openFile(existing.id);
      const bytes =
        stream === null
          ? new Uint8Array(0)
          : yield* readAtMost(stream, MAX_SIDECAR_BYTES).pipe(Effect.mapError(driveUnreachable));
      if (bytes === undefined) {
        return yield* Effect.fail(
          invalidRequest(`${ATTACHMENT_SIDECAR_NAME} exceeds 4 MiB and was not modified.`),
        );
      }
      const decoded = decodeSidecarBytes(bytes);
      if (decoded === undefined) {
        return yield* Effect.fail(
          invalidRequest(`${ATTACHMENT_SIDECAR_NAME} is not valid JSON and was not modified.`),
        );
      }
      sidecar = decoded;
      existingBytes = bytes;
    }

    for (const item of uniqueItems) {
      const prevEntry = sidecar.entries[item.name];
      const createdTime = item.createdTime ?? prevEntry?.createdTime;
      const entry: SidecarEntry =
        createdTime === undefined
          ? { tags: item.tags ?? [] }
          : { tags: item.tags ?? [], createdTime };
      sidecar = withSidecarEntry(sidecar, item.name, entry);
    }

    const nextBytes = encodeAttachmentSidecar(sidecar);
    if (existing !== undefined && existingBytes !== undefined && existingEtag !== undefined) {
      if (bytesEqual(nextBytes, existingBytes)) {
        return { folderId, exported: uniqueItems.length, changed: false };
      }
      yield* store.saveNote(existing.id, existingEtag, nextBytes);
      return { folderId, exported: uniqueItems.length, changed: true };
    }

    yield* store.createNote(folderId, ATTACHMENT_SIDECAR_NAME, nextBytes);
    return { folderId, exported: uniqueItems.length, changed: true };
  });
