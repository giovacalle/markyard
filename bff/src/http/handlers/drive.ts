// `GET`/`POST /api/drive/folders`: the Drive folder picker. The session is checked first.

import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { createDriveFolder, listDriveFolders } from "../../application/driveFolders.ts";
import { Api } from "../api.ts";
import { bodyBytes, queryParam, signedInSession, withVault } from "../request.ts";

export const DriveLive = HttpApiBuilder.group(Api, "drive", (handlers) =>
  handlers
    .handle("listFolders", () =>
      Effect.gen(function* () {
        const session = yield* signedInSession;
        return yield* listDriveFolders(yield* queryParam("parentId")).pipe(withVault(session));
      }),
    )
    .handleRaw("createFolder", () =>
      Effect.gen(function* () {
        const session = yield* signedInSession;
        return yield* createDriveFolder(yield* bodyBytes).pipe(withVault(session));
      }),
    ),
);
