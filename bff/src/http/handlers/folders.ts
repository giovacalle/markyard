// Folder routes (port of Rust `core/src/folders.rs`). Each handler checks the session first, as
// Rust does, then hands the raw (still percent-encoded) path id to the use case. Body routes use
// `handleRaw` and decode the body by hand so a bad body keeps Rust's 400 `invalid_request`.

import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as Folders from "../../application/folders.ts";
import { Api } from "../api.ts";
import { accessToken, bodyBytes, pathId, vaultAccess, withVault } from "../request.ts";

const PREFIX = "/api/folders/";

export const FoldersLive = HttpApiBuilder.group(Api, "folders", (handlers) =>
  handlers
    .handle("root", () =>
      Effect.flatMap(vaultAccess, ({ token, rootFolderId }) =>
        Folders.root(rootFolderId).pipe(withVault(token)),
      ),
    )
    .handle("children", () =>
      Effect.gen(function* () {
        const token = yield* accessToken;
        return yield* Folders.children(yield* pathId(PREFIX, "/children")).pipe(withVault(token));
      }),
    )
    .handleRaw("createFolder", () =>
      Effect.gen(function* () {
        const token = yield* accessToken;
        const id = yield* pathId(PREFIX, "/folders");
        return yield* Folders.create(id, yield* bodyBytes).pipe(withVault(token));
      }),
    )
    .handleRaw("updateFolder", () =>
      Effect.gen(function* () {
        const { token, rootFolderId } = yield* vaultAccess;
        const id = yield* pathId(PREFIX);
        return yield* Folders.update(rootFolderId, id, yield* bodyBytes).pipe(withVault(token));
      }),
    )
    .handle("deleteFolder", () =>
      Effect.gen(function* () {
        const { token, rootFolderId } = yield* vaultAccess;
        return yield* Folders.remove(rootFolderId, yield* pathId(PREFIX)).pipe(withVault(token));
      }),
    ),
);
