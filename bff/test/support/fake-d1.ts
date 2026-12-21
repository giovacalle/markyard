// An in-memory stand-in for a Cloudflare D1 binding, just enough for `d1-state-store.ts`: it
// recognises the store's statements and applies the same rules as SQLite (monotonic state upsert,
// epoch increment, fixed-window `auth_failure` counters). `host-node/sqlite-d1.test.mjs` runs the
// real SQL.

import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
} from "../../src/infrastructure/d1-state-store.ts";

interface Row {
  state_json: string;
  updated_at: number;
}

export interface AuthFailureRow {
  failures: number;
  window_start: number;
}

export class FakeD1 implements D1DatabaseLike {
  readonly rows = new Map<string, Row>();
  readonly epochs = new Map<string, number>();
  /** `auth_failure` rows by bucket (`ip:<addr>` or `global`). */
  readonly authFailures = new Map<string, AuthFailureRow>();
  readonly queries: Array<string> = [];
  /** When set, every statement rejects with this message. */
  failWith: string | undefined;

  prepare(query: string): D1PreparedStatementLike {
    return this.statement(query, []);
  }

  private statement(query: string, values: ReadonlyArray<unknown>): D1PreparedStatementLike {
    const sql = query.trim().replace(/\s+/g, " ");
    const fail = () =>
      this.failWith === undefined ? undefined : Promise.reject(new Error(this.failWith));
    return {
      bind: (...next) => this.statement(query, next),
      first: <T>() => {
        this.queries.push(sql);
        const failed = fail();
        if (failed !== undefined) return failed as Promise<T | null>;
        if (sql.startsWith("SELECT state_json, updated_at FROM user_state WHERE email = ?1")) {
          const row = this.rows.get(values[0] as string);
          return Promise.resolve((row === undefined ? null : { ...row }) as T | null);
        }
        if (sql.startsWith("SELECT epoch FROM session_epoch WHERE email = ?1")) {
          const epoch = this.epochs.get(values[0] as string);
          return Promise.resolve((epoch === undefined ? null : { epoch }) as T | null);
        }
        if (
          sql.startsWith("INSERT INTO session_epoch") &&
          sql.includes("ON CONFLICT(email) DO UPDATE SET epoch = session_epoch.epoch + 1") &&
          sql.includes("RETURNING epoch")
        ) {
          const email = values[0] as string;
          const next = (this.epochs.get(email) ?? 0) + 1;
          this.epochs.set(email, next);
          return Promise.resolve({ epoch: next } as T);
        }
        if (
          sql.startsWith("INSERT INTO auth_failure") &&
          sql.includes("ON CONFLICT(bucket) DO UPDATE SET") &&
          sql.includes("RETURNING failures, window_start")
        ) {
          const [bucket, now, window] = values as [string, number, number];
          const current = this.authFailures.get(bucket);
          const next =
            current === undefined || now - current.window_start >= window
              ? { failures: 1, window_start: now }
              : { failures: current.failures + 1, window_start: current.window_start };
          this.authFailures.set(bucket, next);
          return Promise.resolve({ ...next } as T);
        }
        return Promise.reject(new Error(`unexpected first(): ${sql}`));
      },
      run: () => {
        this.queries.push(sql);
        const failed = fail();
        if (failed !== undefined) return failed;
        if (sql.startsWith("CREATE TABLE IF NOT EXISTS user_state")) return Promise.resolve({});
        if (sql.startsWith("CREATE TABLE IF NOT EXISTS session_epoch")) return Promise.resolve({});
        if (sql.startsWith("CREATE TABLE IF NOT EXISTS auth_failure")) return Promise.resolve({});
        if (
          sql.startsWith(
            "UPDATE auth_failure SET failures = failures - 1 WHERE bucket = ?1 AND window_start = ?2 AND failures > 0",
          )
        ) {
          const [bucket, windowStart] = values as [string, number];
          const current = this.authFailures.get(bucket);
          if (current !== undefined && current.window_start === windowStart && current.failures > 0)
            current.failures -= 1;
          return Promise.resolve({});
        }
        if (sql.startsWith("DELETE FROM auth_failure WHERE bucket = ?1")) {
          this.authFailures.delete(values[0] as string);
          return Promise.resolve({});
        }
        if (
          sql.startsWith("INSERT INTO user_state") &&
          sql.includes("WHERE excluded.updated_at >= user_state.updated_at")
        ) {
          const [email, stateJson, updatedAt] = values as [string, string, number];
          const current = this.rows.get(email);
          if (current === undefined || updatedAt >= current.updated_at)
            this.rows.set(email, { state_json: stateJson, updated_at: updatedAt });
          return Promise.resolve({});
        }
        return Promise.reject(new Error(`unexpected run(): ${sql}`));
      },
    };
  }
}
