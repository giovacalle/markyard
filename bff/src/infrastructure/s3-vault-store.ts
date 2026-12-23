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
  MAX_STEM_CHARS,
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
  folderMarkerMetadataUnsupported,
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
  claimedTrashFolderName,
  decodeFolderCursor,
  decodeVaultId,
  encodeFolderCursor,
  encodeVaultPath,
  HIDDEN_DIR_NAME,
  isHiddenPath,
  isHiddenSegment,
  isValidPathSegment,
  isValidTrashFolderName,
  joinRelPath,
  parentIdOfRelPath,
  parentRelPath,
  trashRelPath,
} from "../domain/vault-paths.ts";
import {
  isLiveFolderItem,
  type AttachmentRecord,
  type ItemChange,
  type VaultCapabilities,
  type VaultItem,
} from "../domain/vault.ts";
import * as S3 from "./s3-client.ts";

const NON_NATIVE_FILE_MIME = "application/octet-stream";
const MARKDOWN_MIME = "text/markdown; charset=utf-8";
const JSON_MIME = "application/json; charset=utf-8";
const MAX_SIDECAR_ATTEMPTS = 3;
/**
 * Pages of 1,000 keys read by one folder walk. It bounds the memory and time of a request, not its
 * subrequests: Workers Paid allows 10,000 (ADR 0001) and the Node host has no limit.
 */
export const MAX_WALK_PAGES = 100;
/** Sorts after every key of a folder when appended to its prefix. */
const LAST_KEY = "\u{10ffff}";
/**
 * Keys moved by one folder batch. The worst case is 2 + 10 * 4 + 2 = 44 S3 calls: list and marker
 * check, two HEADs, copy and delete per key, then the two calls that finish the move.
 */
const FOLDER_BATCH_KEYS = 10;
/** Keys moved at once: a Worker holds at most six open connections per request. */
const FOLDER_BATCH_CONCURRENCY = 5;
const MAX_SUBREQUESTS_PER_REQUEST = 50;
// Conservative caller overhead before `trash`: `Files.trashFile` -> `getItem` spends 1 HEAD for a
// file (and at most 3 S3 calls for any `getItem`).
const TRASH_CALLER_OVERHEAD_CALLS = 3;
// Reserve 3 calls to finish single-step file trash after listing: guard HEAD, copyObject, deleteObject.
const FILE_TRASH_FINALIZE_CALLS = 3;
const CLAIM_META_KEY = "markyard-claim";
const SOURCE_HASH_BYTES = 16;
const NAME_TAKEN = "An item with this name already exists in this folder.";
const INVALID_CURSOR = "Invalid continuation cursor.";
const BAD_IDEMPOTENCY_KEY = "Invalid Idempotency-Key header.";
const PROBE_NAME = "conditional-write-probe";
const MARKER_PROBE_NAME = "folder-marker-probe";
const MARKER_PROBE_CLAIM = "probe";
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

const folderItem = (relPath: string, name: string, parentId: string): VaultItem => ({
  id: encodeVaultPath(relPath),
  name,
  kind: "folder",
  modifiedTime: S3.EPOCH_ISO,
  parents: [parentId],
  live: true,
  blob: false,
});

const fileItem = (
  relPath: string,
  name: string,
  parentId: string,
  modifiedTime: string,
): VaultItem => ({
  id: encodeVaultPath(relPath),
  name,
  kind: kindOf({ name, mimeType: NON_NATIVE_FILE_MIME }),
  modifiedTime,
  parents: [parentId],
  live: true,
  blob: true,
});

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

/** Non-colliding fallback file name for `.trash/` when directory listing hit its page budget. */
const randomTrashFileName = (name: string): string => {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  const token = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const suffix = ` ${token}`;
  const maxBase = Math.max(0, MAX_STEM_CHARS - suffix.length);
  const base = Array.from(stem)
    .slice(0, maxBase)
    .join("")
    .replace(/[.\s]+$/, "");
  return `${base === "" ? token : `${base}${suffix}`}${extension}`;
};

