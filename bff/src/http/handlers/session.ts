import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { codeSignIn } from "../../application/access-code-auth.ts";
import { authorized } from "../../application/auth.ts";
import { CLEAR_SESSION_COOKIE } from "../../application/failures.ts";
import { bumpAndClearEverywhere } from "../../application/oidc.ts";
import { adoptStoredRoot, effectiveRootFolderId } from "../../application/vaultRoot.ts";
import { AppConfig, ResponseSink, StateStore } from "../../application/ports.ts";
import { Unauthenticated } from "../../domain/errors.ts";
import { Api } from "../api.ts";
import { bodyBytes, cookieHeader, vaultBackendInfo } from "../request.ts";

export const SessionLive = HttpApiBuilder.group(Api, "session", (handlers) =>
  handlers
    // `GET /api/session`: the signed-in account, or why there is none. No Drive call when the
    // cookie is fresh: the display name comes from the cookie. A vault root synced from another
    // device is adopted into this device's cookie here.
    .handle("status", () =>
      Effect.gen(function* () {
        const config = yield* AppConfig;
        const session = yield* adoptStoredRoot(
          yield* Effect.flatMap(cookieHeader, authorized).pipe(
            Effect.mapError((error) =>
              // Code mode tells the signed-out web to show the access-code form.
              error instanceof Unauthenticated && config.identity === "code"
                ? new Unauthenticated({
                    code: error.code,
                    message: error.message,
                    ...(error.reason === undefined ? {} : { reason: error.reason }),
                    authMode: "code",
                  })
                : error,
            ),
          ),
        );
        const store = yield* StateStore;
        const root = effectiveRootFolderId(session);
        const backendInfo = yield* vaultBackendInfo;
        return {
          email: session.email,
          ...(session.name !== undefined ? { name: session.name } : {}),
          ...(store.enabled ? { cloudSync: true } : {}),
          ...(root === undefined ? { needsVaultSetup: true } : {}),
          ...(config.identity !== "drive" && store.enabled ? { signOutEverywhere: true } : {}),
          ...(config.identity === "code" ? { authMode: "code" as const } : {}),
          ...backendInfo,
        };
      }),
    )
    // `POST /api/auth/code`: access-code sign-in (404 outside code mode).
    .handleRaw("code", () => Effect.flatMap(bodyBytes, codeSignIn))
    // `POST /api/auth/logout`: clear the cookie and browser HTTP cache on this device. The Google grant is left alone.
    .handle("logout", () =>
      Effect.gen(function* () {
        const sink = yield* ResponseSink;
        sink.setCookie(CLEAR_SESSION_COOKIE);
        sink.setHeader("clear-site-data", '"cache"');
      }),
    )
    // `POST /api/auth/logout-everywhere`: bump the per-email session epoch in OIDC or code mode with a
    // bound state store, then clear this device's cookie and browser cache.
    .handle("logoutEverywhere", () =>
      Effect.gen(function* () {
        const session = yield* Effect.flatMap(cookieHeader, authorized);
        yield* bumpAndClearEverywhere(session.email);
      }),
    ),
);
