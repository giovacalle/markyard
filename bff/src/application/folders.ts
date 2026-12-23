// Folder use cases (port of Rust `core/src/folders.rs`). Each one runs after the session check,
// with the access token, the raw path id and, for body routes, the raw request body.

import * as Effect from "effect/Effect";

import { isValidId, type Node } from "../domain/drive.ts";
import {
  invalidMove,
  invalidName,
  invalidRequest,
  nameExists,
  NotFound,
  notFound,
  type Conflict,
  type InvalidRequest,
  type NameExists,
} from "../domain/errors.ts";
import { decodeFolderNameBody, folderNameProblem } from "../domain/folders.ts";
import { decodePatchBody } from "../domain/move.ts";
import { isValidIdempotencyKey } from "../domain/vault-paths.ts";
import { isLiveFolderItem, nodeOf, parentOf } from "../domain/vault.ts";
import { badMoveBody, checkDestinationId, CYCLE, pathToRoot, planMove, ROOT_MOVE } from "./move.ts";
import { VaultStore, type FolderStep, type StoreFailure, type VaultStoreService } from "./ports.ts";
import { rustTrim } from "../domain/text.ts";

type FolderEffect<A, E = StoreFailure> = Effect.Effect<A, E, VaultStore>;
type WriteFailure = StoreFailure | InvalidRequest | NameExists | Conflict;

const BAD_BODY = 'The request body must be JSON with a "name".';
const BAD_IDEMPOTENCY_KEY = "Invalid Idempotency-Key header.";
const NAME_TAKEN = "An item with this name already exists in this folder.";

const validateIdempotencyKey = (
  store: VaultStoreService,
  idempotencyKey: string | undefined,
): Effect.Effect<void, InvalidRequest> =>
  store.atomicFolderDestination &&
  idempotencyKey !== undefined &&
  !isValidIdempotencyKey(idempotencyKey)
    ? Effect.fail(invalidRequest(BAD_IDEMPOTENCY_KEY))
    : Effect.void;

/** The trimmed, valid folder name of a request, or its 400. */
const validFolderName = (raw: string): Effect.Effect<string, InvalidRequest> => {
  const name = rustTrim(raw);
  const problem = folderNameProblem(name);
  return problem === undefined ? Effect.succeed(name) : Effect.fail(invalidName(problem));
};

/** The trimmed, valid folder name of a `{"name"}` request body, or its 400. */
const folderName = (body: Uint8Array): Effect.Effect<string, InvalidRequest> => {
  const raw = decodeFolderNameBody(body);
  return raw === undefined ? Effect.fail(invalidRequest(BAD_BODY)) : validFolderName(raw);
};

/** The folder `id`, or 404 when the store has it but it is not a live folder. */
const liveFolder = (id: string) =>
  Effect.gen(function* () {
    const file = yield* (yield* VaultStore).getItem(id);
    return isLiveFolderItem(file) ? file : yield* Effect.fail(notFound());
  });

/**
 * The folder `id`, or `undefined` when it is already gone on an idempotent replay against a store
 * whose destination marker tracks the operation claim.
 */
const liveFolderOrMissing = (
  store: VaultStoreService,
  id: string,
  idempotencyKey: string | undefined,
) =>
  liveFolder(id).pipe(
    Effect.catch((err) =>
      err instanceof NotFound && store.atomicFolderDestination && idempotencyKey !== undefined
        ? Effect.succeed(undefined)
        : Effect.fail(err),
    ),
  );

/** `GET /api/root`: the account's vault root folder as a node, whatever it is. */
export const root = (rootFolderId: string): FolderEffect<Node> =>
  Effect.gen(function* () {
    return nodeOf(yield* (yield* VaultStore).getItem(rootFolderId));
  });

/** `GET /api/folders/{id}/children`: every live child of a folder, in store order. */
export const children = (id: string): FolderEffect<{ nodes: Array<Node> }> =>
  Effect.gen(function* () {
    if (!isValidId(id)) return yield* Effect.fail(notFound());
    // Backends may answer 200 with an empty list for an unknown or non-folder parent, so check it first.
    yield* liveFolder(id);
    const files = yield* (yield* VaultStore).listChildren(id);
    return { nodes: files.map(nodeOf) };
  });

/** `POST /api/folders/{id}/folders`: create a subfolder inside a folder. */
export const create = (
  parentFolderId: string,
  body: Uint8Array,
): FolderEffect<Node, WriteFailure> =>
  Effect.gen(function* () {
    if (!isValidId(parentFolderId)) return yield* Effect.fail(notFound());
    const name = yield* folderName(body);
    yield* liveFolder(parentFolderId);
    const store = yield* VaultStore;
    const taken = yield* store.findChildrenByName(parentFolderId, name);
    if (taken.length > 0) return yield* Effect.fail(nameExists(NAME_TAKEN));
    return yield* store.createFolder(parentFolderId, name);
  });

/**
 * `PATCH /api/folders/{id}`: rename and/or move a folder. A body without a `parentId` is a
 * rename, decoded as it always was. When `cursor` is present, resumes an in-progress batched move
 * or rename without re-running sibling collision or ancestor I/O checks.
 */
