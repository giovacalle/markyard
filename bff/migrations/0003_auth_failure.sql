-- Access-code sign-in failure counters (#191): one row per bucket (`ip:<addr>` or `global`), a fixed
-- window from the first failure. Keep identical to `CREATE_AUTH_FAILURE_TABLE` in
-- `src/infrastructure/d1-state-store.ts` (`test/state-schema.test.ts`).
CREATE TABLE IF NOT EXISTS auth_failure (bucket TEXT PRIMARY KEY, failures INTEGER NOT NULL, window_start INTEGER NOT NULL);
