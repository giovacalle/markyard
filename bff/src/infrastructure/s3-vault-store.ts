// S3-compatible adapter for the `VaultStore` port (ADR 0007).
// Each account is confined to `<S3_PREFIX>/<lowercased email>/`. IDs are unpadded base64url
// encodings of relative paths under that prefix, with `"root"` as the account root alias.

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { S3Config } from "../application/config.ts";
import {
  Entropy,
  ResponseSink,
  type StoreFailure,
  type VaultStoreService,
} from "../application/ports.ts";
import {
  ATTACHMENT_SIDECAR_NAME,
  MAX_SIDECAR_BYTES,
  blobUrl,
  decodeAttachmentSidecar,
  EMPTY_SIDECAR,
  encodeAttachmentSidecar,
  imageMimeOf,
  imageMimeOfName,
  isAllowlistedImageName,
  moveSidecarEntry,
  newestAttachmentsFirst,
  replaceSidecarEntry,
  uniqueAttachmentName,
  withoutSidecarEntry,
  withSidecarEntry,
  type AttachmentItem,
  type AttachmentSidecar,
  type ImageMime,
  type SidecarEntry,
} from "../domain/attachments.ts";
import { kindOf } from "../domain/drive.ts";
import {
  conditionalWritesUnsupported,
  Conflict,
  NameExists,
  NotFound,
  notFound,
  notImplemented,
  s3Unreachable,
} from "../domain/errors.ts";
import {
  ACCOUNT_ROOT_ID,
  accountPrefix,
  baseNameOfRelPath,
  decodeVaultId,
  encodeVaultPath,
  HIDDEN_DIR_NAME,
  isHiddenPath,
  isHiddenSegment,
  joinRelPath,
  parentIdOfRelPath,
  parentRelPath,
  trashRelPath,
} from "../domain/vault-paths.ts";
import type { AttachmentRecord, VaultCapabilities, VaultItem } from "../domain/vault.ts";
import * as S3 from "./s3-client.ts";

const NON_NATIVE_FILE_MIME = "application/octet-stream";
const MARKDOWN_MIME = "text/markdown; charset=utf-8";
const JSON_MIME = "application/json; charset=utf-8";
const MAX_SIDECAR_ATTEMPTS = 3;
const PROBE_NAME = "conditional-write-probe";
const PROBE_WRONG_ETAG_A = '"00000000000000000000000000000000"';
const PROBE_WRONG_ETAG_B = '"11111111111111111111111111111111"';
const ACCOUNT_ROOT_NAME = "My files";

export const S3_CAPABILITIES: VaultCapabilities = {
  revisions: false,
  thumbnails: false,
  fullTextSearch: false,
  tags: true,
  trash: true,
  changes: "snapshot",
};

const byName = (a: VaultItem, b: VaultItem): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

const rootItem: VaultItem = {
  id: ACCOUNT_ROOT_ID,
  name: ACCOUNT_ROOT_NAME,
  kind: "folder",
  modifiedTime: S3.EPOCH_ISO,
  parents: [],
  live: true,
  blob: false,
};

const nowIso: Effect.Effect<string, never, Entropy> = Effect.map(
  Effect.flatMap(Entropy, (e) => e.nowSeconds),
  (seconds) => new Date(seconds * 1000).toISOString(),
);

const resolvedBlobMime = (name: string, contentType: string | undefined): string =>
  imageMimeOf(contentType) ?? imageMimeOfName(name) ?? contentType ?? NON_NATIVE_FILE_MIME;