export const update = (
  rootFolderId: string,
  id: string,
  body: Uint8Array,
  cursor?: string,
  idempotencyKey?: string,
): FolderEffect<FolderStep<Node>, WriteFailure> =>
  Effect.gen(function* () {
    if (!isValidId(id)) return yield* Effect.fail(notFound());
    const patch = decodePatchBody(body);
    if (patch.kind === "rename")
      return yield* rename(rootFolderId, id, body, cursor, idempotencyKey);
    if (id === rootFolderId) return yield* Effect.fail(invalidMove(ROOT_MOVE));
    if (patch.kind === "invalid") return yield* badMoveBody();
    yield* checkDestinationId(patch.parentId);
    const name = patch.name === undefined ? undefined : yield* validFolderName(patch.name);
    const store = yield* VaultStore;
    yield* validateIdempotencyKey(store, idempotencyKey);
    if (cursor !== undefined) {
      return yield* store.updateFolder(
        id,
        { name, move: { to: patch.parentId, from: [] } },
        { cursor, idempotencyKey },
      );
    }
    const folder = yield* liveFolderOrMissing(store, id, idempotencyKey);
    if (folder === undefined) {
      const path = yield* pathToRoot(rootFolderId, patch.parentId);
      if (path.includes(id)) return yield* Effect.fail(invalidMove(CYCLE));
      return yield* store.updateFolder(
        id,
        { name, move: { to: patch.parentId, from: [] } },
        { idempotencyKey, sourceMissing: true },
      );
    }
    const change = yield* planMove(rootFolderId, folder, patch.parentId, name);
    return change === undefined
      ? { done: true as const, value: nodeOf(folder) }
      : yield* store.updateFolder(id, change, { idempotencyKey });
  });

/** A rename-only `PATCH /api/folders/{id}` (`{"name"}`): rename a folder in place. */
const rename = (
  rootFolderId: string,
  id: string,
  body: Uint8Array,
  cursor?: string,
  idempotencyKey?: string,
): FolderEffect<FolderStep<Node>, WriteFailure> =>
  Effect.gen(function* () {
    if (id === rootFolderId) {
      return yield* Effect.fail(invalidRequest("The root folder cannot be renamed."));
    }
    const name = yield* folderName(body);
    const store = yield* VaultStore;
    yield* validateIdempotencyKey(store, idempotencyKey);
    if (cursor !== undefined) {
      return yield* store.updateFolder(id, { name }, { cursor, idempotencyKey });
    }
    const folder = yield* liveFolderOrMissing(store, id, idempotencyKey);
    if (folder === undefined) {
      return yield* store.updateFolder(id, { name }, { idempotencyKey, sourceMissing: true });
    }
    if (folder.name === name) return { done: true as const, value: nodeOf(folder) };
    if (!store.atomicFolderDestination) {
      const parent = parentOf(folder);
      if (parent !== undefined && isValidId(parent)) {
        const taken = yield* store.findChildrenByName(parent, name);
        if (taken.some((c) => c.id !== id)) {
          return yield* Effect.fail(nameExists(NAME_TAKEN));
        }
      }
    }
    return yield* store.updateFolder(id, { name }, { idempotencyKey });
  });

/**
 * `POST /api/folders/{id}/release-claim`: release an empty destination marker left behind by a
 * cancelled or retargeted folder rename or move. Runs pure validation only so Drive makes zero
 * upstream calls.
 */
export const releaseClaim = (
  rootFolderId: string,
  id: string,
  body: Uint8Array,
  idempotencyKey?: string,
): FolderEffect<void, StoreFailure | InvalidRequest> =>
  Effect.gen(function* () {
    if (!isValidId(id)) return yield* Effect.fail(notFound());
    if (idempotencyKey === undefined || !isValidIdempotencyKey(idempotencyKey)) {
      return yield* Effect.fail(invalidRequest(BAD_IDEMPOTENCY_KEY));
    }
    const patch = decodePatchBody(body);
    if (patch.kind === "rename") {
      if (id === rootFolderId) {
        return yield* Effect.fail(invalidRequest("The root folder cannot be renamed."));
      }
      const name = yield* folderName(body);
      return yield* (yield* VaultStore).releaseFolderClaim(id, { name }, idempotencyKey);
    }
    if (id === rootFolderId) return yield* Effect.fail(invalidMove(ROOT_MOVE));
    if (patch.kind === "invalid") return yield* badMoveBody();
    yield* checkDestinationId(patch.parentId);
    const name = patch.name === undefined ? undefined : yield* validFolderName(patch.name);
    return yield* (yield* VaultStore).releaseFolderClaim(
      id,
      { name, move: { to: patch.parentId, from: [] } },
      idempotencyKey,
    );
  });

/** `DELETE /api/folders/{id}`: move a folder (and its contents) to the trash. */
export const remove = (
  rootFolderId: string,
  id: string,
  cursor?: string,
  idempotencyKey?: string,
): FolderEffect<FolderStep<void>, StoreFailure | InvalidRequest | NameExists | Conflict> =>
  Effect.gen(function* () {
    if (!isValidId(id)) return yield* Effect.fail(notFound());
    if (id === rootFolderId) {
      return yield* Effect.fail(invalidRequest("The root folder cannot be deleted."));
    }
    const store = yield* VaultStore;
    yield* validateIdempotencyKey(store, idempotencyKey);
    if (cursor === undefined) {
      const folder = yield* liveFolderOrMissing(store, id, idempotencyKey);
      return yield* store.trash(id, {
        rootFolderId,
        idempotencyKey,
        ...(folder === undefined ? { sourceMissing: true } : {}),
      });
    }
    return yield* store.trash(id, { rootFolderId, cursor, idempotencyKey });
  });
