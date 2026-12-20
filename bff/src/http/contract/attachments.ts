// `GET /api/attachments?folder=&uploadedFrom=&uploadedBefore=`, `GET /api/attachments/{id}`,
// `PATCH /api/attachments/{id}` (rename with sibling disambiguation), and
// `PATCH /api/attachments/{id}/tags`: the images stored in the attachments folder (`_attachments`
// unless `folder` names another vault-relative folder path such as `Assets/Images`, resolved
// segment by segment under the vault root case-insensitively with exact case preferred), newest
// first, optionally only those uploaded in `[uploadedFrom, uploadedBefore)` (UTC RFC 3339
// instants). A missing folder path returns `{ folderId: null, attachments: [] }`; an invalid path
// returns 400 `invalid_request`. Uploading (which accepts the same path form in
// `X-Attachments-Folder` or `?folder=` and creates missing segments) and serving the bytes stay
// plain-router routes (`routes/attachments.ts`).

import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Schema from "effect/Schema";

import { Conflict412, Forbidden403, NameExists409, VaultErrors } from "../errors.ts";
import { IdParams } from "./node.ts";

/** `domain/attachments.ts` `AttachmentItem`, in wire key order; `size`, `createdTime`, `tags` may be absent. */
export const AttachmentItemSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  size: Schema.optionalKey(Schema.Number),
  modifiedTime: Schema.String,
  createdTime: Schema.optionalKey(Schema.String),
  url: Schema.String,
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
});

export class AttachmentsGroup extends HttpApiGroup.make("attachments")
  .add(
    HttpApiEndpoint.get("listAttachments", "/api/attachments", {
      success: Schema.Struct({
        folderId: Schema.NullOr(Schema.String),
        attachments: Schema.Array(AttachmentItemSchema),
      }),
      error: VaultErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("getAttachment", "/api/attachments/:id", {
      params: IdParams,
      success: AttachmentItemSchema,
      error: VaultErrors,
    }),
  )
  .add(
    HttpApiEndpoint.patch("renameAttachment", "/api/attachments/:id", {
      params: IdParams,
      success: AttachmentItemSchema,
      error: VaultErrors,
    }),
  )
  .add(
    HttpApiEndpoint.patch("updateAttachmentTags", "/api/attachments/:id/tags", {
      params: IdParams,
      success: AttachmentItemSchema,
      error: [...VaultErrors, Forbidden403],
    }),
  )
  .add(
    HttpApiEndpoint.post("exportAttachmentTags", "/api/attachments/export-tags", {
      success: Schema.Struct({
        folderId: Schema.NullOr(Schema.String),
        exported: Schema.Number,
        changed: Schema.Boolean,
      }),
      error: [...VaultErrors, Conflict412, NameExists409],
    }),
  ) {}
