// Image attachment use cases: `GET /api/attachments` lists the stored images newest first
// (optionally only those uploaded in a time window),
// `POST /api/attachments` stores an image in the attachments folder (`_attachments` unless the
// request names another) directly under the account's vault root,
// `GET /api/files/{id}/blob` serves an image of the root folder's subtree inline, and
// `GET /api/files/{id}/thumb` serves Drive's small thumbnail of one. Only the strict image allowlist ever goes in or out (no SVG, no HTML).

import * as Effect from "effect/Effect";

import {
  ATTACHMENTS_FOLDER,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_TAGS,
  attachmentName,
  blobUrl,
  decodeUpdateTagsBody,
  diffTagAppProperties,
  imageMimeOf,
  newestAttachmentsFirst,
  nonTagAppPropertyCount,
  toAttachmentItem,
  utcInstant,
  thumbnailUrl,
  type Attachment,
  type AttachmentItem,
  type BlobMeta,
  type ImageMime,
  type UploadedRange,
} from "../domain/attachments.ts";
import { FOLDER_MIME, isLiveFolder, isValidId } from "../domain/drive.ts";
import {
  driveUnreachable,
  invalidRequest,
  notFound,
  tooLarge,
  type Forbidden,
  type InvalidRequest,
  type TooLarge,
} from "../domain/errors.ts";
import * as Drive from "../infrastructure/drive-client.ts";
import { driveVaultStore } from "../infrastructure/drive-vault-store.ts";
import { readAtMost, type SaveBody } from "./files.ts";
import { matchFolderByName, parseFolderPath, rustTrim } from "../domain/folders.ts";
import { pathToRoot } from "./move.ts";
import { Entropy, VaultStore } from "./ports.ts";

export const NOT_AN_IMAGE = "Only PNG, JPEG, WebP and GIF images are allowed.";
export const EMPTY_IMAGE = "The image is empty.";

type AttachmentFailure = Drive.DriveFailure | InvalidRequest | TooLarge;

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
  accessToken: string,
  parentId: string,
  segment: string,
): Effect.Effect<string | undefined, Drive.DriveFailure, Drive.DriveR> =>
  Effect.gen(function* () {
    const found = yield* Drive.findChildFolders(accessToken, parentId);
    const live = found.filter((f) => isLiveFolder(f) && isValidId(f.id));
    return matchFolderByName(live, segment)?.id;
  });

/**
 * Resolves a vault-relative folder path segment by segment under `rootFolderId`, case-insensitively
 * with exact case preferred. Returns `undefined` when any segment is missing (never creates).
 */
