import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Schema from "effect/Schema";

import { VAULT_BACKENDS } from "../../application/config.ts";
import {
  InvalidRequest400,
  NotFound404,
  NotImplemented501,
  RateLimited429,
  Unauthenticated401,
  UpstreamError502,
} from "../errors.ts";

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
 * `needsVaultSetup` (`true`) only when the account has no vault root yet;
 * `signOutEverywhere` (`true`) only in OIDC or access-code mode with a bound state database;
 * `authMode` (`code`) only in access-code mode (`AUTH_MODE=code`); absent means Google sign-in.
 */
export const SessionStatus = Schema.Struct({
  email: Schema.String,
  name: Schema.optionalKey(Schema.String),
  cloudSync: Schema.optionalKey(Schema.Boolean),
  needsVaultSetup: Schema.optionalKey(Schema.Boolean),
  signOutEverywhere: Schema.optionalKey(Schema.Boolean),
  authMode: Schema.optionalKey(Schema.Literal("code")),
  backend: Schema.Literals(VAULT_BACKENDS),
  capabilities: VaultCapabilitiesSchema,
});

/**
 * `GET /api/session`, `POST /api/auth/code` (access-code sign-in, #191), `POST /api/auth/logout`,
 * and `POST /api/auth/logout-everywhere`. Login and callback are HTML: see `routes/auth-pages.ts`.
 */
export class SessionGroup extends HttpApiGroup.make("session")
  .add(
    HttpApiEndpoint.get("status", "/api/session", {
      success: SessionStatus,
      error: [Unauthenticated401, UpstreamError502],
    }),
  )
  .add(
    HttpApiEndpoint.post("code", "/api/auth/code", {
      error: [InvalidRequest400, Unauthenticated401, NotFound404, RateLimited429, UpstreamError502],
    }),
  )
  .add(HttpApiEndpoint.post("logout", "/api/auth/logout"))
  .add(
    HttpApiEndpoint.post("logoutEverywhere", "/api/auth/logout-everywhere", {
      error: [Unauthenticated401, NotImplemented501, UpstreamError502],
    }),
  ) {}
