import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import pkg from "../../../../package.json" with { type: "json" };

import { Api } from "../api.ts";

/** Mirrors root `package.json` `version`. */
export const VERSION: string = pkg.version;

export const SystemLive = HttpApiBuilder.group(Api, "system", (handlers) =>
  handlers.handle("health", () => Effect.succeed({ status: "ok", version: VERSION })),
);
