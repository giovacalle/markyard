// Google Drive adapter for the `VaultStore` port (ADR 0007). Wraps the existing Drive HTTP
// helpers without changing request URLs, headers, error mapping, or stream pass-through.

import * as Effect from "effect/Effect";

import type { VaultStoreService } from "../application/ports.ts";
import {
  isBlobMime,
  isReadableBlob,
  kindOf,
  type DriveFile,
  type DriveRevision,
} from "../domain/drive.ts";
import type { ItemChange, NoteRevision, VaultItem } from "../domain/vault.ts";
import * as Drive from "./drive-client.ts";

const toVaultItem = (file: DriveFile): VaultItem => ({
  id: file.id,
  name: file.name,
  kind: kindOf(file),
  modifiedTime: file.modifiedTime,
  parents: file.parents,
  live: !file.trashed,
  blob: isBlobMime(file.mimeType),
});

const toNoteRevision = (rev: DriveRevision): NoteRevision => ({
  etag: rev.etag,
  size: rev.fileSize,
  readable: isReadableBlob(rev),
});

const toFileUpdate = (change: ItemChange): Drive.FileUpdate => ({
  name: change.name,
  parents:
    change.move === undefined
      ? undefined
      : { add: change.move.to, remove: change.move.from.join(",") },
});

/** Builds a Drive-backed `VaultStore` bound to `accessToken` and the current request context. */
export const driveVaultStore = (
  accessToken: string,
): Effect.Effect<VaultStoreService, never, Drive.DriveR> =>
  Effect.map(Effect.context<Drive.DriveR>(), (ctx): VaultStoreService => {
    const run = <A, E>(effect: Effect.Effect<A, E, Drive.DriveR>): Effect.Effect<A, E> =>
      Effect.provideContext(effect, ctx);
    return {
      getItem: (id) => run(Drive.getFile(accessToken, id).pipe(Effect.map(toVaultItem))),
      listChildren: (folderId) =>
        run(
          Drive.listChildren(accessToken, folderId).pipe(Effect.map((fs) => fs.map(toVaultItem))),
        ),
      listSubfolders: (folderId) =>
        run(
          Drive.listChildFolders(accessToken, folderId).pipe(
            Effect.map((fs) => fs.map(toVaultItem)),
          ),
        ),
      noteRevision: (id) =>
        run(Drive.getRevision(accessToken, id).pipe(Effect.map(toNoteRevision))),
      openNote: (id) => run(Drive.download(accessToken, id).pipe(Effect.map((res) => res.body))),
      saveNote: (id, ifMatch, body) => run(Drive.upload(accessToken, id, ifMatch, body)),
      createNote: (folderId, name, content) =>
        run(Drive.insertMarkdown(accessToken, folderId, name, content)),
      createFolder: (parentId, name) => run(Drive.createFolder(accessToken, parentId, name)),
      updateNote: (id, change) => run(Drive.updateMarkdown(accessToken, id, toFileUpdate(change))),
      updateFolder: (id, change) => run(Drive.updateFolder(accessToken, id, toFileUpdate(change))),
      trash: (id) => run(Drive.trashFile(accessToken, id)),
    };
  });
