// File use cases (port of Rust `core/src/files.rs`): read and save a file's bytes, rename a
// Markdown file, move a file to the trash. Each one runs for a signed-in session.

import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

import {
  MAX_FILE_BYTES,
  isEtagShaped,
  isHeaderValue,
  isValidId,
  type Node,
} from "../domain/drive.ts";
import {
  Conflict,
  driveUnreachable,
  invalidName,
  InvalidRequest,
  invalidRequest,
  NameExists,
  nameExists,
  notFound,
  preconditionRequired,
  tooLarge,
  uploadInterrupted,
  type NotFound,
  type PreconditionRequired,
  type TooLarge,
} from "../domain/errors.ts";
import { decodeRenameBody, nameProblem, parseU64 } from "../domain/files.ts";
import { decodePatchBody } from "../domain/move.ts";
import {
  isLiveFileItem,
  nodeOf,
  parentOf,
  type ItemChange,
  type UploadBody,
} from "../domain/vault.ts";
import { badMoveBody, checkDestinationId, planMove } from "./move.ts";
import { ResponseSink, VaultStore, type StoreFailure } from "./ports.ts";
import { rustTrim } from "../domain/text.ts";

/** What `GET /api/files/{id}/content` answers: the raw body stream and revision etag. */
export interface FileContent {
  readonly etag: string;
  /** The caller already holds this revision, so the file was not opened. */
  readonly notModified: boolean;
  /** Raw media body, unread (ADR 0003 constraint 1). */
  readonly body: ReadableStream<Uint8Array> | null;
}

/** Whether `If-None-Match` lists `etag`, comparing weakly as RFC 9110 asks. */
const listsEtag = (header: string | null, etag: string): boolean =>
  header !== null && header.split(",").some((tag) => rustTrim(tag).replace(/^W\//, "") === etag);

/**
 * `GET /api/files/{id}/content`: metadata first (type, size cap, etag), then the media stream,
 * unless the caller already holds the current revision.
 */
export const readContent = (
  id: string,
  ifNoneMatchHeader: string | null,
): Effect.Effect<FileContent, StoreFailure | NotFound | TooLarge, VaultStore> =>
  Effect.gen(function* () {
    if (!isValidId(id)) return yield* Effect.fail(notFound());
    const store = yield* VaultStore;
    const rev = yield* store.noteRevision(id);
    if (!rev.readable) return yield* Effect.fail(notFound());
    const size = parseU64(rev.size);
    if (size === undefined) return yield* Effect.fail(driveUnreachable());
    if (size > BigInt(MAX_FILE_BYTES)) return yield* Effect.fail(tooLarge());
    if (!isHeaderValue(rev.etag)) return yield* Effect.fail(driveUnreachable());
    if (listsEtag(ifNoneMatchHeader, rev.etag))
      return { etag: rev.etag, notModified: true, body: null };
    const body = yield* store.openFile(id);
    return { etag: rev.etag, notModified: false, body };
  });

/** The body of a save: a raw stream with its declared `Content-Length`, or a stream without one. */
export interface SaveBody {
  readonly stream: ReadableStream<Uint8Array> | null;
  readonly contentLength: number | undefined;
}

/** A body stream failed before its end, such as on a dropped connection. */
export class BodyInterrupted extends Data.TaggedError("BodyInterrupted")<{
  readonly cause: unknown;
}> {}

/**
 * Reads at most `max + 1` bytes of `stream`: the bytes, or `undefined` when there are more than
 * `max` (the rest is cancelled). Each caller maps `BodyInterrupted` to its own answer.
 */
export const readAtMost = (
  stream: ReadableStream<Uint8Array>,
  max: number,
): Effect.Effect<Uint8Array | undefined, BodyInterrupted> =>
  Effect.tryPromise({
    try: async () => {
      const reader = stream.getReader();
      try {
        const chunks: Array<Uint8Array> = [];
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.length;
          if (total > max) {
            await reader.cancel().catch(() => undefined);
            return undefined;
          }
          chunks.push(value);
        }
        const out = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          out.set(chunk, offset);
          offset += chunk.length;
        }
        return out;
      } finally {
        reader.releaseLock();
      }
    },
    catch: (cause) => new BodyInterrupted({ cause }),
  });

/**
 * `PUT /api/files/{id}/content`: the conditional Drive v2 media upload; returns the new etag.
 * A body with a `Content-Length` is streamed through untouched; one without (chunked) is read
 * into memory up to the cap, since Drive needs a length and Rust accepted any body.
 */
export const saveContent = (
  id: string,
  ifMatchHeader: string | null,
  body: SaveBody,
): Effect.Effect<
  string,
  StoreFailure | NotFound | PreconditionRequired | TooLarge | Conflict,
  VaultStore
