// Google OpenID Connect identity flow for non-Drive vault backends (#114):
// - login with `openid email profile`, PKCE S256, and `nonce = state` (no Drive scope);
// - callback verifies the ID token against Google's JWKS, checks `ALLOWED_EMAILS`, and reads the
//   per-email session epoch uncached;
// - session authorization enforces a sliding 30-day lifetime and per-email epoch invalidation;
// - `POST /api/auth/logout-everywhere` bumps the epoch and clears this device's cookie.

import * as Effect from "effect/Effect";

import { asciiLower } from "../domain/drive.ts";
import { base64UrlNoPad, hex, utf8 } from "../domain/encoding.ts";
import {
  notImplemented,
  notSignedIn,
  type NotImplemented,
  type Unauthenticated,
  type UpstreamError,
} from "../domain/errors.ts";
import {
  cookieValue,
  decodeOidcSession,
  decodeSignInState,
  encodeOidcSession,
  encodeSignInState,
  parseJson,
  SESSION_COOKIE,
  STATE_COOKIE,
  type OidcSession,
} from "../domain/session.ts";
import {
  CLEAR_SESSION_COOKIE,
  SESSION_MAX_AGE,
  sessionCookieHeader,
  sessionEnded,
} from "./failures.ts";
import { verifyIdToken } from "./idToken.ts";
import {
  AppConfig,
  CookieSealer,
  Entropy,
  OidcCache,
  ResponseSink,
  StateStore,
  type CachedEpoch,
  type CachedJwks,
  type OidcCacheService,
  type Upstream,
} from "./ports.ts";
import { formPost, sendBuffered } from "./upstream.ts";

const OIDC_SCOPE = "openid email profile";
/** Renew a sliding OIDC session once it is at least one day old. */
export const SESSION_RENEW_AFTER = 86_400;
/** Cache per-email epoch reads per isolate for five minutes. */
export const EPOCH_CACHE_SECONDS = 300;
/** Tolerate up to one minute of clock skew before rejecting a future `iat`. */
export const FUTURE_IAT_SKEW_SECONDS = 60;

const nonceOf = (random: Uint8Array): Uint8Array => random.slice(48, 60);

const sha256 = (text: string): Effect.Effect<Uint8Array> =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", utf8(text) as BufferSource)).pipe(
    Effect.map((digest) => new Uint8Array(digest)),
  );

/** Creates an isolated per-`makeFetch` cache for JWKS keys and per-email session epochs. */
export const makeOidcCache = (): OidcCacheService => {
  let jwks: CachedJwks | undefined;
  const epochs = new Map<string, CachedEpoch>();
  return {
    getJwks: () => jwks,
    setJwks: (entry) => {
      jwks = entry;
    },
    getEpoch: (email) => epochs.get(email),
    setEpoch: (email, epoch, fetchedAt) => {
      epochs.set(email, { epoch, fetchedAt });
    },
  };
};

export interface OidcLoginRedirect {
  readonly location: string;
  readonly stateCookie: string;
}

export type OidcCallbackOutcome =
  | { readonly _tag: "SignedIn"; readonly sessionCookie: string }
  | { readonly _tag: "Failed"; readonly status: 400 | 502; readonly message: string }
  | { readonly _tag: "NotAllowed" };

const INVALID_REQUEST = {
  _tag: "Failed",
  status: 400,
  message: "The sign-in request was not valid. Try again.",
} as const;

const GOOGLE_FAILED = {
  _tag: "Failed",
  status: 502,
  message: "Google did not complete the sign-in. Try again.",
} as const;

const decodeIdTokenField = (json: unknown): string | undefined => {
  if (typeof json !== "object" || json === null || Array.isArray(json)) return undefined;
  const idToken = (json as Record<string, unknown>)["id_token"];
  return typeof idToken === "string" && idToken !== "" ? idToken : undefined;
};