/** Builds an S3-backed `VaultStore` confined to `email`'s prefix, with zero upstream I/O up front. */
export const s3VaultStore = (
  config: S3Config,
  email: string,
): Effect.Effect<VaultStoreService, never, S3.S3R> =>
  Effect.map(Effect.context<S3.S3R>(), (ctx): VaultStoreService => {
    const prefix = accountPrefix(config.prefix, email);

    const run = <A, E>(effect: Effect.Effect<A, E, S3.S3R>): Effect.Effect<A, E> =>
      Effect.flatMap(Effect.serviceOption(ResponseSink), (sink) =>
        Effect.provideContext(
          effect,
          Option.isSome(sink) ? Context.add(ctx, ResponseSink, sink.value) : ctx,
        ),
      );

    const requirePrefix = (): Effect.Effect<string, StoreFailure> =>
      prefix === undefined ? Effect.fail(s3Unreachable()) : Effect.succeed(prefix);

    const resolveAny = (
      id: string,
    ): Effect.Effect<{ readonly prefix: string; readonly relPath: string }, StoreFailure> =>
      Effect.gen(function* () {
        const acctPrefix = yield* requirePrefix();
        const decoded = decodeVaultId(id);
        if (decoded === undefined) return yield* Effect.fail(notFound());
        if (decoded.kind === "root") return { prefix: acctPrefix, relPath: "" };
        if (isHiddenPath(decoded.relPath)) return yield* Effect.fail(notFound());
        return { prefix: acctPrefix, relPath: decoded.relPath };
      });

    const resolveNonRoot = (
      id: string,
    ): Effect.Effect<{ readonly prefix: string; readonly relPath: string }, StoreFailure> =>
      Effect.gen(function* () {
        const resolved = yield* resolveAny(id);
        if (resolved.relPath === "") return yield* Effect.fail(notFound());
        return resolved;
      });

    const listChildrenImpl = (
      folderId: string,
    ): Effect.Effect<ReadonlyArray<VaultItem>, StoreFailure> =>
      run(
        Effect.gen(function* () {
          const { prefix: acctPrefix, relPath } = yield* resolveAny(folderId);
          const listPrefix = relPath === "" ? acctPrefix : `${acctPrefix}${relPath}/`;
          const byItemName = new Map<string, VaultItem>();
          let continuationToken: string | undefined = undefined;

          for (;;) {
            const page: S3.ListObjectsPage = yield* S3.listObjectsV2(config, listPrefix, {
              delimiter: "/",
              maxKeys: 1000,
              continuationToken,
            });

            for (const common of page.commonPrefixes) {
              if (!common.startsWith(listPrefix) || !common.endsWith("/")) continue;
              const name = common.slice(listPrefix.length, -1);
              if (name === "" || isHiddenSegment(name) || name.includes("/")) continue;
              if (byItemName.has(name)) continue;
              const childRel = relPath === "" ? name : `${relPath}/${name}`;
              byItemName.set(name, {
                id: encodeVaultPath(childRel),
                name,
                kind: "folder",
                modifiedTime: S3.EPOCH_ISO,
                parents: [folderId],
                live: true,
                blob: false,
              });
            }

            for (const obj of page.contents) {
              if (obj.key === listPrefix || !obj.key.startsWith(listPrefix)) continue;
              const name = obj.key.slice(listPrefix.length);
              if (name === "" || isHiddenSegment(name) || name.includes("/")) continue;
              const childRel = relPath === "" ? name : `${relPath}/${name}`;
              // Object wins if a key is both an object and a prefix.
              byItemName.set(name, {
                id: encodeVaultPath(childRel),
                name,
                kind: kindOf({ name, mimeType: NON_NATIVE_FILE_MIME }),
                modifiedTime: obj.lastModified,
                parents: [folderId],
                live: true,
                blob: true,
              });
            }

            if (!page.isTruncated || page.nextContinuationToken === undefined) break;
            continuationToken = page.nextContinuationToken;
          }

          return [...byItemName.values()].sort(byName);
        }),
      );

    const sidecarKey = (acctPrefix: string, folderRel: string): string =>
      folderRel === ""
        ? `${acctPrefix}${ATTACHMENT_SIDECAR_NAME}`
        : `${acctPrefix}${folderRel}/${ATTACHMENT_SIDECAR_NAME}`;

    const readSidecarLenient = (
      acctPrefix: string,
      folderRel: string,
    ): Effect.Effect<AttachmentSidecar, StoreFailure, S3.S3R> =>
      S3.getObjectTextWithEtag(config, sidecarKey(acctPrefix, folderRel), MAX_SIDECAR_BYTES).pipe(
        Effect.map((found) =>
          found === undefined
            ? EMPTY_SIDECAR
            : (decodeAttachmentSidecar(found.text) ?? EMPTY_SIDECAR),
        ),
      );

    /**
     * Compare-and-swap sidecar update: uses `initial` on attempt 1 when provided, else reads the
     * sidecar, applies `mutate`, and writes with `If-None-Match: *` (when absent) or `If-Match`
     * (when present). Retries up to 3 attempts on 412; never overwrites a malformed file.
     */
    const updateSidecar = <A>(
      acctPrefix: string,
      folderRel: string,
      mutate: (sidecar: AttachmentSidecar) => {
        readonly next: AttachmentSidecar | undefined;
        readonly result: A;
      },
      initial?: { readonly fetched: S3.ObjectTextWithEtag | undefined },
    ): Effect.Effect<A, StoreFailure, S3.S3R> =>
      Effect.gen(function* () {
        const key = sidecarKey(acctPrefix, folderRel);
        for (let attempt = 1; attempt <= MAX_SIDECAR_ATTEMPTS; attempt++) {
          const existing =
            attempt === 1 && initial !== undefined
              ? initial.fetched
              : yield* S3.getObjectTextWithEtag(config, key, MAX_SIDECAR_BYTES);
          let current: AttachmentSidecar;
          if (existing === undefined) {
            current = EMPTY_SIDECAR;
          } else {
            const decoded = decodeAttachmentSidecar(existing.text);
            if (decoded === undefined) {
              return yield* Effect.fail(s3Unreachable());
            }
            current = decoded;
          }
          const { next, result } = mutate(current);
          if (next === undefined) return result;
          const bytes = encodeAttachmentSidecar(next);
          const status =
            existing === undefined
              ? yield* S3.putObjectIfNoneMatch(
                  config,
                  key,
                  bytes,
                  JSON_MIME,
                  "Sidecar created concurrently.",
                ).pipe(
                  Effect.as("ok" as const),
                  Effect.catch((err) =>
                    err instanceof NameExists
                      ? Effect.succeed("conflict" as const)
                      : Effect.fail(err),
                  ),
                )
              : yield* S3.putObjectIfMatch(config, key, existing.etag, bytes, JSON_MIME).pipe(
                  Effect.as("ok" as const),
                  Effect.catch((err) =>
                    err instanceof Conflict
                      ? Effect.succeed("conflict" as const)
                      : Effect.fail(err),
                  ),
                );
          if (status === "ok") return result;
        }
        return yield* Effect.fail(s3Unreachable());
      });

    const buildAttachmentRecord = (
      id: string,
      relPath: string,
      head: S3.HeadResult,
      sidecar: AttachmentSidecar,
    ): AttachmentRecord => {
      const name = baseNameOfRelPath(relPath);
      const entry = sidecar.entries[name];
      return {
        id,
        name,
        mimeType: resolvedBlobMime(name, head.contentType),
        size: head.contentLength,
        modifiedTime: head.lastModified,
        createdTime: entry?.createdTime ?? head.lastModified,
        parents: [parentIdOfRelPath(relPath)],
        live: true,
        blob: true,
        tags: entry?.tags ?? [],
      };
    };

    const selfTestImpl: Effect.Effect<void, StoreFailure> = run(
      Effect.gen(function* () {
        const acctPrefix = yield* requirePrefix();
        const probeKey = `${acctPrefix}${HIDDEN_DIR_NAME}/${PROBE_NAME}`;
        const seed = yield* S3.putObjectRaw(config, probeKey, new Uint8Array(0), {
          contentType: NON_NATIVE_FILE_MIME,
        });
        if (seed.status === 501) return yield* Effect.fail(conditionalWritesUnsupported());
        if (seed.status === 429) return yield* S3.rateLimitedFromHeaders(seed.headers);
        if (seed.status < 200 || seed.status >= 300) return yield* Effect.fail(s3Unreachable());

        const wrongEtag =
          seed.etag === PROBE_WRONG_ETAG_A ? PROBE_WRONG_ETAG_B : PROBE_WRONG_ETAG_A;
        const probe = yield* S3.putObjectRaw(config, probeKey, new Uint8Array(0), {
          contentType: NON_NATIVE_FILE_MIME,
          ifMatch: wrongEtag,
        });
        if (probe.status === 412) return;
        if ((probe.status >= 200 && probe.status < 300) || probe.status === 501) {
          return yield* Effect.fail(conditionalWritesUnsupported());
        }
        if (probe.status === 429) return yield* S3.rateLimitedFromHeaders(probe.headers);
        return yield* Effect.fail(s3Unreachable());
      }),
    );

    const unimplemented = Effect.fail(notImplemented());

    const resolveRootRel = (rootFolderId: string | undefined): string => {
      if (rootFolderId === undefined) return "";
      const decoded = decodeVaultId(rootFolderId);
      if (decoded === undefined || decoded.kind === "root" || isHiddenPath(decoded.relPath)) {
        return "";
      }
      return decoded.relPath;
    };

    const listDirectNames = (
      acctPrefix: string,
      folderRel: string,
    ): Effect.Effect<Set<string>, StoreFailure, S3.S3R> =>
      Effect.gen(function* () {
        const listPrefix = folderRel === "" ? acctPrefix : `${acctPrefix}${folderRel}/`;
        const names = new Set<string>();
        let continuationToken: string | undefined = undefined;
        for (;;) {
          const page: S3.ListObjectsPage = yield* S3.listObjectsV2(config, listPrefix, {
            delimiter: "/",
            maxKeys: 1000,
            continuationToken,
          });
          for (const common of page.commonPrefixes) {
            if (!common.startsWith(listPrefix) || !common.endsWith("/")) continue;
            const name = common.slice(listPrefix.length, -1);
            if (name !== "" && !name.includes("/")) names.add(name);
          }
          for (const obj of page.contents) {
            if (obj.key === listPrefix || !obj.key.startsWith(listPrefix)) continue;
            const name = obj.key.slice(listPrefix.length);
            if (name !== "" && !name.includes("/")) names.add(name);
          }
          if (!page.isTruncated || page.nextContinuationToken === undefined) break;
          continuationToken = page.nextContinuationToken;
        }
        return names;
      });

    return {
      capabilities: S3_CAPABILITIES,
      accountRootName: ACCOUNT_ROOT_NAME,
      uploadNeedsContentLength: true,
      selfTest: selfTestImpl,

      getItem: (id) =>
        run(
          Effect.gen(function* () {
            const { prefix: acctPrefix, relPath } = yield* resolveAny(id);
            if (relPath === "") return rootItem;

            const name = baseNameOfRelPath(relPath);
            const parent = parentIdOfRelPath(relPath);
            const objectKey = `${acctPrefix}${relPath}`;

            const fileHead = yield* S3.headObject(config, objectKey).pipe(
              Effect.catch((err) =>
                err instanceof NotFound ? Effect.succeed(undefined) : Effect.fail(err),
              ),
            );
            if (fileHead !== undefined) {
              return {
                id,
                name,
                kind: kindOf({ name, mimeType: NON_NATIVE_FILE_MIME }),
                modifiedTime: fileHead.lastModified,
                parents: [parent],
                live: true,
                blob: true,
              };
            }

            const markerKey = `${objectKey}/`;
            const markerHead = yield* S3.headObject(config, markerKey).pipe(
              Effect.catch((err) =>
                err instanceof NotFound ? Effect.succeed(undefined) : Effect.fail(err),
              ),
            );
            if (markerHead !== undefined) {
              return {
                id,
                name,
                kind: "folder",
                modifiedTime: markerHead.lastModified,
                parents: [parent],
                live: true,
                blob: false,
              };
            }

            const listed = yield* S3.listObjectsV2(config, markerKey, { maxKeys: 1 });
            if (listed.contents.length > 0 || listed.commonPrefixes.length > 0) {
              return {
                id,
                name,
                kind: "folder",
                modifiedTime: S3.EPOCH_ISO,
                parents: [parent],
                live: true,
                blob: false,
              };
            }

            return yield* Effect.fail(notFound());
          }),
        ),

      listChildren: listChildrenImpl,

      listSubfolders: (folderId) =>
        listChildrenImpl(folderId).pipe(
          Effect.map((items) => items.filter((item) => item.kind === "folder")),
        ),

      listSubfoldersOldestFirst: (parentId) =>
        listChildrenImpl(parentId).pipe(
          Effect.map((items) => items.filter((item) => item.kind === "folder")),
        ),

      noteRevision: (id) =>
        run(
          Effect.gen(function* () {
            const { prefix: acctPrefix, relPath } = yield* resolveNonRoot(id);
            const head = yield* S3.headObject(config, `${acctPrefix}${relPath}`);
            return {
              etag: head.etag,
              size: String(head.contentLength ?? 0),
              readable: true,
            };
          }),
        ),

      openFile: (id) =>
        run(
          Effect.gen(function* () {
            const { prefix: acctPrefix, relPath } = yield* resolveNonRoot(id);
            return yield* S3.getObject(config, `${acctPrefix}${relPath}`);
          }),
        ),

      saveNote: (id, ifMatch, body) =>
        run(
          Effect.gen(function* () {
            const { prefix: acctPrefix, relPath } = yield* resolveNonRoot(id);
            return yield* S3.putObjectIfMatch(
              config,
              `${acctPrefix}${relPath}`,
              ifMatch,
              body,
              MARKDOWN_MIME,
            );
          }),
        ),

      createNote: (folderId, name, content) =>
        run(
          Effect.gen(function* () {
            const { prefix: acctPrefix, relPath: parentPath } = yield* resolveAny(folderId);
            const childRel = joinRelPath(parentPath, name);
            if (childRel === undefined || isHiddenPath(childRel)) {
              return yield* Effect.fail(notFound());
            }
            const etag = yield* S3.putObjectIfNoneMatch(
              config,
              `${acctPrefix}${childRel}`,
              content,
              MARKDOWN_MIME,
              "A file with this name already exists in this folder.",
            );
            const modifiedTime = yield* nowIso;
            return {
              node: {
                id: encodeVaultPath(childRel),
                name,
                kind: kindOf({ name, mimeType: NON_NATIVE_FILE_MIME }),
                modifiedTime,
              },
              etag,
            };
          }),
        ),

      createFolder: (parentId, name) =>
        run(
          Effect.gen(function* () {
            const { prefix: acctPrefix, relPath: parentPath } = yield* resolveAny(parentId);
            const childRel = joinRelPath(parentPath, name);
            if (childRel === undefined || isHiddenPath(childRel)) {
              return yield* Effect.fail(notFound());
            }
            yield* S3.putObjectIfNoneMatch(
              config,
              `${acctPrefix}${childRel}/`,
              new Uint8Array(0),
              NON_NATIVE_FILE_MIME,
              "An item with this name already exists in this folder.",
            );
            const modifiedTime = yield* nowIso;
            return {
              id: encodeVaultPath(childRel),
              name,
              kind: "folder",
              modifiedTime,
            };
          }),
        ),

      updateNote: (id, change) =>
        run(
          Effect.gen(function* () {
            const { prefix: acctPrefix, relPath: oldRel } = yield* resolveNonRoot(id);
            const newName = change.name ?? baseNameOfRelPath(oldRel);
            const destParentRel =
              change.move === undefined
                ? parentRelPath(oldRel)
                : (yield* resolveAny(change.move.to)).relPath;
            const newRel = joinRelPath(destParentRel, newName);
            if (newRel === undefined || isHiddenPath(newRel)) {
              return yield* Effect.fail(notFound());
            }

            const oldKey = `${acctPrefix}${oldRel}`;
            const sourceHead = yield* S3.headObject(config, oldKey);
            if (newRel === oldRel) {
              return {
                node: {
                  id,
                  name: newName,
                  kind: kindOf({ name: newName, mimeType: NON_NATIVE_FILE_MIME }),
                  modifiedTime: sourceHead.lastModified,
                },
                etag: sourceHead.etag,
              };
            }

            const newKey = `${acctPrefix}${newRel}`;
            const copied = yield* S3.copyObject(config, oldKey, newKey, sourceHead.etag);
            yield* S3.deleteObject(config, oldKey);

            const oldName = baseNameOfRelPath(oldRel);
            if (isAllowlistedImageName(oldName) || isAllowlistedImageName(newName)) {
              const oldFolderRel = parentRelPath(oldRel);
              const newFolderRel = parentRelPath(newRel);
              if (oldFolderRel === newFolderRel) {
                yield* updateSidecar(acctPrefix, oldFolderRel, (sidecar) => ({
                  next: moveSidecarEntry(sidecar, oldName, newName, sourceHead.lastModified),
                  result: undefined,
                })).pipe(Effect.catch(() => Effect.void));
              } else {
                const removed = yield* updateSidecar<{
                  readonly removedEntry: SidecarEntry | undefined;
                  readonly removedRaw: Readonly<Record<string, unknown>> | undefined;
                }>(acctPrefix, oldFolderRel, (sidecar) => {
                  const { next, removedEntry, removedRaw } = withoutSidecarEntry(sidecar, oldName);
                  return { next, result: { removedEntry, removedRaw } };
                }).pipe(
                  Effect.catch(() =>
                    Effect.succeed({ removedEntry: undefined, removedRaw: undefined }),
                  ),
                );
                const destEntry: SidecarEntry = {
                  tags: removed.removedEntry?.tags ?? [],
                  createdTime: removed.removedEntry?.createdTime ?? sourceHead.lastModified,
                };
                yield* updateSidecar(acctPrefix, newFolderRel, (sidecar) => ({
                  next: withSidecarEntry(sidecar, newName, destEntry, removed.removedRaw),
                  result: undefined,
                })).pipe(Effect.catch(() => Effect.void));
              }
            }

            return {
              node: {
                id: encodeVaultPath(newRel),
                name: newName,
                kind: kindOf({ name: newName, mimeType: NON_NATIVE_FILE_MIME }),
                modifiedTime: copied.lastModified,
              },
              etag: copied.etag,
            };
          }),
        ),

      updateFolder: () => unimplemented,
      trash: (id, options) =>
        run(
          Effect.gen(function* () {
            const { prefix: acctPrefix, relPath } = yield* resolveNonRoot(id);
            const sourceKey = `${acctPrefix}${relPath}`;
            const sourceHead = yield* S3.headObject(config, sourceKey).pipe(
              Effect.catch((err) =>
                err instanceof NotFound ? Effect.succeed(undefined) : Effect.fail(err),
              ),
            );
            if (sourceHead === undefined) {
              return yield* unimplemented;
            }
            const rootRel = resolveRootRel(options?.rootFolderId);
            const desiredRel = trashRelPath(relPath, rootRel);
            const desiredKey = `${acctPrefix}${desiredRel}`;
            const existingDest = yield* S3.headObject(config, desiredKey).pipe(
              Effect.catch((err) =>
                err instanceof NotFound ? Effect.succeed(undefined) : Effect.fail(err),
              ),
            );
            let destRel = desiredRel;
            if (existingDest !== undefined) {
              const trashParent = parentRelPath(desiredRel);
              const taken = yield* listDirectNames(acctPrefix, trashParent);
              const freeName = uniqueAttachmentName(baseNameOfRelPath(desiredRel), taken);
              const joined = joinRelPath(trashParent, freeName);
              if (joined === undefined) return yield* Effect.fail(s3Unreachable());
              destRel = joined;
            }
            yield* S3.copyObject(config, sourceKey, `${acctPrefix}${destRel}`, sourceHead.etag);
            yield* S3.deleteObject(config, sourceKey);
          }),
        ),

      blobMeta: (id) =>
        run(
          Effect.gen(function* () {
            const { prefix: acctPrefix, relPath } = yield* resolveNonRoot(id);
            const head = yield* S3.headObject(config, `${acctPrefix}${relPath}`);
            const name = baseNameOfRelPath(relPath);
            return {
              id,
              mimeType: resolvedBlobMime(name, head.contentType),
              size: head.contentLength,
              parents: [parentIdOfRelPath(relPath)],
              live: true,
              blob: true,
            };
          }),
        ),

      uploadBlob: (folderId, name, mimeType, body) =>
        run(
          Effect.gen(function* () {
            const { prefix: acctPrefix, relPath: folderRel } = yield* resolveAny(folderId);
            const siblings = yield* listChildrenImpl(folderId);
            const finalName = uniqueAttachmentName(
              name,
              new Set(siblings.map((sibling) => sibling.name)),
            );
            const childRel = joinRelPath(folderRel, finalName);
            if (childRel === undefined || isHiddenPath(childRel)) {
              return yield* Effect.fail(notFound());
            }
            yield* S3.putObjectIfNoneMatch(
              config,
              `${acctPrefix}${childRel}`,
              body,
              mimeType,
              "An attachment with this name already exists in this folder.",
            );
            const size = body instanceof Uint8Array ? body.byteLength : body.length;
            const createdTime = yield* nowIso;
            yield* updateSidecar(acctPrefix, folderRel, (sidecar) => ({
              next: replaceSidecarEntry(sidecar, finalName, { tags: [], createdTime }),
              result: undefined,
            })).pipe(Effect.catch(() => Effect.void));
            return { id: encodeVaultPath(childRel), name: finalName, size };
          }),
        ),

      listAttachments: (folderId, range = {}) =>
        run(
          Effect.gen(function* () {
            const { prefix: acctPrefix, relPath } = yield* resolveAny(folderId);
            const listPrefix = relPath === "" ? acctPrefix : `${acctPrefix}${relPath}/`;
            const directImages: Array<{
              readonly name: string;
              readonly mimeType: ImageMime;
              readonly size: number;
              readonly lastModified: string;
            }> = [];
            let continuationToken: string | undefined = undefined;

            for (;;) {
              const page: S3.ListObjectsPage = yield* S3.listObjectsV2(config, listPrefix, {
                delimiter: "/",
                maxKeys: 1000,
                continuationToken,
              });
              for (const obj of page.contents) {
                if (obj.key === listPrefix || !obj.key.startsWith(listPrefix)) continue;
                const name = obj.key.slice(listPrefix.length);
                if (name === "" || isHiddenSegment(name) || name.includes("/")) continue;
                const mimeType = imageMimeOfName(name);
                if (mimeType === undefined) continue;
                directImages.push({
                  name,
                  mimeType,
                  size: obj.size,
                  lastModified: obj.lastModified,
                });
              }
              if (!page.isTruncated || page.nextContinuationToken === undefined) break;
              continuationToken = page.nextContinuationToken;
            }

            if (directImages.length === 0) return [];
            const sidecar = yield* readSidecarLenient(acctPrefix, relPath);
            const fromMs = range.from === undefined ? undefined : Date.parse(range.from);
            const beforeMs = range.before === undefined ? undefined : Date.parse(range.before);
            const items: Array<AttachmentItem> = [];
            for (const image of directImages) {
              const entry = sidecar.entries[image.name];
              const createdTime = entry?.createdTime ?? image.lastModified;
              const createdMs = Date.parse(createdTime);
              if (fromMs !== undefined && !(createdMs >= fromMs)) continue;
              if (beforeMs !== undefined && !(createdMs < beforeMs)) continue;
              const childRel = relPath === "" ? image.name : `${relPath}/${image.name}`;
              const id = encodeVaultPath(childRel);
              const tags = entry?.tags ?? [];
              items.push({
                id,
                name: image.name,
                mimeType: image.mimeType,
                size: image.size,
                modifiedTime: image.lastModified,
                createdTime,
                url: blobUrl(id),
                ...(tags.length === 0 ? {} : { tags }),
              });
            }
            return newestAttachmentsFirst(items);
          }),
        ),

      attachment: (id) =>
        run(
          Effect.gen(function* () {
            const { prefix: acctPrefix, relPath } = yield* resolveNonRoot(id);
            const head = yield* S3.headObject(config, `${acctPrefix}${relPath}`);
            const name = baseNameOfRelPath(relPath);
            const mimeType = resolvedBlobMime(name, head.contentType);
            const sidecar =
              imageMimeOf(mimeType) === undefined
                ? EMPTY_SIDECAR
                : yield* readSidecarLenient(acctPrefix, parentRelPath(relPath));
            return buildAttachmentRecord(id, relPath, head, sidecar);
          }),
        ),

      tags: {
        edit: (id) =>
          run(
            Effect.gen(function* () {
              const { prefix: acctPrefix, relPath } = yield* resolveNonRoot(id);
              const head = yield* S3.headObject(config, `${acctPrefix}${relPath}`);
              const name = baseNameOfRelPath(relPath);
              const folderRel = parentRelPath(relPath);
              const mimeType = resolvedBlobMime(name, head.contentType);
              const fetchedSidecar =
                imageMimeOf(mimeType) === undefined
                  ? undefined
                  : yield* S3.getObjectTextWithEtag(
                      config,
                      sidecarKey(acctPrefix, folderRel),
                      MAX_SIDECAR_BYTES,
                    );
              const initialSidecar =
                fetchedSidecar === undefined
                  ? EMPTY_SIDECAR
                  : (decodeAttachmentSidecar(fetchedSidecar.text) ?? EMPTY_SIDECAR);
              const record = buildAttachmentRecord(id, relPath, head, initialSidecar);
              return {
                record,
                replace: (nextTags) =>
                  run(
                    updateSidecar(
                      acctPrefix,
                      folderRel,
                      (sidecar) => {
                        const existing = sidecar.entries[name];
                        const createdTime = existing?.createdTime ?? head.lastModified;
                        const entry: SidecarEntry = { tags: nextTags, createdTime };
                        const next = withSidecarEntry(sidecar, name, entry);
                        return {
                          next,
                          result: buildAttachmentRecord(id, relPath, head, next),
                        };
                      },
                      { fetched: fetchedSidecar },
                    ),
                  ),
              };
            }),
          ),
      },
    };
  });
