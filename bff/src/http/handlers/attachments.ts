// `GET /api/attachments?folder=&uploadedFrom=&uploadedBefore=`,
// `GET /api/attachments/{id}`, `PATCH /api/attachments/{id}` and `PATCH /api/attachments/{id}/tags`.

import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  attachmentsFolderPath,
  getAttachment,
  listAttachments,
  renameAttachment,
  updateAttachmentTags,
  uploadedRange,
} from "../../application/attachments.ts";
import { Api } from "../api.ts";
import { bodyBytes, pathId, queryParam, vaultAccess, withVault } from "../request.ts";

const PREFIX = "/api/attachments/";

export const AttachmentsListLive = HttpApiBuilder.group(Api, "attachments", (handlers) =>
  handlers
    .handle("listAttachments", () =>
      Effect.gen(function* () {
        const { token, rootFolderId } = yield* vaultAccess;
        const folderPath = yield* attachmentsFolderPath(yield* queryParam("folder"));
        const range = yield* uploadedRange(
          yield* queryParam("uploadedFrom"),
          yield* queryParam("uploadedBefore"),
        );
        return yield* listAttachments({ rootFolderId, folderPath }, range).pipe(withVault(token));
      }),
    )
    .handle("getAttachment", () =>
      Effect.gen(function* () {
        const { token, rootFolderId } = yield* vaultAccess;
        return yield* getAttachment(rootFolderId, yield* pathId(PREFIX)).pipe(withVault(token));
      }),
    )
    .handleRaw("renameAttachment", () =>
      Effect.gen(function* () {
        const { token, rootFolderId } = yield* vaultAccess;
        return yield* renameAttachment(rootFolderId, yield* pathId(PREFIX), yield* bodyBytes).pipe(
          withVault(token),
        );
      }),
    )
    .handleRaw("updateAttachmentTags", () =>
      Effect.gen(function* () {
        const { token, rootFolderId } = yield* vaultAccess;
        return yield* updateAttachmentTags(
          rootFolderId,
          yield* pathId(PREFIX, "/tags"),
          yield* bodyBytes,
        ).pipe(withVault(token));
      }),
    ),
);
