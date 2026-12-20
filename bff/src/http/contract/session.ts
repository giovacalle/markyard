import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Schema from "effect/Schema";

import { VAULT_BACKENDS } from "../../application/config.ts";
import { Unauthenticated401, UpstreamError502 } from "../errors.ts";

export const VaultCapabilitiesSchema = Schema.Struct({
  revisions: Schema.Boolean,
  thumbnails: Schema.Boolean,
  fullTextSearch: Schema.Boolean,
  tags: Schema.Boolean,
  trash: Schema.Boolean,
  changes: Schema.Literals(["delta", "snapshot"]),
});

/**
 * `cloudSync` is present (and `true`) only when the Worker has a state database bound;
 * `needsVaultSetup` (`true`) only when the account has no vault root yet.
 */
export const SessionStatus = Schema.Struct({
  email: Schema.String,
  name: Schema.optionalKey(Schema.String),
  cloudSync: Schema.optionalKey(Schema.Boolean),
  needsVaultSetup: Schema.optionalKey(Schema.Boolean),
  backend: Schema.Literals(VAULT_BACKENDS),
  capabilities: VaultCapabilitiesSchema,
});

/** `GET /api/session` and `POST /api/auth/logout`. Login and callback are HTML: see `routes/auth-pages.ts`. */
export class SessionGroup extends HttpApiGroup.make("session")
  .add(
    HttpApiEndpoint.get("status", "/api/session", {
      success: SessionStatus,
      error: [Unauthenticated401, UpstreamError502],
    }),
  )
  .add(HttpApiEndpoint.post("logout", "/api/auth/logout")) {}
