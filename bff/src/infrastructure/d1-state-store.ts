// The `StateStore` port on Cloudflare D1. The binding is duck-typed (no `@cloudflare/workers-types`,
// no `alchemy` import, ADR 0003): only `prepare().bind().first()/run()` is used.

import * as Effect from "effect/Effect";

import type { AuthAttemptCount, StateStoreService } from "../application/ports.ts";
import { asciiLower } from "../domain/drive.ts";
import { stateStoreUnreachable } from "../domain/errors.ts";
import { isU64, parseJson } from "../domain/session.ts";
import { decodeUserState, type StoredUserState, type UserState } from "../domain/state.ts";

export interface D1PreparedStatementLike {
  bind(...values: ReadonlyArray<unknown>): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<unknown>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
}

/**
 * The one schema of the state table, run by every backend before its first query (D1 on
 * Cloudflare, `node:sqlite` on the Node host). `bff/migrations/0001_user_state.sql` must be the
 * same statement; `test/state-schema.test.ts` fails when they drift.
 */
export const CREATE_TABLE =
  "CREATE TABLE IF NOT EXISTS user_state (email TEXT PRIMARY KEY, state_json TEXT NOT NULL, updated_at INTEGER NOT NULL)";
const SELECT_ROW = "SELECT state_json, updated_at FROM user_state WHERE email = ?1";
/** A write wins only when it is not older than the stored one, so devices converge. */
const UPSERT = `INSERT INTO user_state (email, state_json, updated_at)
VALUES (?1, ?2, ?3)
ON CONFLICT(email) DO UPDATE SET
  state_json = excluded.state_json,
  updated_at = excluded.updated_at
WHERE excluded.updated_at >= user_state.updated_at`;

/**
 * The schema of the per-email session epoch table (#114), ensured lazily on first epoch access so
 * Drive-only deployments never issue epoch DDL. `bff/migrations/0002_session_epoch.sql` must stay
 * identical; `test/state-schema.test.ts` fails when they drift.
 */
export const CREATE_EPOCH_TABLE =
  "CREATE TABLE IF NOT EXISTS session_epoch (email TEXT PRIMARY KEY, epoch INTEGER NOT NULL)";
const SELECT_EPOCH = "SELECT epoch FROM session_epoch WHERE email = ?1";
/** Atomic per-email increment returning the new epoch. */
const BUMP_EPOCH = `INSERT INTO session_epoch (email, epoch)
VALUES (?1, 1)
ON CONFLICT(email) DO UPDATE SET epoch = session_epoch.epoch + 1
RETURNING epoch`;

/**
 * The schema of the access-code failure counters (#191), ensured lazily on first use so other
 * modes never issue its DDL. `bff/migrations/0003_auth_failure.sql` must stay identical;
 * `test/state-schema.test.ts` fails when they drift.
 */
export const CREATE_AUTH_FAILURE_TABLE =
  "CREATE TABLE IF NOT EXISTS auth_failure (bucket TEXT PRIMARY KEY, failures INTEGER NOT NULL, window_start INTEGER NOT NULL)";
/** Atomic count in a fixed window from the first attempt: `?2` now, `?3` window seconds. */
const RESERVE_AUTH_ATTEMPT = `INSERT INTO auth_failure (bucket, failures, window_start)
VALUES (?1, 1, ?2)
ON CONFLICT(bucket) DO UPDATE SET
  failures = CASE WHEN ?2 - auth_failure.window_start >= ?3 THEN 1 ELSE auth_failure.failures + 1 END,
  window_start = CASE WHEN ?2 - auth_failure.window_start >= ?3 THEN ?2 ELSE auth_failure.window_start END
RETURNING failures, window_start`;
const RELEASE_AUTH_ATTEMPT =
  "UPDATE auth_failure SET failures = failures - 1 WHERE bucket = ?1 AND window_start = ?2 AND failures > 0";
const CLEAR_AUTH_FAILURES = "DELETE FROM auth_failure WHERE bucket = ?1";

interface Row {
  readonly state_json: unknown;
  readonly updated_at: unknown;
}

interface EpochRow {
  readonly epoch: unknown;
}

interface AuthFailureRow {
  readonly failures: unknown;
  readonly window_start: unknown;
}

/** Access-code mode requires `STATE_DB`; without one its counters fail closed. */
const noAuthFailureStore = () => Effect.fail(stateStoreUnreachable());

export const disabledStateStore: StateStoreService = {
  enabled: false,
  get: () => Effect.succeed(null),
  put: () => Effect.succeed(null),
  getEpoch: () => Effect.succeed(0),
  bumpEpoch: () => Effect.succeed(null),
  reserveAuthAttempt: noAuthFailureStore,
  releaseAuthAttempt: noAuthFailureStore,
  clearAuthFailures: noAuthFailureStore,
};

const isD1 = (u: unknown): u is D1DatabaseLike =>
  typeof u === "object" && u !== null && typeof (u as D1DatabaseLike).prepare === "function";

