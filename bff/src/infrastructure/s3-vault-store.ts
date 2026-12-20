// S3-compatible adapter for the `VaultStore` port (ADR 0007).
// Each account is confined to `<S3_PREFIX>/<lowercased email>/`. IDs are unpadded base64url
// encodings of relative paths under that prefix, with `"root"` as the account root alias.

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { S3Config } from "../application/config.ts";
import { CYCLE, MAX_MOVE_DEPTH } from "../application/move.ts";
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
import { hex, utf8 } from "../domain/encoding.ts";
import {
  conditionalWritesUnsupported,
  conflict,
  Conflict,
  invalidMove,
  invalidRequest,
  nameExists,
  NameExists,
  NotFound,
  notFound,
  s3Unreachable,
} from "../domain/errors.ts";
import {
  ACCOUNT_ROOT_ID,
  accountPrefix,
  baseNameOfRelPath,
  decodeFolderCursor,
  decodeVaultId,
  encodeFolderCursor,
  encodeVaultPath,
  HIDDEN_DIR_NAME,
  isHiddenPath,
  isHiddenSegment,
  isValidTrashFolderName,
  joinRelPath,
  parentIdOfRelPath,
  parentRelPath,
  trashRelPath,
  uniqueFolderTrashName,
} from "../domain/vault-paths.ts";
import {
  isLiveFolderItem,
  type AttachmentRecord,
  type VaultCapabilities,
  type VaultItem,
} from "../domain/vault.ts";
import * as S3 from "./s3-client.ts";

const NON_NATIVE_FILE_MIME = "application/octet-stream";
const MARKDOWN_MIME = "text/markdown; charset=utf-8";
const JSON_MIME = "application/json; charset=utf-8";
const MAX_SIDECAR_ATTEMPTS = 3;
const FOLDER_BATCH_KEYS = 10;
const MAX_SUBREQUESTS_PER_BATCH = 44;
const MAX_SUBREQUESTS_PER_REQUEST = 50;
// `Folders.remove` -> `liveFolder` spends at most 3 S3 calls (HEAD file, HEAD marker, optional LIST maxKeys=1).
const TRASH_CALLER_OVERHEAD_CALLS = 3;
// Reserve room to claim a fresh `.trash/` slot (up to 3 raced PUT+HEAD pairs or 5 PUTs).
const TRASH_CLAIM_RESERVE = 6;
const CLAIM_META_KEY = "markyard-claim";
const SOURCE_HASH_BYTES = 16;
const MAX_TRASH_CLAIM_ATTEMPTS = 5;
const NAME_TAKEN = "An item with this name already exists in this folder.";
const INVALID_CURSOR = "Invalid continuation cursor.";
const BAD_IDEMPOTENCY_KEY = "Invalid Idempotency-Key header.";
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

