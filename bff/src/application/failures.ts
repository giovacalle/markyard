// Failures that also need a response header. They record the header in the request's
// `ResponseSink` and fail with the body, so whoever answers the request sends both.

import * as Effect from "effect/Effect";

import {
  rateLimitedError,
  sessionEndedError,
  tooManyAttempts,
  type RateLimited,
  type Unauthenticated,
} from "../domain/errors.ts";
import { SESSION_COOKIE } from "../domain/session.ts";
import { ResponseSink } from "./ports.ts";

export const SESSION_MAX_AGE = 2_592_000;
export const CLEAR_SESSION_COOKIE = `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

/** The session cookie: 30-day `Max-Age`, or a browser-session cookie when not `persistent`. */
export const sessionCookieHeader = (sealed: string, persistent = true): string =>
  `${SESSION_COOKIE}=${sealed}; Path=/; HttpOnly; Secure; SameSite=Strict${persistent ? `; Max-Age=${SESSION_MAX_AGE}` : ""}`;

/** A session that came in but cannot be used: 401 `session_ended`, with the cookie cleared. */
export const sessionEnded: Effect.Effect<never, Unauthenticated, ResponseSink> = Effect.gen(
  function* () {
    const sink = yield* ResponseSink;
    sink.setCookie(CLEAR_SESSION_COOKIE);
    return yield* Effect.fail(sessionEndedError());
  },
);

/** The store rate-limited the request: 429 `rate_limited` with `Retry-After: <seconds>`. */
export const rateLimited = (
  retryAfterSeconds: number,
  drive = true,
): Effect.Effect<never, RateLimited, ResponseSink> =>
  Effect.gen(function* () {
    const sink = yield* ResponseSink;
    sink.setHeader("retry-after", String(retryAfterSeconds));
    return yield* Effect.fail(rateLimitedError(drive));
  });

/** Too many failed access-code attempts: 429 `rate_limited` with `Retry-After: <seconds>`. */
export const attemptsLimited = (
  retryAfterSeconds: number,
): Effect.Effect<never, RateLimited, ResponseSink> =>
  Effect.gen(function* () {
    const sink = yield* ResponseSink;
    sink.setHeader("retry-after", String(retryAfterSeconds));
    return yield* Effect.fail(tooManyAttempts());
  });