export const resolveFolderPath = (
  accessToken: string,
  rootFolderId: string,
  segments: ReadonlyArray<string>,
): Effect.Effect<string | undefined, Drive.DriveFailure, Drive.DriveR> =>
  Effect.gen(function* () {
    let currentId = rootFolderId;
    for (const segment of segments) {
      const next = yield* findLiveChildFolder(accessToken, currentId, segment);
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
  accessToken: string,
  rootFolderId: string,
  segments: ReadonlyArray<string>,
): Effect.Effect<string, Drive.DriveFailure, Drive.DriveR> =>
  Effect.gen(function* () {
    let currentId = rootFolderId;
    let creating = false;
    for (const segment of segments) {
      if (!creating) {
        const existing = yield* findLiveChildFolder(accessToken, currentId, segment);
        if (existing !== undefined) {
          currentId = existing;
          continue;
        }
        creating = true;
      }
      const created = yield* Drive.createFolder(accessToken, currentId, segment);
      if (!isValidId(created.id)) return yield* Effect.fail(driveUnreachable());
      currentId = created.id;
    }
    return currentId;
  });

/** The id of the live attachments folder at `folderPath`, if every segment exists. */
const findAttachmentsFolder = (
  accessToken: string,
  { rootFolderId, folderPath }: AttachmentsLocation,
): Effect.Effect<string | undefined, Drive.DriveFailure, Drive.DriveR> =>
  resolveFolderPath(accessToken, rootFolderId, folderPath);

/** The id of the live attachments folder at `folderPath`, creating any missing segments. */
const attachmentsFolder = (
  accessToken: string,
  { rootFolderId, folderPath }: AttachmentsLocation,
): Effect.Effect<string, Drive.DriveFailure, Drive.DriveR> =>
  ensureFolderPath(accessToken, rootFolderId, folderPath);

/**
 * `POST /api/attachments`: checks the type and size before Drive is asked, then ensures the
 * configured attachments folder path and performs one multipart upload into it. A body with a
 * `Content-Length` is streamed through untouched; one without is read into memory up to the cap.
 */
export const uploadAttachment = (
  accessToken: string,
  location: AttachmentsLocation,
  contentType: string | null,
  filename: string | null,
  body: SaveBody,
): Effect.Effect<Attachment, AttachmentFailure, Drive.DriveR | Entropy> =>
  Effect.gen(function* () {
    const mimeType = imageMimeOf(contentType);
    if (mimeType === undefined) return yield* Effect.fail(invalidRequest(NOT_AN_IMAGE));
    let upload: Drive.UploadBody;
    let length: number;
    if (body.contentLength !== undefined) {
      if (body.contentLength > MAX_ATTACHMENT_BYTES) return yield* Effect.fail(tooLarge());
      if (body.contentLength === 0 || body.stream === null)
        return yield* Effect.fail(invalidRequest(EMPTY_IMAGE));
      upload = { stream: body.stream, length: body.contentLength };
      length = body.contentLength;
    } else {
      const bytes =
        body.stream === null
          ? new Uint8Array(0)
          : yield* readAtMost(body.stream, MAX_ATTACHMENT_BYTES);
      if (bytes === undefined) return yield* Effect.fail(tooLarge());
      if (bytes.length === 0) return yield* Effect.fail(invalidRequest(EMPTY_IMAGE));
      upload = bytes;
      length = bytes.length;
    }
    const name = attachmentName(filename, mimeType, yield* (yield* Entropy).nowSeconds);
    const folderId = yield* attachmentsFolder(accessToken, location);
    const created = yield* Drive.uploadImage(accessToken, folderId, name, mimeType, upload);
    if (!isValidId(created.id)) return yield* Effect.fail(driveUnreachable());
    return {
      id: created.id,
      name: created.name ?? name,
      mimeType,
      size: created.size ?? length,
      url: blobUrl(created.id),
    };
  });

/** What `GET /api/files/{id}/blob` answers: the checked image type and Drive's unread body. */
export interface ImageBlob {
  readonly mimeType: ImageMime;
  /** Drive's `alt=media` body, unread (ADR 0003 constraint 1). */
  readonly body: ReadableStream<Uint8Array> | null;
}

const GOOGLE_NATIVE_PREFIX = "application/vnd.google-apps.";

/**
 * A live file inside the root folder's subtree (404 otherwise, so nothing outside it is even
 * confirmed to exist) of an allowlisted image type (400): its metadata and checked type.
 */
const checkedImage = (
  accessToken: string,
  rootFolderId: string,
  meta: BlobMeta,
): Effect.Effect<ImageMime, Drive.DriveFailure | InvalidRequest, Drive.DriveR> =>
  Effect.gen(function* () {
    if (
      meta.trashed ||
      meta.mimeType === FOLDER_MIME ||
      meta.mimeType.startsWith(GOOGLE_NATIVE_PREFIX)
    )
      return yield* Effect.fail(notFound());
    const parent = meta.parents[0];
    if (parent === undefined) return yield* Effect.fail(notFound());
    yield* pathToRoot(rootFolderId, parent).pipe(
      Effect.provideServiceEffect(VaultStore, driveVaultStore(accessToken)),
    );
    const mimeType = imageMimeOf(meta.mimeType);
    if (mimeType === undefined) return yield* Effect.fail(invalidRequest(NOT_AN_IMAGE));
    return mimeType;
  });

/** Drive's media stream of a checked image, refused when over 10 MiB (413). */
const original = (
  accessToken: string,
  meta: BlobMeta,
  mimeType: ImageMime,
): Effect.Effect<ImageBlob, AttachmentFailure, Drive.DriveR> =>
  Effect.gen(function* () {
    if (meta.size === undefined) return yield* Effect.fail(driveUnreachable());
    if (meta.size > MAX_ATTACHMENT_BYTES) return yield* Effect.fail(tooLarge());
    const res = yield* Drive.download(accessToken, meta.id);
    return { mimeType, body: res.body };
  });

/**
 * `GET /api/files/{id}/blob`: a live file inside the root folder's subtree (404 otherwise, so
 * nothing outside it is even confirmed to exist), of an allowlisted image type (400), at most
 * 10 MiB (413); then Drive's media stream.
 */
export const readBlob = (
  accessToken: string,
  rootFolderId: string,
  id: string,
): Effect.Effect<ImageBlob, AttachmentFailure, Drive.DriveR> =>
  Effect.gen(function* () {
    if (!isValidId(id)) return yield* Effect.fail(notFound());
    const meta = yield* Drive.getBlobMeta(accessToken, id);
    const mimeType = yield* checkedImage(accessToken, rootFolderId, meta);
    return yield* original(accessToken, meta, mimeType);
  });

/** What `GET /api/files/{id}/thumb` answers: a blob, and whether Drive's thumbnail was used. */
export interface ImageThumb extends ImageBlob {
  readonly source: "thumbnail" | "original";
}

const discard = (response: Response): void => {
  void response.body?.cancel().catch(() => undefined);
};

/**
 * `GET /api/files/{id}/thumb?size=`: the blob route's checks, then Drive's thumbnail at `size`
 * pixels on its longest edge (a few KB instead of up to 10 MiB). The original image is served
 * instead while Drive has no thumbnail yet (just after an upload), when its link is not one the
 * token may be sent to, or when fetching it fails or answers anything but an allowlisted image.
 */
export const readThumb = (
  accessToken: string,
  rootFolderId: string,
  id: string,
  size: number,
): Effect.Effect<ImageThumb, AttachmentFailure, Drive.DriveR> =>
  Effect.gen(function* () {
    if (!isValidId(id)) return yield* Effect.fail(notFound());
    const meta = yield* Drive.getThumbMeta(accessToken, id);
    const mimeType = yield* checkedImage(accessToken, rootFolderId, meta);
    const url =
      meta.thumbnailLink === undefined ? undefined : thumbnailUrl(meta.thumbnailLink, size);
    if (url !== undefined) {
      const res = yield* Drive.fetchThumbnail(accessToken, url);
      if (res !== undefined) {
        const thumbMime = res.ok ? imageMimeOf(res.headers.get("content-type")) : undefined;
        if (thumbMime !== undefined && res.body !== null)
          return { mimeType: thumbMime, body: res.body, source: "thumbnail" };
        discard(res);
      }
    }
    return { ...(yield* original(accessToken, meta, mimeType)), source: "original" };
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
  accessToken: string,
  location: AttachmentsLocation,
  range: UploadedRange = {},
): Effect.Effect<AttachmentList, Drive.DriveFailure, Drive.DriveR> =>
  Effect.gen(function* () {
    const folderId = yield* findAttachmentsFolder(accessToken, location);
    if (folderId === undefined) return { folderId: null, attachments: [] };
    const items = yield* Drive.listAttachments(accessToken, folderId, range);
    return { folderId, attachments: newestAttachmentsFirst(items) };
  });

/**
 * `GET /api/attachments/{id}`: metadata and direct tags (`appProperties`) of one live allowlisted
 * image inside the root folder's subtree.
 */
export const getAttachment = (
  accessToken: string,
  rootFolderId: string,
  id: string,
): Effect.Effect<AttachmentItem, Drive.DriveFailure | InvalidRequest, Drive.DriveR> =>
  Effect.gen(function* () {
    if (!isValidId(id)) return yield* Effect.fail(notFound());
    const meta = yield* Drive.getAttachmentMeta(accessToken, id);
    const mimeType = yield* checkedImage(accessToken, rootFolderId, meta);
    return toAttachmentItem(meta, mimeType);
  });

/**
 * `PATCH /api/attachments/{id}/tags`: replaces the direct `tag:*` entries in the image's Drive
 * `appProperties`, keeping unrelated appProperties intact, and returns the updated attachment.
 */
export const updateAttachmentTags = (
  accessToken: string,
  rootFolderId: string,
  id: string,
  body: Uint8Array,
): Effect.Effect<AttachmentItem, Drive.DriveFailure | InvalidRequest | Forbidden, Drive.DriveR> =>
  Effect.gen(function* () {
    const parsed = decodeUpdateTagsBody(body);
    if (!parsed.ok) return yield* Effect.fail(invalidRequest(parsed.message));
    if (!isValidId(id)) return yield* Effect.fail(notFound());
    const meta = yield* Drive.getAttachmentMeta(accessToken, id);
    const mimeType = yield* checkedImage(accessToken, rootFolderId, meta);
    const available = Math.max(0, MAX_ATTACHMENT_TAGS - nonTagAppPropertyCount(meta.appProperties));
    if (parsed.tags.length > available) {
      return yield* Effect.fail(
        invalidRequest(
          available === 0
            ? "This image has no remaining Google Drive metadata slots for tags."
            : `This image can have at most ${available} tags.`,
        ),
      );
    }
    const patch = diffTagAppProperties(meta.appProperties, parsed.tags);
    if (patch === undefined) return toAttachmentItem(meta, mimeType);
    const updated = yield* Drive.updateAttachmentAppProperties(accessToken, id, patch);
    return toAttachmentItem(updated, mimeType);
  });
