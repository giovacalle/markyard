// `GET /api/changes/start-token` and `GET /api/changes?pageToken=`. The session is resolved first;
// `pageToken` is then read from the raw URL (first one wins).

import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { changesSince, startToken } from "../../application/changes.ts";
import { Api } from "../api.ts";
import { signedInSession, webRequest, withVault } from "../request.ts";

export const ChangesLive = HttpApiBuilder.group(Api, "changes", (handlers) =>
  handlers
    .handle("startToken", () =>
      Effect.flatMap(signedInSession, (session) => startToken.pipe(withVault(session))),
    )
    .handle("changes", () =>
      Effect.gen(function* () {
        const session = yield* signedInSession;
        const request = yield* webRequest;
        return yield* changesSince(new URL(request.url).searchParams.get("pageToken")).pipe(
          withVault(session),
        );
      }),
    ),
);