> =>
  Effect.gen(function* () {
    if (!isValidId(id)) return yield* Effect.fail(notFound());
    const ifMatch = ifMatchHeader?.trim();
    if (ifMatch === undefined || !isEtagShaped(ifMatch))
      return yield* Effect.fail(preconditionRequired());
    let upload: UploadBody;
    if (body.contentLength !== undefined) {
      if (body.contentLength > MAX_FILE_BYTES) return yield* Effect.fail(tooLarge());
      upload =
        body.stream === null
          ? new Uint8Array(0)
          : { stream: body.stream, length: body.contentLength };
    } else {
      const bytes =
        body.stream === null
          ? new Uint8Array(0)
          : yield* readAtMost(body.stream, MAX_FILE_BYTES).pipe(Effect.mapError(uploadInterrupted));
      if (bytes === undefined) return yield* Effect.fail(tooLarge());
      upload = bytes;
    }
    return yield* (yield* VaultStore).saveNote(id, ifMatch, upload);
  });

type UpdateFailure = StoreFailure | NotFound | InvalidRequest | NameExists;

/** The trimmed, valid Markdown file name of a request, or its 400. */
const fileName = (rawName: string): Effect.Effect<string, InvalidRequest> => {
  const name = rustTrim(rawName);
  const problem = nameProblem(name);
  return problem === undefined ? Effect.succeed(name) : Effect.fail(invalidName(problem));
};

/** Applies a store update to a Markdown file; its new etag goes out as `ETag`. */
const applyUpdate = (
  id: string,
  update: ItemChange,
): Effect.Effect<Node, StoreFailure, VaultStore | ResponseSink> =>
  Effect.gen(function* () {
    const { node, etag } = yield* (yield* VaultStore).updateNote(id, update);
    (yield* ResponseSink).setHeader("etag", etag);
    return node;
  });

/**
 * `PATCH /api/files/{id}`: rename and/or move a live Markdown file; the new etag goes out as
 * `ETag`. A body without a `parentId` is a rename, decoded as it always was.
 */
export const updateFile = (
  rootFolderId: string,
  id: string,
  rawBody: Uint8Array,
): Effect.Effect<Node, UpdateFailure, VaultStore | ResponseSink> =>
  Effect.gen(function* () {
    if (!isValidId(id)) return yield* Effect.fail(notFound());
    const body = decodePatchBody(rawBody);
    if (body.kind === "rename") return yield* renameFile(id, rawBody);
    if (body.kind === "invalid") return yield* badMoveBody();
    yield* checkDestinationId(body.parentId);
    const name = body.name === undefined ? undefined : yield* fileName(body.name);
    const file = yield* (yield* VaultStore).getItem(id);
    if (!isLiveFileItem(file)) return yield* Effect.fail(notFound());
    const update = yield* planMove(rootFolderId, file, body.parentId, name);
    return update === undefined ? nodeOf(file) : yield* applyUpdate(id, update);
  });

/** A rename-only `PATCH /api/files/{id}` (`{"name"}`), as Rust `files::rename` answered it. */
const renameFile = (
  id: string,
  rawBody: Uint8Array,
): Effect.Effect<Node, UpdateFailure, VaultStore | ResponseSink> =>
  Effect.gen(function* () {
    const rawName = decodeRenameBody(rawBody);
    if (rawName === undefined)
      return yield* Effect.fail(invalidRequest('The request body must be JSON with a "name".'));
    const name = yield* fileName(rawName);
    const store = yield* VaultStore;
    const file = yield* store.getItem(id);
    if (!isLiveFileItem(file)) return yield* Effect.fail(notFound());
    if (file.name === name) return nodeOf(file);
    const parent = parentOf(file);
    if (parent !== undefined && isValidId(parent)) {
      const taken = yield* store.findChildrenByName(parent, name);
      if (taken.some((c) => c.id !== id))
        return yield* Effect.fail(
          nameExists("A file with this name already exists in this folder."),
        );
    }
    return yield* applyUpdate(id, { name });
  });

/** `DELETE /api/files/{id}`: move a live file (never a folder) to the trash. */
export const trashFile = (
  id: string,
  rootFolderId?: string,
): Effect.Effect<void, StoreFailure | NotFound, VaultStore> =>
  Effect.gen(function* () {
    if (!isValidId(id)) return yield* Effect.fail(notFound());
    const store = yield* VaultStore;
    const file = yield* store.getItem(id);
    if (!isLiveFileItem(file)) return yield* Effect.fail(notFound());
    yield* store
      .trash(id, rootFolderId === undefined ? undefined : { rootFolderId })
      .pipe(
        Effect.catch((err) =>
          err instanceof InvalidRequest || err instanceof NameExists || err instanceof Conflict
            ? Effect.fail(driveUnreachable())
            : Effect.fail(err),
        ),
      );
  });