/** The D1 store when `env.STATE_DB` is a D1 binding (or the Node host's SQLite adapter), else the disabled one. */
export const stateStoreFromEnv = (env: Readonly<Record<string, unknown>>): StateStoreService => {
  const binding = env["STATE_DB"];
  return isD1(binding) ? makeD1StateStore(binding) : disabledStateStore;
};

/** One table check per database per isolate; a failed one is retried by the next request. */
const ensured = new WeakMap<D1DatabaseLike, Promise<void>>();
const ensuredEpoch = new WeakMap<D1DatabaseLike, Promise<void>>();
const ensuredAuthFailure = new WeakMap<D1DatabaseLike, Promise<void>>();

const ensureOnce = (
  cache: WeakMap<D1DatabaseLike, Promise<void>>,
  db: D1DatabaseLike,
  ddl: string,
): Promise<void> => {
  const cached = cache.get(db);
  if (cached !== undefined) return cached;
  const pending = db
    .prepare(ddl)
    .run()
    .then(
      () => undefined,
      (error: unknown) => {
        cache.delete(db);
        throw error;
      },
    );
  cache.set(db, pending);
  return pending;
};

const ensureTable = (db: D1DatabaseLike): Promise<void> => ensureOnce(ensured, db, CREATE_TABLE);
const ensureEpochTable = (db: D1DatabaseLike): Promise<void> =>
  ensureOnce(ensuredEpoch, db, CREATE_EPOCH_TABLE);

const ensureAuthFailureTable = (db: D1DatabaseLike): Promise<void> =>
  ensureOnce(ensuredAuthFailure, db, CREATE_AUTH_FAILURE_TABLE);

const decodeAuthAttempt = (row: AuthFailureRow | null): AuthAttemptCount => {
  if (row === null || !isU64(row.failures) || !isU64(row.window_start)) {
    throw new Error("invalid auth_failure row");
  }
  return { failures: row.failures, windowStart: row.window_start };
};

/** A stored row as state; a corrupt one reads as no state. */
const decodeRow = (row: Row | null): StoredUserState | null => {
  if (row === null || typeof row.state_json !== "string") return null;
  const updatedAt = row.updated_at;
  if (typeof updatedAt !== "number" || !Number.isSafeInteger(updatedAt) || updatedAt < 0)
    return null;
  const state = decodeUserState(parseJson(row.state_json));
  return state === undefined ? null : { state, updatedAt };
};

const decodeEpoch = (row: EpochRow | null): number => {
  if (row === null) return 0;
  if (!isU64(row.epoch)) throw new Error("invalid session_epoch row");
  return row.epoch;
};

export const makeD1StateStore = (db: D1DatabaseLike): StateStoreService => {
  const query = <A>(run: () => Promise<A>) =>
    Effect.tryPromise({
      try: () => ensureTable(db).then(run),
      catch: stateStoreUnreachable,
    });
  const queryEpoch = <A>(run: () => Promise<A>) =>
    Effect.tryPromise({
      try: () => ensureEpochTable(db).then(run),
      catch: stateStoreUnreachable,
    });
  const queryAuthFailure = <A>(run: () => Promise<A>) =>
    Effect.tryPromise({
      try: () => ensureAuthFailureTable(db).then(run),
      catch: stateStoreUnreachable,
    });
  const read = (key: string) => db.prepare(SELECT_ROW).bind(key).first<Row>().then(decodeRow);

  return {
    enabled: true,
    get: (email) => query(() => read(asciiLower(email))),
    put: (email: string, state: UserState, updatedAt: number) => {
      const key = asciiLower(email);
      return query(async () => {
        await db.prepare(UPSERT).bind(key, JSON.stringify(state), updatedAt).run();
        return read(key);
      });
    },
    getEpoch: (email) => {
      const key = asciiLower(email);
      return queryEpoch(() =>
        db.prepare(SELECT_EPOCH).bind(key).first<EpochRow>().then(decodeEpoch),
      );
    },
    bumpEpoch: (email) => {
      const key = asciiLower(email);
      return queryEpoch(async () => {
        const row = await db.prepare(BUMP_EPOCH).bind(key).first<EpochRow>();
        if (row === null || !isU64(row.epoch)) throw new Error("invalid bumped session_epoch");
        return row.epoch;
      });
    },
    reserveAuthAttempt: (bucket, now, windowSeconds) =>
      queryAuthFailure(() =>
        db
          .prepare(RESERVE_AUTH_ATTEMPT)
          .bind(bucket, now, windowSeconds)
          .first<AuthFailureRow>()
          .then(decodeAuthAttempt),
      ),
    releaseAuthAttempt: (bucket, windowStart) =>
      queryAuthFailure(async () => {
        await db.prepare(RELEASE_AUTH_ATTEMPT).bind(bucket, windowStart).run();
      }),
    clearAuthFailures: (bucket) =>
      queryAuthFailure(async () => {
        await db.prepare(CLEAR_AUTH_FAILURES).bind(bucket).run();
      }),
  };
};
