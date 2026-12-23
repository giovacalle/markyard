// Google Drive adapter for the `VaultStore` port (ADR 0007). Wraps the existing Drive HTTP
// helpers without changing request URLs, headers, error mapping, or stream pass-through.

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ResponseSink, type VaultStoreService } from "../application/ports.ts";
import {
  MAX_ATTACHMENT_TAGS,
  decodeAttachmentTags,
  diffTagAppProperties,
  imageMimeOf,
  nonTagAppPropertyCount,
  thumbnailUrl,
  uniqueAttachmentName,
  type AttachmentMeta,
  type BlobMeta,
} from "../domain/attachments.ts";
import {
  isBlobMime,
  isReadableBlob,
  kindOf,
  toChange,
  type DriveFile,
  type DriveRevision,
} from "../domain/drive.ts";
import { invalidRequest } from "../domain/errors.ts";
import type {
  AttachmentRecord,
  BlobItem,
  ItemChange,
  NoteRevision,
  VaultCapabilities,
  VaultItem,
} from "../domain/vault.ts";
import * as Drive from "./drive-client.ts";

export const DRIVE_CAPABILITIES: VaultCapabilities = {
  revisions: true,
  thumbnails: true,
  fullTextSearch: true,
  tags: true,
  trash: true,
  changes: "delta",
};

const toVaultItem = (file: DriveFile): VaultItem => ({
  id: file.id,
  name: file.name,
  kind: kindOf(file),
  modifiedTime: file.modifiedTime,
  ...(file.createdTime === undefined ? {} : { createdTime: file.createdTime }),
  parents: file.parents,
  live: !file.trashed,
  blob: isBlobMime(file.mimeType),
});

const toNoteRevision = (rev: DriveRevision): NoteRevision => ({
  etag: rev.etag,
  size: rev.fileSize,
  readable: isReadableBlob(rev),
});

const toBlobItem = (meta: BlobMeta): BlobItem => ({
  id: meta.id,
  mimeType: meta.mimeType,
  size: meta.size,
  parents: meta.parents,
  live: !meta.trashed,
  blob: isBlobMime(meta.mimeType),
});

const toThumbMeta = (meta: BlobMeta): BlobItem & { readonly thumbnail?: string } =>
  meta.thumbnailLink === undefined
    ? toBlobItem(meta)
    : { ...toBlobItem(meta), thumbnail: meta.thumbnailLink };

const toAttachmentRecord = (meta: AttachmentMeta): AttachmentRecord => ({
  ...toBlobItem(meta),
  name: meta.name,
  modifiedTime: meta.modifiedTime,
  ...(meta.createdTime === undefined ? {} : { createdTime: meta.createdTime }),
  tags: decodeAttachmentTags(meta.appProperties),
});

const toFileUpdate = (change: ItemChange): Drive.FileUpdate => ({
  name: change.name,
  parents:
    change.move === undefined
      ? undefined
      : { add: change.move.to, remove: change.move.from.join(",") },
});

const discard = (response: Response): void => {
  void response.body?.cancel().catch(() => undefined);
};

/** Builds a Drive-backed `VaultStore` bound to `accessToken` and the current request context. */
export const driveVaultStore = (
  accessToken: string,
): Effect.Effect<
  Required<Omit<VaultStoreService, "selfTest" | "pathToRoot">>,
  never,
  Drive.DriveR