/** `GET /api/auth/login` in OIDC mode: `openid email profile`, PKCE S256, and `nonce = state`. */
export const oidcLogin: Effect.Effect<
  OidcLoginRedirect,
  never,
  AppConfig | Entropy | CookieSealer
> = Effect.gen(function* () {
  const config = yield* AppConfig;
  const random = yield* (yield* Entropy).random64;
  const state = hex(random.slice(0, 16));
  const verifier = base64UrlNoPad(random.slice(16, 48));
  const challenge = base64UrlNoPad(yield* sha256(verifier));
  const query = new URLSearchParams([
    ["response_type", "code"],
    ["client_id", config.clientId],
    ["redirect_uri", `${config.publicOrigin}/api/auth/callback`],
    ["scope", OIDC_SCOPE],
    ["state", state],
    ["nonce", state],
    ["code_challenge", challenge],
    ["code_challenge_method", "S256"],
  ]).toString();
  const sealer = yield* CookieSealer;
  const sealed = yield* sealer.seal(encodeSignInState({ state, verifier }), nonceOf(random));
  return {
    location: `${config.google.auth}?${query}`,
    stateCookie: `${STATE_COOKIE}=${sealed}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
  };
});

/** `GET /api/auth/callback` in OIDC mode: exchange code, verify ID token, seal epoch-bound cookie. */
export const oidcCallback = (
  url: URL,
  cookieHeader: string | null,
): Effect.Effect<
  OidcCallbackOutcome,
  never,
  AppConfig | Entropy | CookieSealer | Upstream | StateStore | OidcCache
> =>
  Effect.gen(function* () {
    const config = yield* AppConfig;
    const sealer = yield* CookieSealer;
    const params = new URLSearchParams(url.search);
    const rawState = cookieValue(cookieHeader, STATE_COOKIE);
    const plaintext = rawState === undefined ? undefined : yield* sealer.unseal(rawState);
    const stored = plaintext === undefined ? undefined : decodeSignInState(parseJson(plaintext));
    const state = params.get("state");
    const code = params.get("code");
    if (stored === undefined || state === null || code === null || params.has("error"))
      return INVALID_REQUEST;
    if (stored.state !== state) return INVALID_REQUEST;

    const tokenAnswer = yield* Effect.option(
      sendBuffered(
        formPost(config.google.token, [
          ["grant_type", "authorization_code"],
          ["code", code],
          ["code_verifier", stored.verifier],
          ["client_id", config.clientId],
          ["client_secret", config.clientSecret],
          ["redirect_uri", `${config.publicOrigin}/api/auth/callback`],
        ]),
      ),
    );
    const idToken =
      tokenAnswer._tag === "Some" && tokenAnswer.value.ok
        ? decodeIdTokenField(tokenAnswer.value.json)
        : undefined;
    if (idToken === undefined) return GOOGLE_FAILED;

    const verified = yield* verifyIdToken(idToken, stored.state);
    if (verified._tag === "Invalid") return GOOGLE_FAILED;
    if (verified._tag === "Unverified") return { _tag: "NotAllowed" } as const;

    const key = asciiLower(verified.email);
    if (!config.allowAllEmails && !config.allowedEmails.includes(key)) {
      return { _tag: "NotAllowed" } as const;
    }

    const entropy = yield* Entropy;
    const now = yield* entropy.nowSeconds;
    const store = yield* StateStore;
    let ep = 0;
    if (store.enabled) {
      // Bypass the isolate cache so a sign-in right after a cross-isolate bump seals the live epoch.
      const epochResult = yield* Effect.option(store.getEpoch(key));
      if (epochResult._tag === "None") return GOOGLE_FAILED;
      ep = epochResult.value;
      (yield* OidcCache).setEpoch(key, ep, now);
    }

    const random = yield* entropy.random64;
    const sealed = yield* sealer.seal(
      encodeOidcSession({ email: verified.email, name: verified.name, iat: now, ep }),
      nonceOf(random),
    );
    return { _tag: "SignedIn", sessionCookie: sessionCookieHeader(sealed) } as const;
  });

/**
 * Whether a session sealed at epoch `ep` is still current for `key`: the per-email epoch is read
 * through the isolate cache (five minutes). Always current without a bound state database.
 */
export const epochIsCurrent = (
  key: string,
  ep: number,
  now: number,
): Effect.Effect<boolean, UpstreamError, StateStore | OidcCache> =>
  Effect.gen(function* () {
    const store = yield* StateStore;
    if (!store.enabled) return true;
    const cache = yield* OidcCache;
    const cached = cache.getEpoch(key);
    const cacheHit =
      cached !== undefined &&
      now >= cached.fetchedAt &&
      now - cached.fetchedAt < EPOCH_CACHE_SECONDS;
    let currentEpoch: number;
    if (cacheHit) {
      currentEpoch = cached.epoch;
    } else {
      currentEpoch = yield* store.getEpoch(key);
      cache.setEpoch(key, currentEpoch, now);
    }
    return ep >= currentEpoch;
  });

/** Resolves an OIDC session cookie, enforcing `ALLOWED_EMAILS`, sliding 30-day lifetime, and epoch. */
export const oidcAuthorized = (
  cookieHeader: string | null,
): Effect.Effect<
  OidcSession,
  Unauthenticated | UpstreamError,
  AppConfig | Entropy | CookieSealer | ResponseSink | StateStore | OidcCache
> =>
  Effect.gen(function* () {
    const config = yield* AppConfig;
    const raw = cookieValue(cookieHeader, SESSION_COOKIE);
    if (raw === undefined) return yield* Effect.fail(notSignedIn());
    const sealer = yield* CookieSealer;
    const plaintext = yield* sealer.unseal(raw);
    const session = plaintext === undefined ? undefined : decodeOidcSession(parseJson(plaintext));
    if (session === undefined) return yield* sessionEnded;

    const key = asciiLower(session.email.trim());
    if (!config.allowAllEmails && !config.allowedEmails.includes(key)) {
      return yield* sessionEnded;
    }

    const entropy = yield* Entropy;
    const now = yield* entropy.nowSeconds;
    if (session.iat > now + FUTURE_IAT_SKEW_SECONDS || now - session.iat >= SESSION_MAX_AGE) {
      return yield* sessionEnded;
    }

    if (!(yield* epochIsCurrent(key, session.ep, now))) return yield* sessionEnded;

    if (now - session.iat >= SESSION_RENEW_AFTER) {
      const renewed: OidcSession = { ...session, iat: now };
      const random = yield* entropy.random64;
      const sealed = yield* sealer.seal(encodeOidcSession(renewed), nonceOf(random));
      (yield* ResponseSink).refreshSession(sessionCookieHeader(sealed));
      return renewed;
    }

    return session;
  });

/**
 * Bumps the signed-in account's session epoch and clears this device's cookie (`POST /api/auth/logout-everywhere`).
 * Only available in OIDC or access-code mode with a bound state database; answers 501
 * `not_implemented` otherwise.
 */
export const bumpAndClearEverywhere = (
  email: string,
): Effect.Effect<
  void,
  NotImplemented | UpstreamError,
  AppConfig | Entropy | ResponseSink | StateStore | OidcCache
> =>
  Effect.gen(function* () {
    const config = yield* AppConfig;
    const store = yield* StateStore;
    if ((config.identity !== "oidc" && config.identity !== "code") || !store.enabled) {
      return yield* Effect.fail(notImplemented());
    }
    const key = asciiLower(email.trim());
    const bumped = yield* store.bumpEpoch(key);
    if (bumped === null) return yield* Effect.fail(notImplemented());
    const now = yield* (yield* Entropy).nowSeconds;
    (yield* OidcCache).setEpoch(key, bumped, now);
    const sink = yield* ResponseSink;
    sink.setCookie(CLEAR_SESSION_COOKIE);
    sink.setHeader("clear-site-data", '"cache"');
  });
