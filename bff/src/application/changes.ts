// The delta change feed behind `GET /api/changes/start-token` and `GET /api/changes`: the web app
// keeps a page token and asks what changed since, so it invalidates only what the backend reports.

import * as Effect from "effect/Effect";

import { isPageToken, type Change } from "../domain/drive.ts";
import {
  invalidRequest,
  notImplemented,
  type InvalidRequest,
  type NotImplemented,
  type TokenExpired,
} from "../domain/errors.ts";
import { VaultStore, type StoreFailure } from "./ports.ts";

/** Change-feed pages (of up to 1,000 changes) one request follows before answering `hasMore: true`. */
export const MAX_CHANGE_PAGES = 5;

export interface ChangesResponse {
  /** Where the next call starts: more pages when `hasMore`, else the new start of the change log. */
  readonly nextPageToken: string;
  readonly hasMore: boolean;
  readonly changes: ReadonlyArray<Change>;
}

export const startToken: Effect.Effect<
  { startPageToken: string },
  StoreFailure | NotImplemented,
  VaultStore
> = Effect.gen(function* () {
  const { changeFeed } = yield* VaultStore;
  if (changeFeed === undefined) return yield* Effect.fail(notImplemented());
  return { startPageToken: yield* changeFeed.startToken };
});

/** The changes since `rawPageToken`, following at most `MAX_CHANGE_PAGES` pages. */
export const changesSince = (
  rawPageToken: string | null,
): Effect.Effect<
  ChangesResponse,
  StoreFailure | InvalidRequest | TokenExpired | NotImplemented,
  VaultStore
> =>
  Effect.gen(function* () {
    if (rawPageToken === null || !isPageToken(rawPageToken)) {
      return yield* Effect.fail(invalidRequest("A valid pageToken is required."));
    }
    const { changeFeed } = yield* VaultStore;
    if (changeFeed === undefined) return yield* Effect.fail(notImplemented());
    const changes: Array<Change> = [];
    let pageToken = rawPageToken;
    for (let page = 0; page < MAX_CHANGE_PAGES; page++) {
      const { changes: batch, next } = yield* changeFeed.page(pageToken);
      changes.push(...batch);
      if (!next.more) return { nextPageToken: next.token, hasMore: false, changes };
      pageToken = next.token;
    }
    return { nextPageToken: pageToken, hasMore: true, changes };
  });
