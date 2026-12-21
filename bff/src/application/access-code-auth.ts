// Single-owner access-code sign-in for `AUTH_MODE=code` (#191):
// - `POST /api/auth/code` counts the attempt in D1 per client IP and globally *before* any hash
//   work (5 per IP and 50 overall per 15-minute window, else 429 with `Retry-After`), verifies the
//   code, and seals an OIDC-shaped session for `OWNER_EMAIL` with `rm` ("remember me");
// - a success clears that IP's counter and gives back its global reservation;
// - code sessions live 30 days sliding with `rm: true`, or 24 hours fixed in a browser-session
//   cookie with `rm: false`, and are revocable through the per-email epoch.

import * as Effect from "effect/Effect";

import { verifyAccessCode } from "../domain/access-code.ts";
import { asciiLower } from "../domain/drive.ts";
import {
  invalidRequest,
  notFound,
  notSignedIn,
  wrongCode,
  type InvalidRequest,
  type NotFound,
  type RateLimited,
  type Unauthenticated,
  type UpstreamError,
} from "../domain/errors.ts";
import {
  cookieValue,
  decodeOidcSession,
  encodeOidcSession,
  parseJson,
  SESSION_COOKIE,
  type OidcSession,
} from "../domain/session.ts";
import { attemptsLimited, SESSION_MAX_AGE, sessionCookieHeader, sessionEnded } from "./failures.ts";
import { epochIsCurrent, FUTURE_IAT_SKEW_SECONDS, SESSION_RENEW_AFTER } from "./oidc.ts";
import {
  AppConfig,
  ClientAddress,
  CookieSealer,
  Entropy,
  OidcCache,
  ResponseSink,
  StateStore,
  type AuthAttemptCount,
} from "./ports.ts";

/** Failed attempts are counted in fixed 15-minute windows from the first one. */
export const AUTH_FAILURE_WINDOW_SECONDS = 900;
export const MAX_FAILURES_PER_IP = 5;
export const MAX_FAILURES_GLOBAL = 50;
/** Server-side cap of a session signed in without "remember me". */
export const CODE_SESSION_MAX_AGE = 86_400;
const MAX_CODE_LENGTH = 1024;
const GLOBAL_BUCKET = "global";

const BAD_BODY = `The request body must be JSON {"code", "remember"} with a code of 1 to ${MAX_CODE_LENGTH} characters.`;

const nonceOf = (random: Uint8Array): Uint8Array => random.slice(48, 60);

interface CodeSignInBody {
  readonly code: string;
  readonly remember: boolean;
}

const decodeBody = (bytes: Uint8Array): CodeSignInBody | undefined => {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  const json = parseJson(text);
  if (typeof json !== "object" || json === null || Array.isArray(json)) return undefined;
  const { code, remember } = json as Record<string, unknown>;
  if (typeof code !== "string" || code.length === 0 || code.length > MAX_CODE_LENGTH) {
    return undefined;
  }
  return typeof remember === "boolean" ? { code, remember } : undefined;
};

/** Seconds until the later of the over-limit windows ends, at least 1. */
const retryAfter = (over: ReadonlyArray<AuthAttemptCount>, now: number): number =>
  Math.max(1, ...over.map((b) => b.windowStart + AUTH_FAILURE_WINDOW_SECONDS - now));

/**
 * `POST /api/auth/code`: 404 outside code mode, 400 for a bad body (not counted), 429 over the
 * limit, 401 for a wrong code, 502 when D1 fails, else the session cookie (204).
 */
export const codeSignIn = (
  body: Uint8Array,
): Effect.Effect<
  void,
  NotFound | InvalidRequest | RateLimited | Unauthenticated | UpstreamError,
  AppConfig | ClientAddress | Entropy | CookieSealer | ResponseSink | StateStore | OidcCache
> =>
  Effect.gen(function* () {
    const config = yield* AppConfig;
    const accessCode = config.accessCode;
    if (config.identity !== "code" || accessCode === undefined) {
      return yield* Effect.fail(notFound());
    }
    const input = decodeBody(body);
    if (input === undefined) return yield* Effect.fail(invalidRequest(BAD_BODY));

    const store = yield* StateStore;
    const entropy = yield* Entropy;
    const now = yield* entropy.nowSeconds;
    const ipBucket = `ip:${(yield* ClientAddress).ip ?? "unknown"}`;
    // Count the attempt first, atomically, so concurrent requests cannot all pass the check.
    const perIp = yield* store.reserveAuthAttempt(ipBucket, now, AUTH_FAILURE_WINDOW_SECONDS);
    const global = yield* store.reserveAuthAttempt(GLOBAL_BUCKET, now, AUTH_FAILURE_WINDOW_SECONDS);
    const over = [
      ...(perIp.failures > MAX_FAILURES_PER_IP ? [perIp] : []),
      ...(global.failures > MAX_FAILURES_GLOBAL ? [global] : []),
    ];
    if (over.length > 0) {
      // A refused attempt never reached the hash: it is not a failure.
      yield* store.releaseAuthAttempt(ipBucket, perIp.windowStart);
      yield* store.releaseAuthAttempt(GLOBAL_BUCKET, global.windowStart);
      return yield* attemptsLimited(retryAfter(over, now));
    }

    const matches = yield* Effect.promise(() => verifyAccessCode(accessCode.hash, input.code));
    if (!matches) return yield* Effect.fail(wrongCode());

    yield* store.clearAuthFailures(ipBucket);
    yield* store.releaseAuthAttempt(GLOBAL_BUCKET, global.windowStart);
    // Uncached, so a sign-in right after a cross-isolate bump seals the live epoch.
    const ep = yield* store.getEpoch(accessCode.ownerKey);
    (yield* OidcCache).setEpoch(accessCode.ownerKey, ep, now);

    const random = yield* entropy.random64;
    const sealed = yield* (yield* CookieSealer).seal(
      encodeOidcSession({ email: accessCode.ownerEmail, iat: now, ep, rm: input.remember }),
      nonceOf(random),
    );
    (yield* ResponseSink).setCookie(sessionCookieHeader(sealed, input.remember));
  });

/**
 * Resolves an access-code session cookie: it must carry `rm` (so a Google-mode cookie is refused)
 * and the owner's email, be within its lifetime (30 days sliding with `rm`, else 24 hours), and
 * have a current epoch. A remembered session is renewed once it is a day old.
 */
export const codeAuthorized = (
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
    const accessCode = config.accessCode;
    if (session === undefined || session.rm === undefined || accessCode === undefined) {
      return yield* sessionEnded;
    }
    const key = asciiLower(session.email.trim());
    if (key !== accessCode.ownerKey) return yield* sessionEnded;

    const entropy = yield* Entropy;
    const now = yield* entropy.nowSeconds;
    const maxAge = session.rm ? SESSION_MAX_AGE : CODE_SESSION_MAX_AGE;
    if (session.iat > now + FUTURE_IAT_SKEW_SECONDS || now - session.iat >= maxAge) {
      return yield* sessionEnded;
    }
    if (!(yield* epochIsCurrent(key, session.ep, now))) return yield* sessionEnded;

    if (session.rm && now - session.iat >= SESSION_RENEW_AFTER) {
      const renewed: OidcSession = { ...session, iat: now };
      const random = yield* entropy.random64;
      const sealed = yield* sealer.seal(encodeOidcSession(renewed), nonceOf(random));
      (yield* ResponseSink).refreshSession(sessionCookieHeader(sealed));
      return renewed;
    }
    return session;
  });