> =>
  Effect.map(
    Effect.context<Drive.DriveR>(),
    (ctx): Required<Omit<VaultStoreService, "selfTest" | "pathToRoot">> => {
      const run = <A, E>(effect: Effect.Effect<A, E, Drive.DriveR>): Effect.Effect<A, E> =>
        Effect.flatMap(Effect.serviceOption(ResponseSink), (sink) =>
          Effect.provideContext(
            effect,
            Option.isSome(sink) ? Context.add(ctx, ResponseSink, sink.value) : ctx,
          ),
        );
      return {
        capabilities: DRIVE_CAPABILITIES,
        accountRootName: "My Drive",
        uploadNeedsContentLength: false,
        atomicFolderDestination: false,
        getItem: (id) => run(Drive.getFile(accessToken, id).pipe(Effect.map(toVaultItem))),
        listChildren: (folderId) =>
          run(
            Drive.listChildren(accessToken, folderId).pipe(Effect.map((fs) => fs.map(toVaultItem))),
          ),
        findChildrenByName: (folderId, name) =>
          run(
            Drive.findChildrenByName(accessToken, folderId, name).pipe(
              Effect.map((fs) => fs.map(toVaultItem)),
            ),
          ),
        folderWalk: () => (folderIds) =>
          run(
            Drive.listChildrenOfEach(accessToken, folderIds).pipe(
              Effect.map((listings) => ({
                listings: listings.map((files) => files.map(toVaultItem)),
                partial: false,
              })),
            ),
          ),
        listSubfolders: (folderId) =>
          run(
            Drive.listChildFolders(accessToken, folderId).pipe(
              Effect.map((fs) => fs.map(toVaultItem)),
            ),
          ),
        listSubfoldersOldestFirst: (parentId) =>
          run(
            Drive.findChildFolders(accessToken, parentId).pipe(
              Effect.map((fs) => fs.map(toVaultItem)),
            ),
          ),
        noteRevision: (id) =>
          run(Drive.getRevision(accessToken, id).pipe(Effect.map(toNoteRevision))),
        openFile: (id) => run(Drive.download(accessToken, id).pipe(Effect.map((res) => res.body))),
        saveNote: (id, ifMatch, body) => run(Drive.upload(accessToken, id, ifMatch, body)),
        createNote: (folderId, name, content) =>
          run(Drive.insertMarkdown(accessToken, folderId, name, content)),
        createFolder: (parentId, name) => run(Drive.createFolder(accessToken, parentId, name)),
        updateNote: (id, change) =>
          run(Drive.updateMarkdown(accessToken, id, toFileUpdate(change))),
        updateFolder: (id, change, options) =>
          options?.cursor !== undefined
            ? Effect.fail(invalidRequest("Invalid continuation cursor."))
            : run(
                Drive.updateFolder(accessToken, id, toFileUpdate(change)).pipe(
                  Effect.map((value) => ({ done: true as const, value })),
                ),
              ),
        releaseFolderClaim: () => Effect.void,
        trash: (id, options) =>
          options?.cursor !== undefined
            ? Effect.fail(invalidRequest("Invalid continuation cursor."))
            : run(
                Drive.trashFile(accessToken, id).pipe(
                  Effect.as({ done: true as const, value: undefined }),
                ),
              ),
        blobMeta: (id) => run(Drive.getBlobMeta(accessToken, id).pipe(Effect.map(toBlobItem))),
        // Looks for the wanted name before reading `body`, and lists the whole folder only when it
        // is taken; the narrow concurrent-upload race on Drive is accepted.
        uploadBlob: (folderId, name, mimeType, body) =>
          run(
            Effect.gen(function* () {
              const sameName = yield* Drive.findChildrenByName(accessToken, folderId, name);
              const siblings =
                sameName.length === 0 ? [] : yield* Drive.listChildren(accessToken, folderId);
              const finalName = uniqueAttachmentName(
                name,
                new Set(siblings.map((sibling) => sibling.name)),
              );
              const created = yield* Drive.uploadImage(
                accessToken,
                folderId,
                finalName,
                mimeType,
                body,
              );
              return { ...created, name: created.name ?? finalName };
            }),
          ),
        listAttachments: (folderId, range) =>
          run(Drive.listAttachments(accessToken, folderId, range)),
        attachment: (id) =>
          run(Drive.getAttachmentMeta(accessToken, id).pipe(Effect.map(toAttachmentRecord))),
        revisions: {
          list: (id) => run(Drive.listRevisions(accessToken, id)),
          meta: (id, revisionId) => run(Drive.getRevisionMeta(accessToken, id, revisionId)),
          open: (id, revisionId) =>
            run(
              Drive.downloadRevision(accessToken, id, revisionId).pipe(Effect.map((r) => r.body)),
            ),
        },
        thumbnails: {
          meta: (id) => run(Drive.getThumbMeta(accessToken, id).pipe(Effect.map(toThumbMeta))),
          open: (source, size) =>
            run(
              Effect.gen(function* () {
                const url = source === undefined ? undefined : thumbnailUrl(source, size);
                if (url === undefined) return undefined;
                const res = yield* Drive.fetchThumbnail(accessToken, url);
                if (res === undefined) return undefined;
                const mimeType = res.ok ? imageMimeOf(res.headers.get("content-type")) : undefined;
                if (mimeType !== undefined && res.body !== null)
                  return { mimeType, body: res.body };
                discard(res);
                return undefined;
              }),
            ),
        },
        fullTextSearch: {
          search: (queryText) =>
            run(
              Drive.searchFiles(accessToken, queryText).pipe(
                Effect.map((fs) => fs.map(toVaultItem)),
              ),
            ),
        },
        tags: {
          edit: (id) =>
            run(
              Effect.map(Drive.getAttachmentMeta(accessToken, id), (meta) => {
                const record = toAttachmentRecord(meta);
                return {
                  record,
                  replace: (nextTags) =>
                    Effect.gen(function* () {
                      const available = Math.max(
                        0,
                        MAX_ATTACHMENT_TAGS - nonTagAppPropertyCount(meta.appProperties),
                      );
                      if (nextTags.length > available) {
                        return yield* Effect.fail(
                          invalidRequest(
                            available === 0
                              ? "This image has no remaining Google Drive metadata slots for tags."
                              : `This image can have at most ${available} tags.`,
                          ),
                        );
                      }
                      const patch = diffTagAppProperties(meta.appProperties, nextTags);
                      if (patch === undefined) return record;
                      const updated = yield* run(
                        Drive.updateAttachmentAppProperties(accessToken, id, patch),
                      );
                      return toAttachmentRecord(updated);
                    }),
                };
              }),
            ),
        },
        changeFeed: {
          startToken: run(Drive.getStartPageToken(accessToken)),
          page: (pageToken) =>
            run(
              Drive.listChanges(accessToken, pageToken).pipe(
                Effect.map((p) => ({ changes: p.changes.map(toChange), next: p.next })),
              ),
            ),
        },
      };
    },
  );
