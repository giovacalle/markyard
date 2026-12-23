// The Drive folder picker: browse the folders of the signed-in account's whole Drive (not only
// the vault) and create one, so the account can choose its vault root. `root` is My Drive.

import * as Effect from "effect/Effect";

import { isValidId, type Node } from "../domain/drive.ts";
import {
  invalidName,
  invalidRequest,
  nameExists,
  notFound,
  type InvalidRequest,
  type NameExists,
} from "../domain/errors.ts";
import { folderNameProblem } from "../domain/folders.ts";
import { parseJson } from "../domain/session.ts";
import { isLiveFolderItem, nodeOf } from "../domain/vault.ts";
import { VaultStore, type StoreFailure } from "./ports.ts";
import { rustTrim } from "../domain/text.ts";

export const MY_DRIVE = "root";
const BAD_BODY = 'The request body must be JSON with a "name" and an optional "parentId".';
const NAME_TAKEN = "An item with this name already exists in this folder.";

export interface FolderListing {
  readonly parent: { readonly id: string; readonly name: string };
  readonly folders: ReadonlyArray<Node>;
}

/** The `{id, name}` of a picker parent: the account root as is, any other id a live folder (else 404). */
const pickerParent = (
  id: string,
): Effect.Effect<{ id: string; name: string }, StoreFailure, VaultStore> =>
  Effect.gen(function* () {
    const store = yield* VaultStore;
    if (id === MY_DRIVE) return { id: MY_DRIVE, name: store.accountRootName };
    if (!isValidId(id)) return yield* Effect.fail(notFound());
    const folder = yield* store.getItem(id);
    return isLiveFolderItem(folder)
      ? { id: folder.id, name: folder.name }
      : yield* Effect.fail(notFound());
  });

const byName = (a: Node, b: Node): number => {
  const la = a.name.toLowerCase();
  const lb = b.name.toLowerCase();
  return la < lb ? -1 : la > lb ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
};

/** `GET /api/drive/folders?parentId=`: the live subfolders of a folder, by name (case-insensitive). */
export const listDriveFolders = (
  rawParentId: string | null,
): Effect.Effect<FolderListing, StoreFailure, VaultStore> =>
  Effect.gen(function* () {
    const parent = yield* pickerParent(
      rawParentId === null || rawParentId === "" ? MY_DRIVE : rawParentId,
    );
    const files = yield* (yield* VaultStore).listSubfolders(parent.id);
    return { parent, folders: files.filter(isLiveFolderItem).map(nodeOf).sort(byName) };
  });

const decodeBody = (bytes: Uint8Array): { parentId: string; name: string } | undefined => {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  const json = parseJson(text);
  if (typeof json !== "object" || json === null || Array.isArray(json)) return undefined;
  const { name, parentId } = json as Record<string, unknown>;
  if (typeof name !== "string") return undefined;
  if (parentId !== undefined && parentId !== null && typeof parentId !== "string") return undefined;
  return { name, parentId: typeof parentId === "string" && parentId !== "" ? parentId : MY_DRIVE };
};

/** `POST /api/drive/folders`: create a folder in My Drive or a live folder of the account. */
export const createDriveFolder = (
  body: Uint8Array,
): Effect.Effect<Node, StoreFailure | InvalidRequest | NameExists, VaultStore> =>
  Effect.gen(function* () {
    const input = decodeBody(body);
    if (input === undefined) return yield* Effect.fail(invalidRequest(BAD_BODY));
    const name = rustTrim(input.name);
    const problem = folderNameProblem(name);
    if (problem !== undefined) return yield* Effect.fail(invalidName(problem));
    const parent = yield* pickerParent(input.parentId);
    const store = yield* VaultStore;
    const taken = yield* store.findChildrenByName(parent.id, name);
    if (taken.length > 0) return yield* Effect.fail(nameExists(NAME_TAKEN));
    return yield* store.createFolder(parent.id, name);
  });
