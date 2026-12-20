// What moving a file or a folder has to check before Drive is asked: the destination is a live
// folder inside the root folder, a folder never lands inside itself, and no sibling in the
// destination already has the item's (new) name.

import * as Effect from "effect/Effect";

import { isValidId } from "../domain/drive.ts";
import {
  invalidMove,
  invalidRequest,
  nameExists,
  notFound,
  type InvalidRequest,
  type NameExists,
} from "../domain/errors.ts";
import { isLiveFolderItem, parentOf, type ItemChange, type VaultItem } from "../domain/vault.ts";
import { VaultStore, type StoreFailure } from "./ports.ts";

/** How many folders a destination may sit below the root folder. */
export const MAX_MOVE_DEPTH = 64;

export const BAD_MOVE_BODY = 'The request body must be JSON with a "name", a "parentId", or both.';
export const CYCLE = "Cannot move a folder into itself or one of its subfolders.";
export const ROOT_MOVE = "The root folder cannot be moved.";
const NAME_TAKEN = "An item with this name already exists in this folder.";

export type MoveFailure = StoreFailure | InvalidRequest | NameExists;

/** The body of a move that is not `{"parentId": "<string>", "name"?: "<string>"}`. */
export const badMoveBody = (): Effect.Effect<never, InvalidRequest> =>
  Effect.fail(invalidRequest(BAD_MOVE_BODY));

/** A destination id that cannot be a valid id is a folder that does not exist. */
export const checkDestinationId = (id: string): Effect.Effect<void, StoreFailure> =>
  isValidId(id) ? Effect.void : Effect.fail(notFound());

/**
 * The folder ids from `folderId` up to and including the root folder, or 404 when `folderId` is
 * not a live folder inside it. Also the subtree check of the blob route.
 */
export const pathToRoot = (
  rootFolderId: string,
  folderId: string,
): Effect.Effect<ReadonlyArray<string>, StoreFailure, VaultStore> =>
  Effect.gen(function* () {
    const store = yield* VaultStore;
    if (store.pathToRoot !== undefined) {
      return yield* store.pathToRoot(rootFolderId, folderId);
    }
    const path: Array<string> = [];
    let current: string | undefined = folderId;
    while (
      current !== undefined &&
      isValidId(current) &&
      !path.includes(current) &&
      path.length <= MAX_MOVE_DEPTH
    ) {
      path.push(current);
      if (current === rootFolderId) return path;
      const folder = yield* store.getItem(current);
      if (!isLiveFolderItem(folder)) break;
      current = parentOf(folder);
    }
    return yield* Effect.fail(notFound());
  });

/**
 * The store update that moves `item` into `destination` (renamed to `name` when given), or
 * `undefined` when it is already there under that name.
 */
export const planMove = (
  rootFolderId: string,
  item: VaultItem,
  destination: string,
  name: string | undefined,
): Effect.Effect<ItemChange | undefined, MoveFailure, VaultStore> =>
  Effect.gen(function* () {
    const store = yield* VaultStore;
    const path = yield* pathToRoot(rootFolderId, destination);
    if (path.includes(item.id)) return yield* Effect.fail(invalidMove(CYCLE));
    const finalName = name ?? item.name;
    const inPlace = item.parents.includes(destination);
    if (inPlace && finalName === item.name) return undefined;
    if (!(item.kind === "folder" && store.atomicFolderDestination)) {
      const siblings = yield* store.listChildren(destination);
      if (siblings.some((c) => c.id !== item.id && c.name === finalName)) {
        return yield* Effect.fail(nameExists(NAME_TAKEN));
      }
    }
    return {
      name: finalName === item.name ? undefined : finalName,
      move: inPlace ? undefined : { to: destination, from: item.parents },
    };
  });
