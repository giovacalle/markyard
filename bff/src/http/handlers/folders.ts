// Folder routes (port of Rust `core/src/folders.rs`). Each handler checks the session first, as
// Rust does, then hands the raw (still percent-encoded) path id to the use case. Body routes use
// `handleRaw` and decode the body by hand so a bad body keeps Rust's 400 `invalid_request`.

import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as Folders from "../../application/folders.ts";
import { Api } from "../api.ts";
import {
  bodyBytes,
  pathId,
  queryParam,
  requestHeader,
  signedInSession,
  vaultAccess,
  withVault,
} from "../request.ts";
import { respond } from "../routes/respond.ts";

const PREFIX = "/api/folders/";

const batchAccepted = (cursor: string, processed: number) =>
  respond(
    new Response(JSON.stringify({ cursor, processed }), {
      status: 202,
      headers: { "content-type": "application/json" },
    }),
  );

export const FoldersLive = HttpApiBuilder.group(Api, "folders", (handlers) =>
  handlers
    .handle("root", () =>
      Effect.flatMap(vaultAccess, ({ session, rootFolderId }) =>
        Folders.root(rootFolderId).pipe(withVault(session)),
      ),
    )
    .handle("children", () =>
      Effect.gen(function* () {
        const session = yield* signedInSession;
        return yield* Folders.children(yield* pathId(PREFIX, "/children")).pipe(withVault(session));
      }),
    )
    .handleRaw("createFolder", () =>
      Effect.gen(function* () {
        const session = yield* signedInSession;
        const id = yield* pathId(PREFIX, "/folders");
        return yield* Folders.create(id, yield* bodyBytes).pipe(withVault(session));
      }),
    )
    .handleRaw("updateFolder", () =>
      Effect.gen(function* () {
        const { session, rootFolderId } = yield* vaultAccess;
        const id = yield* pathId(PREFIX);
        const cursor = (yield* queryParam("cursor")) ?? undefined;
        const idempotencyKey = yield* requestHeader("idempotency-key");
        const step = yield* Folders.update(
          rootFolderId,
          id,
          yield* bodyBytes,
          cursor,
          idempotencyKey,
        ).pipe(withVault(session));
        return step.done ? step.value : batchAccepted(step.cursor, step.processed);
      }),
    )
    .handleRaw("releaseFolderClaim", () =>
      Effect.gen(function* () {
        const { session, rootFolderId } = yield* vaultAccess;
        const id = yield* pathId(PREFIX, "/release-claim");
        const idempotencyKey = yield* requestHeader("idempotency-key");
        yield* Folders.releaseClaim(rootFolderId, id, yield* bodyBytes, idempotencyKey).pipe(
          withVault(session),
        );
        return undefined;
      }),
    )
    .handle("deleteFolder", () =>
      Effect.gen(function* () {
        const { session, rootFolderId } = yield* vaultAccess;
        const cursor = (yield* queryParam("cursor")) ?? undefined;
        const idempotencyKey = yield* requestHeader("idempotency-key");
        const step = yield* Folders.remove(
          rootFolderId,
          yield* pathId(PREFIX),
          cursor,
          idempotencyKey,
        ).pipe(withVault(session));
        return step.done ? undefined : batchAccepted(step.cursor, step.processed);
      }),
    ),
);
