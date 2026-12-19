// Version history use cases: list a file's revisions newest first, and stream the bytes
// of one revision. Both only answer for a live blob file (not a folder, a Google Doc, the trash).

import * as Effect from "effect/Effect";

import { MAX_FILE_BYTES, isValidId } from "../domain/drive.ts";
import {
  driveUnreachable,
  notFound,
  notImplemented,
  tooLarge,
  type NotImplemented,
  type TooLarge,
} from "../domain/errors.ts";
import { newestFirst, type Revision } from "../domain/revisions.ts";
import { isLiveFileItem } from "../domain/vault.ts";
import { VaultStore, type StoreFailure } from "./ports.ts";

/** A live blob file, or 404. */
const liveFile = (id: string): Effect.Effect<void, StoreFailure, VaultStore> =>
  Effect.gen(function* () {
    const file = yield* (yield* VaultStore).getItem(id);
    if (!isLiveFileItem(file)) return yield* Effect.fail(notFound());
  });

/** `GET /api/files/{id}/revisions`. */
export const listFileRevisions = (
  id: string,
): Effect.Effect<
  { readonly revisions: ReadonlyArray<Revision> },
  StoreFailure | NotImplemented,
  VaultStore
> =>
  Effect.gen(function* () {
    if (!isValidId(id)) return yield* Effect.fail(notFound());
    const { revisions } = yield* VaultStore;
    if (revisions === undefined) return yield* Effect.fail(notImplemented());
    yield* liveFile(id);
    return { revisions: newestFirst(yield* revisions.list(id)) };
  });

/**
 * `GET /api/files/{id}/revisions/{revisionId}`: the revision's size is checked against the 10 MB
 * cap before its bytes are asked for; the answer is the backend's media body, unread.
 */
export const readRevision = (
  id: string,
  revisionId: string,
): Effect.Effect<
  ReadableStream<Uint8Array> | null,
  StoreFailure | TooLarge | NotImplemented,
  VaultStore
> =>
  Effect.gen(function* () {
    if (!isValidId(revisionId) || !isValidId(id)) return yield* Effect.fail(notFound());
    const { revisions } = yield* VaultStore;
    if (revisions === undefined) return yield* Effect.fail(notImplemented());
    yield* liveFile(id);
    const meta = yield* revisions.meta(id, revisionId);
    if (meta.size === undefined) return yield* Effect.fail(driveUnreachable());
    if (meta.size > MAX_FILE_BYTES) return yield* Effect.fail(tooLarge());
    return yield* revisions.open(id, revisionId);
  });