/** The prefix of the hidden folder `key` lies in, looking below `listPrefix` only. */
const hiddenPrefixOf = (key: string | undefined, listPrefix: string): string | undefined => {
  if (key === undefined) return undefined;
  const folders = key.slice(listPrefix.length).split("/").slice(0, -1);
  const at = folders.findIndex(isHiddenSegment);
  return at === -1 ? undefined : `${listPrefix}${folders.slice(0, at + 1).join("/")}/`;
};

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

    const resolveFolderDestination = (
      id: string,
      change: ItemChange,
    ): Effect.Effect<
      {
        readonly acctPrefix: string;
        readonly sourceRel: string;
        readonly newName: string;
        readonly destRel: string;
      },
      StoreFailure
    > =>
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
        return { acctPrefix, sourceRel, newName, destRel };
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
              byItemName.set(name, folderItem(childRel, name, folderId));
            }

            for (const obj of page.contents) {
              if (obj.key === listPrefix || !obj.key.startsWith(listPrefix)) continue;
              const name = obj.key.slice(listPrefix.length);
              if (name === "" || isHiddenSegment(name) || name.includes("/")) continue;
              const childRel = relPath === "" ? name : `${relPath}/${name}`;
              // Object wins if a key is both an object and a prefix.
              byItemName.set(name, fileItem(childRel, name, folderId, obj.lastModified));
            }

            if (!page.isTruncated || page.nextContinuationToken === undefined) break;
            continuationToken = page.nextContinuationToken;
          }

          return [...byItemName.values()].sort(byName);
        }),
      );

    /**
     * Reads every key under `rootFolderId` with flat list pages and derives the folders from the
     * keys: `children` maps a folder id to its live items, as `listChildrenImpl` answers them.
     */
    const readTree = (
      rootFolderId: string,
    ): Effect.Effect<
      {
        readonly children: ReadonlyMap<string, ReadonlyArray<VaultItem>>;
        readonly partial: boolean;
      },
      StoreFailure
    > =>
      run(
        Effect.gen(function* () {
          const { prefix: acctPrefix, relPath: rootRel } = yield* resolveAny(rootFolderId);
          const listPrefix = rootRel === "" ? acctPrefix : `${acctPrefix}${rootRel}/`;
          interface Folder {
            readonly id: string;
            readonly items: Map<string, VaultItem>;
          }
          const root: Folder = { id: rootFolderId, items: new Map() };
          /** By path under the account prefix; `undefined` marks a path that is never listed. */
          const folders = new Map<string, Folder | undefined>([[rootRel, root]]);
          const folderAt = (relPath: string): Folder | undefined => {
            if (folders.has(relPath)) return folders.get(relPath);
            const name = baseNameOfRelPath(relPath);
            const parent = folderAt(parentRelPath(relPath));
            let folder: Folder | undefined;
            if (parent !== undefined && isValidPathSegment(name) && !isHiddenSegment(name)) {
              const item = folderItem(relPath, name, parent.id);
              folder = { id: item.id, items: new Map() };
              if (!parent.items.has(name)) parent.items.set(name, item);
            }
            folders.set(relPath, folder);
            return folder;
          };

          let next: { readonly continuationToken?: string; readonly startAfter?: string } = {};
          let canSkip = true;
          let partial = true;
          for (let pages = 0; pages < MAX_WALK_PAGES; pages++) {
            const page = yield* S3.listObjectsV2(config, listPrefix, next);
            // A store that ignores `start-after` starts over: read it to the end without skipping.
            const first = page.contents[0]?.key;
            if (next.startAfter !== undefined && first !== undefined && first <= next.startAfter)
              canSkip = false;
            for (const { key, lastModified } of page.contents) {
              if (!key.startsWith(listPrefix)) continue;
              const relPath = key.slice(acctPrefix.length);
              const folder = folderAt(parentRelPath(relPath));
              const name = baseNameOfRelPath(relPath);
              if (folder === undefined || name === "" || isHiddenSegment(name)) continue;
              // Object wins if a key is both an object and a prefix.
              folder.items.set(name, fileItem(relPath, name, folder.id, lastModified));
            }
            if (!page.isTruncated || page.nextContinuationToken === undefined) {
              partial = false;
              break;
            }
            const hidden = canSkip
              ? hiddenPrefixOf(page.contents.at(-1)?.key, listPrefix)
              : undefined;
            next =
              hidden === undefined
                ? { continuationToken: page.nextContinuationToken }
                : { startAfter: `${hidden}${LAST_KEY}` };
          }

          const children = new Map<string, ReadonlyArray<VaultItem>>();
          for (const folder of folders.values())
            if (folder !== undefined)
              children.set(folder.id, [...folder.items.values()].sort(byName));
          return { children, partial };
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

    /** Folder rename, move and trash resume from the claim on the destination marker (#239). */
    const probeFolderMarker = (acctPrefix: string): Effect.Effect<void, StoreFailure, S3.S3R> =>
      Effect.gen(function* () {
        const key = `${acctPrefix}${HIDDEN_DIR_NAME}/${MARKER_PROBE_NAME}/`;
        yield* S3.putObject(config, key, new Uint8Array(0), NON_NATIVE_FILE_MIME, {
          [CLAIM_META_KEY]: MARKER_PROBE_CLAIM,
        });
        const marker = yield* headOrUndefined(key);
        if (marker?.metadata[CLAIM_META_KEY] !== MARKER_PROBE_CLAIM) {
          return yield* Effect.fail(folderMarkerMetadataUnsupported());
        }
      });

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
        if (probe.status === 412) return yield* probeFolderMarker(acctPrefix);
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
      maxPages: number,
    ): Effect.Effect<
      { readonly names: Set<string>; readonly complete: boolean },
      StoreFailure,
      S3.S3R
    > =>
      Effect.gen(function* () {
        const listPrefix = folderRel === "" ? acctPrefix : `${acctPrefix}${folderRel}/`;
        const names = new Set<string>();
        let calls = 0;
        let continuationToken: string | undefined = undefined;
        while (calls < maxPages) {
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
          if (!page.isTruncated || page.nextContinuationToken === undefined) {
            return { names, complete: true };
          }
          continuationToken = page.nextContinuationToken;
        }
        return { names, complete: false };
      });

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

    /**
     * The item `id` names: a file, else a folder. `expected: "folder"` checks both keys at once, so
     * a folder costs no extra round trip.
     */
    const getItemImpl = (id: string, expected?: "folder"): Effect.Effect<VaultItem, StoreFailure> =>
      run(
        Effect.gen(function* () {
          const { prefix: acctPrefix, relPath } = yield* resolveAny(id);
          if (relPath === "") return rootItem;

          const name = baseNameOfRelPath(relPath);
          const parent = parentIdOfRelPath(relPath);
          const fileKey = `${acctPrefix}${relPath}`;
          const markerKey = `${fileKey}/`;

          let file: S3.HeadResult | undefined;
          let marker: S3.HeadResult | undefined;
          if (expected === "folder") {
            [file, marker] = yield* Effect.all(
              [headOrUndefined(fileKey), headOrUndefined(markerKey)],
              { concurrency: 2 },
            );
          } else {
            file = yield* headOrUndefined(fileKey);
            if (file === undefined) marker = yield* headOrUndefined(markerKey);
          }
          if (file !== undefined) return fileItem(relPath, name, parent, file.lastModified);
          if (marker !== undefined)
            return { ...folderItem(relPath, name, parent), modifiedTime: marker.lastModified };
          if (yield* hasObjectsUnder(markerKey)) return folderItem(relPath, name, parent);
          return yield* Effect.fail(notFound());
        }),
      );

    const findChildrenByNameImpl = (
      folderId: string,
      name: string,
    ): Effect.Effect<ReadonlyArray<VaultItem>, StoreFailure> =>
      run(
        Effect.gen(function* () {
          const { prefix: acctPrefix, relPath: folderRel } = yield* resolveAny(folderId);
          const relPath = joinRelPath(folderRel, name);
          if (relPath === undefined || isHiddenPath(relPath)) return [];
          const key = `${acctPrefix}${relPath}`;
          const [file, isFolder] = yield* Effect.all(
            [headOrUndefined(key), hasObjectsUnder(`${key}/`)],
            { concurrency: 2 },
          );
          if (file !== undefined) return [fileItem(relPath, name, folderId, file.lastModified)];
          return isFolder ? [folderItem(relPath, name, folderId)] : [];
        }),
      );

    /**
     * HEAD of the object at `relPath` plus `sidecar`, the read of its folder's tag sidecar, when the
     * object is an image. Both run at once when the file name already says so.
     */
    const headWithSidecar = <A>(
      acctPrefix: string,
      relPath: string,
      sidecar: Effect.Effect<A, StoreFailure, S3.S3R>,
    ): Effect.Effect<
      { readonly head: S3.HeadResult; readonly sidecar: A | undefined },
      StoreFailure,
      S3.S3R
    > =>
      Effect.gen(function* () {
        const name = baseNameOfRelPath(relPath);
        const readHead = S3.headObject(config, `${acctPrefix}${relPath}`);
        if (isAllowlistedImageName(name)) {
          // A failed HEAD (a missing file) is the answer, whatever the sidecar read says.
          const [head, read] = yield* Effect.all([readHead, Effect.exit(sidecar)], {
            concurrency: 2,
          });
          return { head, sidecar: yield* read };
        }
        const head = yield* readHead;
        const isImage = imageMimeOf(resolvedBlobMime(name, head.contentType)) !== undefined;
        return { head, sidecar: isImage ? yield* sidecar : undefined };
      });

    /**
     * Moves one bounded batch of keys from `sourceRel/` to `destRel/`, staying under the Workers
     * Free 50-subrequest limit (see `FOLDER_BATCH_KEYS`). Before touching any child,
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
        const [page, destMarker] = yield* Effect.all(
          [
            S3.listObjectsV2(config, sourcePrefix, { maxKeys: FOLDER_BATCH_KEYS + 1 }),
            headOrUndefined(destPrefix),
          ],
          { concurrency: 2 },
        );

        if (page.contents.length === 0) {
          // Source is empty: either the final response of the last batch was lost (destination
          // already exists -> idempotent completion), or the source never existed (404).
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

        if (destMarker === undefined || destMarker.metadata[CLAIM_META_KEY] !== claim) {
          return yield* Effect.fail(nameExists(NAME_TAKEN));
        }

        const hasSourceMarker = page.contents.some((obj) => obj.key === sourcePrefix);
        const childKeys = page.contents.filter((obj) => obj.key !== sourcePrefix);
        const batch = childKeys.slice(0, FOLDER_BATCH_KEYS);
        yield* Effect.forEach(
          batch,
          (obj) =>
            Effect.gen(function* () {
              const destKey = `${destPrefix}${obj.key.slice(sourcePrefix.length)}`;
              const destHead = yield* headOrUndefined(destKey);
              let srcEtag = obj.etag;
              let srcSize = obj.size;
              if (srcEtag === undefined) {
                const srcHead = yield* S3.headObject(config, obj.key);
                srcEtag = srcHead.etag;
                srcSize = srcHead.contentLength ?? obj.size;
              }

              if (destHead === undefined) {
                yield* S3.copyObject(config, obj.key, destKey, srcEtag);
              } else {
                const sameSize =
                  destHead.contentLength === undefined || destHead.contentLength === srcSize;
                if (destHead.etag !== srcEtag || !sameSize) {
                  return yield* Effect.fail(conflict(false));
                }
              }
              yield* S3.deleteObject(config, obj.key);
            }),
          { concurrency: FOLDER_BATCH_CONCURRENCY, discard: true },
        );

        const totalProcessed = priorProcessed + batch.length;
        if (page.isTruncated || batch.length < childKeys.length) {
          return {
            done: false as const,
            cursor: encodeFolderCursor(destRel, totalProcessed, claim),
            processed: totalProcessed,
          };
        }
        if (hasSourceMarker) yield* S3.deleteObject(config, sourcePrefix);
        yield* S3.putObject(config, destPrefix, new Uint8Array(0), NON_NATIVE_FILE_MIME);
        return { done: true as const, modifiedTime: yield* nowIso };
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
            const item = yield* getItemImpl(folderId, "folder");
            if (!isLiveFolderItem(item)) return yield* Effect.fail(notFound());
          }
          return chain;
        }),

      getItem: (id) => getItemImpl(id),

      listChildren: listChildrenImpl,

      findChildrenByName: findChildrenByNameImpl,

      folderWalk: (rootFolderId) => {
        let tree: Effect.Success<ReturnType<typeof readTree>> | undefined;
        return (folderIds) =>
          Effect.gen(function* () {
            tree ??= yield* readTree(rootFolderId);
            const { children, partial } = tree;
            return { listings: folderIds.map((id) => children.get(id) ?? []), partial };
          });
      },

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
            const { acctPrefix, sourceRel, newName, destRel } = yield* resolveFolderDestination(
              id,
              change,
            );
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
              const [existingFile, destHasObjects] = yield* Effect.all(
                [headOrUndefined(destKey), hasObjectsUnder(destPrefix)],
                { concurrency: 2 },
              );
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

      releaseFolderClaim: (id, change, idempotencyKey) =>
        run(
          Effect.gen(function* () {
            const { acctPrefix, sourceRel, destRel } = yield* resolveFolderDestination(id, change);
            if (destRel === sourceRel || destRel.startsWith(`${sourceRel}/`)) {
              return yield* Effect.fail(invalidMove(CYCLE));
            }
            const expectedClaim = yield* folderClaim(idempotencyKey, sourceRel);
            const destPrefix = `${acctPrefix}${destRel}/`;
            const destMarker = yield* headOrUndefined(destPrefix);
            if (destMarker === undefined || destMarker.metadata[CLAIM_META_KEY] !== expectedClaim) {
              return;
            }
            const page = yield* S3.listObjectsV2(config, destPrefix, { maxKeys: 2 });
            if (
              !page.isTruncated &&
              page.commonPrefixes.length === 0 &&
              page.contents.length === 1 &&
              page.contents[0]!.key === destPrefix
            ) {
              yield* S3.deleteObject(config, destPrefix);
            }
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
              // Probe only the two derived slots (plain `<name>` and `<name> <n(claim)>`);
              // pre-deploy legacy `<name> N` slots are not probed and answer 404.
              const candidates = [baseName, claimedTrashFolderName(baseName, expectedClaim)];
              for (const candidateName of candidates) {
                const candidateRel = joinRelPath(trashParent, candidateName);
                if (candidateRel === undefined) continue;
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

            const sourceKey = `${acctPrefix}${relPath}`;
            const sourceHead = yield* headOrUndefined(sourceKey);
            if (sourceHead !== undefined) {
              // Single-step file trash: budget at most 50 S3 calls total (caller overhead 3 +
              // source HEAD 1 + existingDest HEAD 1 + bounded LIST pages + reserved 3 for guard
              // HEAD, copyObject, deleteObject).
              const desiredKey = `${acctPrefix}${desiredRel}`;
              const existingDest = yield* headOrUndefined(desiredKey);
              let destRel = desiredRel;
              if (existingDest !== undefined) {
                const spentCalls = TRASH_CALLER_OVERHEAD_CALLS + 2;
                const maxListPages = Math.max(
                  0,
                  MAX_SUBREQUESTS_PER_REQUEST - spentCalls - FILE_TRASH_FINALIZE_CALLS,
                );
                const { names: taken, complete } = yield* listDirectNamesCounted(
                  acctPrefix,
                  trashParent,
                  maxListPages,
                );
                const baseFileName = baseNameOfRelPath(desiredRel);
                const freeName = complete
                  ? uniqueAttachmentName(baseFileName, taken)
                  : randomTrashFileName(baseFileName);
                const joined = joinRelPath(trashParent, freeName);
                if (joined === undefined) return yield* Effect.fail(s3Unreachable());
                destRel = joined;
                const guardHead = yield* headOrUndefined(`${acctPrefix}${destRel}`);
                if (guardHead !== undefined) return yield* Effect.fail(s3Unreachable());
              }
              yield* S3.copyObject(config, sourceKey, `${acctPrefix}${destRel}`, sourceHead.etag);
              yield* S3.deleteObject(config, sourceKey);
              return { done: true as const, value: undefined };
            }

            // Plan step for batched folder trash (no listing): try plain `<name>` first, then the
            // claim-derived slot `<name> <n(claim)>`. With a client Idempotency-Key, probe both
            // markers first so a replay resumes in at most 2 HEADs regardless of how many legacy
            // slots exist in `.trash/`.
            // Accepted risk: if both `<name>` and `<name> <n(claim)>` are occupied by foreign
            // content (a ~2^-48 hash collision or a legacy sequential slot matching `n`), the plan
            // fails with `nameExists(NAME_TAKEN)`. During the deploy window, a keyed replay without
            // a cursor for an op that claimed a legacy `<name> N` slot (`N >= 1`) before deploy
            // will not probe that slot and will claim `<name> <n(claim)>` instead (leaving the
            // legacy marker's claim uncleared).
            const hasClientKey = options?.idempotencyKey !== undefined;
            const claim = yield* folderClaim(
              options?.idempotencyKey ?? crypto.randomUUID(),
              relPath,
            );
            const slotNames = [baseName, claimedTrashFolderName(baseName, claim)] as const;

            if (hasClientKey) {
              for (const slotName of slotNames) {
                const candidateRel = joinRelPath(trashParent, slotName);
                if (candidateRel === undefined) return yield* Effect.fail(s3Unreachable());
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

            for (const slotName of slotNames) {
              const candidateRel = joinRelPath(trashParent, slotName);
              if (candidateRel === undefined) return yield* Effect.fail(s3Unreachable());
              const candidateKey = `${acctPrefix}${candidateRel}`;
              const candidatePrefix = `${candidateKey}/`;
              const [existingFile, slotHasObjects] = yield* Effect.all(
                [headOrUndefined(candidateKey), hasObjectsUnder(candidatePrefix)],
                { concurrency: 2 },
              );
              if (existingFile !== undefined || slotHasObjects) continue;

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
              if (hasClientKey) {
                const racedMarker = yield* headOrUndefined(candidatePrefix);
                if (racedMarker !== undefined && racedMarker.metadata[CLAIM_META_KEY] === claim) {
                  return {
                    done: false as const,
                    cursor: encodeFolderCursor(candidateRel, 0, claim),
                    processed: 0,
                  };
                }
              }
            }

            return yield* Effect.fail(nameExists(NAME_TAKEN));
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
            // The whole folder is listed only when the wanted name is taken.
            const sameName = yield* findChildrenByNameImpl(folderId, name);
            const siblings = sameName.length === 0 ? [] : yield* listChildrenImpl(folderId);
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
            const { head, sidecar } = yield* headWithSidecar(
              acctPrefix,
              relPath,
              readSidecarLenient(acctPrefix, parentRelPath(relPath)),
            );
            return buildAttachmentRecord(id, relPath, head, sidecar ?? EMPTY_SIDECAR);
          }),
        ),

      tags: {
        edit: (id) =>
          run(
            Effect.gen(function* () {
              const { prefix: acctPrefix, relPath } = yield* resolveNonRoot(id);
              const name = baseNameOfRelPath(relPath);
              const folderRel = parentRelPath(relPath);
              const { head, sidecar: fetchedSidecar } = yield* headWithSidecar(
                acctPrefix,
                relPath,
                S3.getObjectTextWithEtag(
                  config,
                  sidecarKey(acctPrefix, folderRel),
                  MAX_SIDECAR_BYTES,
                ),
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
