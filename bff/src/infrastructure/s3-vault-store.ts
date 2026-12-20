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
import { imageMimeOf, imageMimeOfName, uniqueAttachmentName } from "../domain/attachments.ts";
import { kindOf } from "../domain/drive.ts";
import {
  conditionalWritesUnsupported,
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
  joinRelPath,
  parentIdOfRelPath,
  parentRelPath,
} from "../domain/vault-paths.ts";
import type { VaultCapabilities, VaultItem } from "../domain/vault.ts";
import * as S3 from "./s3-client.ts";

const NON_NATIVE_FILE_MIME = "application/octet-stream";
const MARKDOWN_MIME = "text/markdown; charset=utf-8";
const PROBE_NAME = "conditional-write-probe";
const PROBE_WRONG_ETAG_A = '"00000000000000000000000000000000"';
const PROBE_WRONG_ETAG_B = '"11111111111111111111111111111111"';
const ACCOUNT_ROOT_NAME = "My files";

export const S3_CAPABILITIES: VaultCapabilities = {
  revisions: false,
  thumbnails: false,
  fullTextSearch: false,
  tags: false,
  trash: false,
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
              if (name === "" || name === HIDDEN_DIR_NAME || name.includes("/")) continue;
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
              if (name === "" || name === HIDDEN_DIR_NAME || name.includes("/")) continue;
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
      trash: () => unimplemented,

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
            return { id: encodeVaultPath(childRel), name: finalName, size };
          }),
        ),

      listAttachments: () => unimplemented,
      attachment: () => unimplemented,
    };
  });