/** Binds an op key to the account-relative source path as `<key>.<16-byte SHA-256 hex>`. */
const folderClaim = (key: string, sourceRel: string): Effect.Effect<string> =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", utf8(sourceRel) as BufferSource)).pipe(
    Effect.map((digest) => `${key}.${hex(new Uint8Array(digest, 0, SOURCE_HASH_BYTES))}`),
  );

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

    const resolveRootRel = (rootFolderId: string | undefined): string => {
      if (rootFolderId === undefined) return "";
      const decoded = decodeVaultId(rootFolderId);
      if (decoded === undefined || decoded.kind === "root" || isHiddenPath(decoded.relPath)) {
        return "";
      }
      return decoded.relPath;
    };

    const listDirectNamesCounted = (
      acctPrefix: string,
      folderRel: string,
    ): Effect.Effect<
      { readonly names: Set<string>; readonly calls: number },
      StoreFailure,
      S3.S3R
    > =>
      Effect.gen(function* () {
        const listPrefix = folderRel === "" ? acctPrefix : `${acctPrefix}${folderRel}/`;
        const names = new Set<string>();
        let calls = 0;
        let continuationToken: string | undefined = undefined;
        for (;;) {
          const page: S3.ListObjectsPage = yield* S3.listObjectsV2(config, listPrefix, {
            delimiter: "/",
            maxKeys: 1000,
            continuationToken,
          });
          calls += 1;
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
        return { names, calls };
      });

    const getItemImpl = (id: string): Effect.Effect<VaultItem, StoreFailure> =>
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
      );

    const headOrUndefined = (
      key: string,
    ): Effect.Effect<S3.HeadResult | undefined, StoreFailure, S3.S3R> =>
      S3.headObject(config, key).pipe(
        Effect.catch((err) =>
          err instanceof NotFound ? Effect.succeed(undefined) : Effect.fail(err),
        ),
      );

    const hasObjectsUnder = (prefixKey: string): Effect.Effect<boolean, StoreFailure, S3.S3R> =>
      S3.listObjectsV2(config, prefixKey, { maxKeys: 1 }).pipe(
        Effect.map((page) => page.contents.length > 0 || page.commonPrefixes.length > 0),
      );

    const trashCandidateRank = (name: string, baseName: string): number =>
      name === baseName ? 0 : Number(name.slice(baseName.length + 1));

    /**
     * Moves one bounded batch of keys from `sourceRel/` to `destRel/`, staying strictly under
     * `MAX_SUBREQUESTS_PER_BATCH` (< Workers Free 50-subrequest limit). Before touching any child,
     * verifies the destination marker still carries `claim`. Each key is copied only when missing
     * at the destination; if already present, its ETag and size must match the source before the
     * source is deleted. On completion, deletes the source marker (if present) and clears the
     * destination marker's claim metadata via an unconditional zero-byte PUT.
     */
    const runFolderBatch = (
      acctPrefix: string,
      sourceRel: string,
      destRel: string,
      priorProcessed: number,
      claim: string,
    ): Effect.Effect<
      | { readonly done: true; readonly modifiedTime: string }
      | { readonly done: false; readonly cursor: string; readonly processed: number },
      StoreFailure | NameExists | Conflict,
      S3.S3R
    > =>
      Effect.gen(function* () {
        const sourcePrefix = `${acctPrefix}${sourceRel}/`;
        const destPrefix = `${acctPrefix}${destRel}/`;
        const page = yield* S3.listObjectsV2(config, sourcePrefix, {
          maxKeys: FOLDER_BATCH_KEYS + 1,
        });

        if (page.contents.length === 0) {
          // Source is empty: either the final response of the last batch was lost (destination
          // already exists -> idempotent completion), or the source never existed (404).
          const destMarker = yield* headOrUndefined(destPrefix);
          if (destMarker !== undefined) {
            const existingClaim = destMarker.metadata[CLAIM_META_KEY];
            if (existingClaim !== undefined && existingClaim !== claim) {
              return yield* Effect.fail(nameExists(NAME_TAKEN));
            }
            if (existingClaim === claim) {
              yield* S3.putObject(config, destPrefix, new Uint8Array(0), NON_NATIVE_FILE_MIME);
            }
            return { done: true as const, modifiedTime: destMarker.lastModified };
          }
          if (yield* hasObjectsUnder(destPrefix)) {
            return { done: true as const, modifiedTime: S3.EPOCH_ISO };
          }
          return yield* Effect.fail(notFound());
        }

        const destMarker = yield* headOrUndefined(destPrefix);
        if (destMarker === undefined || destMarker.metadata[CLAIM_META_KEY] !== claim) {
          return yield* Effect.fail(nameExists(NAME_TAKEN));
        }

        const hasSourceMarker = page.contents.some((obj) => obj.key === sourcePrefix);
        const childKeys = page.contents.filter((obj) => obj.key !== sourcePrefix);
        let callsUsed = 2;
        let processedThisBatch = 0;

        for (const obj of childKeys) {
          if (processedThisBatch >= FOLDER_BATCH_KEYS) break;
          if (processedThisBatch > 0 && callsUsed + 4 > MAX_SUBREQUESTS_PER_BATCH) break;

          const suffix = obj.key.slice(sourcePrefix.length);
          const destKey = `${destPrefix}${suffix}`;
          const destHead = yield* headOrUndefined(destKey);
          callsUsed += 1;

          let srcEtag = obj.etag;
          let srcSize = obj.size;
          if (srcEtag === undefined) {
            const srcHead = yield* S3.headObject(config, obj.key);
            callsUsed += 1;
            srcEtag = srcHead.etag;
            srcSize = srcHead.contentLength ?? obj.size;
          }

          if (destHead === undefined) {
            yield* S3.copyObject(config, obj.key, destKey, srcEtag);
            callsUsed += 1;
            yield* S3.deleteObject(config, obj.key);
            callsUsed += 1;
          } else {
            const sameEtag = destHead.etag === srcEtag;
            const sameSize =
              destHead.contentLength === undefined || destHead.contentLength === srcSize;
            if (!sameEtag || !sameSize) {
              return yield* Effect.fail(conflict());
            }
            yield* S3.deleteObject(config, obj.key);
            callsUsed += 1;
          }
          processedThisBatch += 1;
        }

        const hasMoreChildren = page.isTruncated || processedThisBatch < childKeys.length;
        const totalProcessed = priorProcessed + processedThisBatch;
        if (!hasMoreChildren) {
          // Reserve room for deleting the source marker (if any) plus the claim-clearing PUT.
          const completionCalls = hasSourceMarker ? 2 : 1;
          if (callsUsed + completionCalls <= MAX_SUBREQUESTS_PER_BATCH) {
            if (hasSourceMarker) {
              yield* S3.deleteObject(config, sourcePrefix);
            }
            yield* S3.putObject(config, destPrefix, new Uint8Array(0), NON_NATIVE_FILE_MIME);
            return { done: true as const, modifiedTime: yield* nowIso };
          }
          return {
            done: false as const,
            cursor: encodeFolderCursor(destRel, totalProcessed, claim),
            processed: totalProcessed,
          };
        }

        return {
          done: false as const,
          cursor: encodeFolderCursor(destRel, totalProcessed, claim),
          processed: totalProcessed,
        };
      });

    return {
      capabilities: S3_CAPABILITIES,
      accountRootName: ACCOUNT_ROOT_NAME,
      uploadNeedsContentLength: true,
      atomicFolderDestination: true,
      selfTest: selfTestImpl,

      pathToRoot: (rootFolderId, folderId) =>
        Effect.gen(function* () {
          const { relPath: rootRel } = yield* resolveAny(rootFolderId);
          const { relPath: folderRel } = yield* resolveAny(folderId);
          if (
            folderRel !== rootRel &&
            (rootRel === "" ? folderRel === "" : !folderRel.startsWith(`${rootRel}/`))
          ) {
            return yield* Effect.fail(notFound());
          }
          const chain: Array<string> = [];
          let currentRel = folderRel;
          for (;;) {
            const currentId = currentRel === "" ? ACCOUNT_ROOT_ID : encodeVaultPath(currentRel);
            chain.push(currentId);
            if (currentRel === rootRel) break;
            if (chain.length > MAX_MOVE_DEPTH) return yield* Effect.fail(notFound());
            currentRel = parentRelPath(currentRel);
          }
          if (folderId !== rootFolderId) {
            const item = yield* getItemImpl(folderId);
            if (!isLiveFolderItem(item)) return yield* Effect.fail(notFound());
          }
          return chain;
        }),

      getItem: getItemImpl,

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

      updateFolder: (id, change, options) =>
        run(
          Effect.gen(function* () {
            const { prefix: acctPrefix, relPath: sourceRel } = yield* resolveNonRoot(id);
            const newName = change.name ?? baseNameOfRelPath(sourceRel);
            const destParentRel =
              change.move === undefined
                ? parentRelPath(sourceRel)
                : (yield* resolveAny(change.move.to)).relPath;
            const destRel = joinRelPath(destParentRel, newName);
            if (destRel === undefined || isHiddenPath(destRel)) {
              return yield* Effect.fail(notFound());
            }
            if (options?.sourceMissing) {
              if (
                destRel === sourceRel ||
                destRel.startsWith(`${sourceRel}/`) ||
                options.idempotencyKey === undefined
              ) {
                return yield* Effect.fail(notFound());
              }
              const expectedClaim = yield* folderClaim(options.idempotencyKey, sourceRel);
              const destPrefix = `${acctPrefix}${destRel}/`;
              const destMarker = yield* headOrUndefined(destPrefix);
              if (
                destMarker !== undefined &&
                destMarker.metadata[CLAIM_META_KEY] === expectedClaim
              ) {
                yield* S3.putObject(config, destPrefix, new Uint8Array(0), NON_NATIVE_FILE_MIME);
                return {
                  done: true as const,
                  value: {
                    id: encodeVaultPath(destRel),
                    name: newName,
                    kind: "folder" as const,
                    modifiedTime: yield* nowIso,
                  },
                };
              }
              return yield* Effect.fail(notFound());
            }
            if (destRel === sourceRel || destRel.startsWith(`${sourceRel}/`)) {
              return yield* Effect.fail(invalidMove(CYCLE));
            }

            if (options?.cursor === undefined) {
              const hasClientKey = options?.idempotencyKey !== undefined;
              const claim = yield* folderClaim(
                options?.idempotencyKey ?? crypto.randomUUID(),
                sourceRel,
              );
              const destKey = `${acctPrefix}${destRel}`;
              const destPrefix = `${destKey}/`;
              const [existingFile, destHasObjects] = yield* Effect.all([
                headOrUndefined(destKey),
                hasObjectsUnder(destPrefix),
              ]);
              if (existingFile !== undefined) {
                return yield* Effect.fail(nameExists(NAME_TAKEN));
              }
              if (!destHasObjects) {
                const claimed = yield* S3.putObjectIfNoneMatch(
                  config,
                  destPrefix,
                  new Uint8Array(0),
                  NON_NATIVE_FILE_MIME,
                  NAME_TAKEN,
                  { [CLAIM_META_KEY]: claim },
                ).pipe(
                  Effect.as(true),
                  Effect.catch((err) =>
                    err instanceof NameExists ? Effect.succeed(false) : Effect.fail(err),
                  ),
                );
                if (claimed) {
                  return {
                    done: false as const,
                    cursor: encodeFolderCursor(destRel, 0, claim),
                    processed: 0,
                  };
                }
              }

              if (hasClientKey) {
                const destMarker = yield* headOrUndefined(destPrefix);
                if (destMarker !== undefined && destMarker.metadata[CLAIM_META_KEY] === claim) {
                  return {
                    done: false as const,
                    cursor: encodeFolderCursor(destRel, 0, claim),
                    processed: 0,
                  };
                }
              }
              return yield* Effect.fail(nameExists(NAME_TAKEN));
            }

            const decoded = decodeFolderCursor(options.cursor);
            if (decoded === undefined || decoded.destRel !== destRel) {
              return yield* Effect.fail(invalidRequest(INVALID_CURSOR));
            }
            if (options.idempotencyKey !== undefined && options.idempotencyKey !== decoded.key) {
              return yield* Effect.fail(invalidRequest(BAD_IDEMPOTENCY_KEY));
            }
            const expectedClaim = yield* folderClaim(decoded.key, sourceRel);
            if (decoded.claim !== expectedClaim) {
              return yield* Effect.fail(nameExists(NAME_TAKEN));
            }

            const step = yield* runFolderBatch(
              acctPrefix,
              sourceRel,
              destRel,
              decoded.processed,
              expectedClaim,
            );
            if (!step.done) return step;
            return {
              done: true as const,
              value: {
                id: encodeVaultPath(destRel),
                name: newName,
                kind: "folder" as const,
                modifiedTime: step.modifiedTime,
              },
            };
          }),
        ),

      trash: (id, options) =>
        run(
          Effect.gen(function* () {
            const { prefix: acctPrefix, relPath } = yield* resolveNonRoot(id);
            const rootRel = resolveRootRel(options?.rootFolderId);
            const desiredRel = trashRelPath(relPath, rootRel);

            if (options?.cursor !== undefined) {
              const decoded = decodeFolderCursor(options.cursor);
              const expectedParent = parentRelPath(desiredRel);
              const expectedBase = baseNameOfRelPath(desiredRel);
              if (
                decoded === undefined ||
                parentRelPath(decoded.destRel) !== expectedParent ||
                !isValidTrashFolderName(baseNameOfRelPath(decoded.destRel), expectedBase)
              ) {
                return yield* Effect.fail(invalidRequest(INVALID_CURSOR));
              }
              if (options.idempotencyKey !== undefined && options.idempotencyKey !== decoded.key) {
                return yield* Effect.fail(invalidRequest(BAD_IDEMPOTENCY_KEY));
              }
              const expectedClaim = yield* folderClaim(decoded.key, relPath);
              if (decoded.claim !== expectedClaim) {
                return yield* Effect.fail(nameExists(NAME_TAKEN));
              }
              const step = yield* runFolderBatch(
                acctPrefix,
                relPath,
                decoded.destRel,
                decoded.processed,
                expectedClaim,
              );
              return step.done ? { done: true as const, value: undefined } : step;
            }

            const trashParent = parentRelPath(desiredRel);
            const baseName = baseNameOfRelPath(desiredRel);

            if (options?.sourceMissing) {
              if (options.idempotencyKey === undefined) {
                return yield* Effect.fail(notFound());
              }
              const expectedClaim = yield* folderClaim(options.idempotencyKey, relPath);
              let callsUsed = TRASH_CALLER_OVERHEAD_CALLS;
              const { names: taken, calls: listCalls } = yield* listDirectNamesCounted(
                acctPrefix,
                trashParent,
              );
              callsUsed += listCalls;
              const candidates = [...taken]
                .filter((name) => isValidTrashFolderName(name, baseName))
                .sort((a, b) => trashCandidateRank(a, baseName) - trashCandidateRank(b, baseName));
              for (const candidateName of candidates) {
                if (callsUsed + 1 >= MAX_SUBREQUESTS_PER_REQUEST) break;
                const candidateRel = joinRelPath(trashParent, candidateName);
                if (candidateRel === undefined) continue;
                callsUsed += 1;
                const candidatePrefix = `${acctPrefix}${candidateRel}/`;
                const marker = yield* headOrUndefined(candidatePrefix);
                if (marker !== undefined && marker.metadata[CLAIM_META_KEY] === expectedClaim) {
                  yield* S3.putObject(
                    config,
                    candidatePrefix,
                    new Uint8Array(0),
                    NON_NATIVE_FILE_MIME,
                  );
                  return { done: true as const, value: undefined };
                }
              }
              return yield* Effect.fail(notFound());
            }

            let callsUsed = TRASH_CALLER_OVERHEAD_CALLS;
            const sourceKey = `${acctPrefix}${relPath}`;
            const sourceHead = yield* headOrUndefined(sourceKey);
            callsUsed += 1;
            if (sourceHead !== undefined) {
              // Single-step file trash.
              const desiredKey = `${acctPrefix}${desiredRel}`;
              const existingDest = yield* headOrUndefined(desiredKey);
              let destRel = desiredRel;
              if (existingDest !== undefined) {
                const { names: taken } = yield* listDirectNamesCounted(acctPrefix, trashParent);
                const freeName = uniqueAttachmentName(baseNameOfRelPath(desiredRel), taken);
                const joined = joinRelPath(trashParent, freeName);
                if (joined === undefined) return yield* Effect.fail(s3Unreachable());
                destRel = joined;
              }
              yield* S3.copyObject(config, sourceKey, `${acctPrefix}${destRel}`, sourceHead.etag);
              yield* S3.deleteObject(config, sourceKey);
              return { done: true as const, value: undefined };
            }

            // Plan step for batched folder trash: with a client Idempotency-Key, probe existing
            // `.trash/` candidates lowest-rank-first within the 50-subrequest budget to resume an
            // earlier claimed slot; otherwise (or when more candidates exist than budget allows)
            // atomically claim a fresh slot. An orphan empty slot inside hidden `.trash/` is
            // acceptable when budget prevents probing every candidate.
            const hasClientKey = options?.idempotencyKey !== undefined;
            const claim = yield* folderClaim(
              options?.idempotencyKey ?? crypto.randomUUID(),
              relPath,
            );
            const { names: taken, calls: listCalls } = yield* listDirectNamesCounted(
              acctPrefix,
              trashParent,
            );
            callsUsed += listCalls;

            if (hasClientKey) {
              const existingCandidates = [...taken]
                .filter((name) => isValidTrashFolderName(name, baseName))
                .sort((a, b) => trashCandidateRank(a, baseName) - trashCandidateRank(b, baseName));

              for (const candidateName of existingCandidates) {
                if (callsUsed + TRASH_CLAIM_RESERVE >= MAX_SUBREQUESTS_PER_REQUEST) break;
                const candidateRel = joinRelPath(trashParent, candidateName);
                if (candidateRel === undefined) continue;
                callsUsed += 1;
                const marker = yield* headOrUndefined(`${acctPrefix}${candidateRel}/`);
                if (marker !== undefined && marker.metadata[CLAIM_META_KEY] === claim) {
                  return {
                    done: false as const,
                    cursor: encodeFolderCursor(candidateRel, 0, claim),
                    processed: 0,
                  };
                }
              }
            }

            for (
              let attempt = 0;
              attempt < MAX_TRASH_CLAIM_ATTEMPTS && callsUsed < MAX_SUBREQUESTS_PER_REQUEST;
              attempt++
            ) {
              const freeName = uniqueFolderTrashName(baseName, taken);
              const candidateRel = joinRelPath(trashParent, freeName);
              if (candidateRel === undefined) return yield* Effect.fail(s3Unreachable());
              const candidatePrefix = `${acctPrefix}${candidateRel}/`;
              callsUsed += 1;
              const claimed = yield* S3.putObjectIfNoneMatch(
                config,
                candidatePrefix,
                new Uint8Array(0),
                NON_NATIVE_FILE_MIME,
                NAME_TAKEN,
                { [CLAIM_META_KEY]: claim },
              ).pipe(
                Effect.as(true),
                Effect.catch((err) =>
                  err instanceof NameExists ? Effect.succeed(false) : Effect.fail(err),
                ),
              );
              if (claimed) {
                return {
                  done: false as const,
                  cursor: encodeFolderCursor(candidateRel, 0, claim),
                  processed: 0,
                };
              }
              if (hasClientKey && callsUsed < MAX_SUBREQUESTS_PER_REQUEST) {
                callsUsed += 1;
                const racedMarker = yield* headOrUndefined(candidatePrefix);
                if (racedMarker !== undefined && racedMarker.metadata[CLAIM_META_KEY] === claim) {
                  return {
                    done: false as const,
                    cursor: encodeFolderCursor(candidateRel, 0, claim),
                    processed: 0,
                  };
                }
              }
              taken.add(freeName);
            }

            return yield* Effect.fail(s3Unreachable());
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
