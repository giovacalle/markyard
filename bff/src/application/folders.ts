// Folder use cases (port of Rust `core/src/folders.rs`). Each one runs after the session check,
// with the access token, the raw path id and, for body routes, the raw request body.

import * as Effect from "effect/Effect";

import { isValidId, type Node } from "../domain/drive.ts";
import {
  invalidMove,
  invalidName,
  invalidRequest,
  nameExists,
  notFound,
  type Conflict,
  type InvalidRequest,
  type NameExists,
} from "../domain/errors.ts";
import { decodeFolderNameBody, folderNameProblem, rustTrim } from "../domain/folders.ts";
import { decodePatchBody } from "../domain/move.ts";
import { isLiveFolderItem, nodeOf, parentOf } from "../domain/vault.ts";
import { badMoveBody, checkDestinationId, planMove, ROOT_MOVE } from "./move.ts";
import { VaultStore, type FolderStep, type StoreFailure } from "./ports.ts";

type FolderEffect<A, E = StoreFailure> = Effect.Effect<A, E, VaultStore>;
type WriteFailure = StoreFailure | InvalidRequest | NameExists | Conflict;

const BAD_BODY = 'The request body must be JSON with a "name".';
const NAME_TAKEN = "An item with this name already exists in this folder.";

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
    const siblings = yield* store.listChildren(parentFolderId);
    if (siblings.some((c) => c.name === name)) return yield* Effect.fail(nameExists(NAME_TAKEN));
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
): FolderEffect<FolderStep<Node>, WriteFailure> =>
  Effect.gen(function* () {
    if (!isValidId(id)) return yield* Effect.fail(notFound());
    const patch = decodePatchBody(body);
    if (patch.kind === "rename") return yield* rename(rootFolderId, id, body, cursor);
    if (id === rootFolderId) return yield* Effect.fail(invalidMove(ROOT_MOVE));
    if (patch.kind === "invalid") return yield* badMoveBody();
    yield* checkDestinationId(patch.parentId);
    const name = patch.name === undefined ? undefined : yield* validFolderName(patch.name);
    if (cursor !== undefined) {
      return yield* (yield* VaultStore).updateFolder(
        id,
        { name, move: { to: patch.parentId, from: [] } },
        cursor,
      );
    }
    const folder = yield* liveFolder(id);
    const change = yield* planMove(rootFolderId, folder, patch.parentId, name);
    return change === undefined
      ? { done: true as const, value: nodeOf(folder) }
      : yield* (yield* VaultStore).updateFolder(id, change);
  });

/** A rename-only `PATCH /api/folders/{id}` (`{"name"}`): rename a folder in place. */
const rename = (
  rootFolderId: string,
  id: string,
  body: Uint8Array,
  cursor?: string,
): FolderEffect<FolderStep<Node>, WriteFailure> =>
  Effect.gen(function* () {
    if (id === rootFolderId) {
      return yield* Effect.fail(invalidRequest("The root folder cannot be renamed."));
    }
    const name = yield* folderName(body);
    const store = yield* VaultStore;
    if (cursor !== undefined) {
      return yield* store.updateFolder(id, { name }, cursor);
    }
    const folder = yield* liveFolder(id);
    if (folder.name === name) return { done: true as const, value: nodeOf(folder) };
    if (!store.atomicFolderDestination) {
      const parent = parentOf(folder);
      if (parent !== undefined && isValidId(parent)) {
        const siblings = yield* store.listChildren(parent);
        if (siblings.some((c) => c.id !== id && c.name === name)) {
          return yield* Effect.fail(nameExists(NAME_TAKEN));
        }
      }
    }
    return yield* store.updateFolder(id, { name });
  });

/** `DELETE /api/folders/{id}`: move a folder (and its contents) to the trash. */
export const remove = (
  rootFolderId: string,
  id: string,
  cursor?: string,
): FolderEffect<FolderStep<void>, StoreFailure | InvalidRequest | NameExists | Conflict> =>
  Effect.gen(function* () {
    if (!isValidId(id)) return yield* Effect.fail(notFound());
    if (id === rootFolderId) {
      return yield* Effect.fail(invalidRequest("The root folder cannot be deleted."));
    }
    if (cursor === undefined) {
      yield* liveFolder(id);
    }
    return yield* (yield* VaultStore).trash(id, { rootFolderId, cursor });
  });
