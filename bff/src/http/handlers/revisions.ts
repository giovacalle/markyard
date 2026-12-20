// `GET /api/files/{id}/revisions`. The raw path id is validated, as on every file route.

import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { listFileRevisions } from "../../application/revisions.ts";
import { Api } from "../api.ts";
import { pathId, signedInSession, withVault } from "../request.ts";

export const RevisionsLive = HttpApiBuilder.group(Api, "revisions", (handlers) =>
  handlers.handle("listRevisions", () =>
    Effect.gen(function* () {
      const session = yield* signedInSession;
      return yield* listFileRevisions(yield* pathId("/api/files/", "/revisions")).pipe(
        withVault(session),
      );
    }),
  ),
);
