// Ports: what the use cases need from the outside world. Every one of them is provided per
// request by the Worker entry (`http/app.ts`), so handlers list them as request requirements.

import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";

import type {
  AttachmentItem,
  CreatedBlob,
  ImageMime,
  UploadedRange,
} from "../domain/attachments.ts";
import type { Node } from "../domain/drive.ts";
import type {
  Conflict,
  Forbidden,
  InvalidRequest,
  NameExists,
  NotFound,
  NotImplemented,
  RateLimited,
  TokenExpired,
  Unauthenticated,
  UpstreamError,
} from "../domain/errors.ts";
import type { Revision, RevisionMeta } from "../domain/revisions.ts";
import type { StoredUserState, UserState } from "../domain/state.ts";
import type {
  AttachmentRecord,
  BlobItem,
  ChangeFeedPage,
  ItemChange,
  NodeWithEtag,
  NoteRevision,
  UploadBody,
  VaultCapabilities,
  VaultItem,
} from "../domain/vault.ts";
import type { Config } from "./config.ts";

/** The configuration parsed from the Worker `env` bindings, cached per `env` object. */
export class AppConfig extends Context.Service<AppConfig, Config>()("@markyard/bff/AppConfig") {}

/** The clock and the randomness of a request (Rust `Ctx.now` / `Ctx.random`). */
export class Entropy extends Context.Service<
  Entropy,
  {
    /** Unix time in whole seconds. */
    readonly nowSeconds: Effect.Effect<number>;
    /** 64 fresh random bytes: `[0..16)` sign-in state, `[16..48)` PKCE verifier, `[48..60)` nonce. */
    readonly random64: Effect.Effect<Uint8Array>;
  }
>()("@markyard/bff/Entropy") {}

/** Google could not be reached at all (DNS, TLS, reset): no HTTP status came back. */
export class UpstreamUnreachable extends Data.TaggedError("UpstreamUnreachable")<{
  readonly cause: unknown;
}> {}

/**
 * Outbound HTTP: Google and previewed links are reached only through this port. The response
 * body is left unread, so file downloads can be passed through as raw Web streams.
 */
export class Upstream extends Context.Service<
  Upstream,
  { readonly send: (request: Request) => Effect.Effect<Response, UpstreamUnreachable> }
>()("@markyard/bff/Upstream") {}

/**
 * Outbound HTTP to the object store whose endpoint the operator configured. Kept apart from
 * `Upstream` because the Node host guards `Upstream` against private addresses (previewed links
 * come from users), while a self-hosted store often lives on one.
 */
export class StorageUpstream extends Context.Service<StorageUpstream, Upstream["Service"]>()(
  "@markyard/bff/StorageUpstream",
) {}

/** AES-256-GCM cookie sealing with the configured keys (the highest version seals). */
export class CookieSealer extends Context.Service<
  CookieSealer,
  {
    readonly seal: (plaintext: string, nonce: Uint8Array) => Effect.Effect<string>;
    /** The plaintext, or `undefined` for a tampered, unknown-key or malformed cookie. */
    readonly unseal: (cookie: string) => Effect.Effect<string | undefined>;
  }
>()("@markyard/bff/CookieSealer") {}

/**
 * Headers the current response must carry beyond what its handler encodes: cookies set while
 * resolving the session, a refreshed session cookie, `Retry-After`, `ETag`. The Worker entry
 * creates one per request and applies it to the finished response (Rust `with_cookie` rules).
 */
export class ResponseSink extends Context.Service<
  ResponseSink,
  {
    /** Appends a `Set-Cookie` header. */
    readonly setCookie: (cookie: string) => void;
    /** The rewritten session cookie; dropped when the response already sets `__Host-s=`. */
    readonly refreshSession: (cookie: string) => void;
    /** Sets (replaces) a header. */
    readonly setHeader: (name: string, value: string) => void;
  }
>()("@markyard/bff/ResponseSink") {}

/** One `auth_failure` bucket after an attempt was counted in it. */
export interface AuthAttemptCount {
  /** Attempts counted in the current window, this one included. */
  readonly failures: number;
  /** Unix seconds of the first attempt of the current window. */
  readonly windowStart: number;
}

/**
 * The synced UI state, per-email session epoch, and access-code failure counters. Disabled when
 * no database is bound.
 */
export interface StateStoreService {
  /** `false` when the Worker has no `STATE_DB` binding: reads and writes answer `null`. */
  readonly enabled: boolean;
  readonly get: (email: string) => Effect.Effect<StoredUserState | null, UpstreamError>;
  /**
   * Writes `state` unless a newer `updatedAt` is already stored, then answers the stored
   * (winning) row.
   */
  readonly put: (
    email: string,
    state: UserState,
    updatedAt: number,
  ) => Effect.Effect<StoredUserState | null, UpstreamError>;
  /** Current per-email session epoch (`0` when absent or when the store is disabled). */
  readonly getEpoch: (email: string) => Effect.Effect<number, UpstreamError>;
  /** Atomically increments and returns the per-email session epoch, or `null` when disabled. */
  readonly bumpEpoch: (email: string) => Effect.Effect<number | null, UpstreamError>;
  /**
   * Atomically counts one access-code attempt in `bucket` (fixed window of `windowSeconds` from its
   * first attempt; an expired window starts over at 1) and answers the new count. Fails when the
   * store is disabled.
   */
  readonly reserveAuthAttempt: (
    bucket: string,
    now: number,
    windowSeconds: number,
  ) => Effect.Effect<AuthAttemptCount, UpstreamError>;
  /** Gives back one attempt counted in `bucket`'s window starting at `windowStart` (no-op otherwise). */
  readonly releaseAuthAttempt: (
    bucket: string,
    windowStart: number,
  ) => Effect.Effect<void, UpstreamError>;
  /** Forgets every attempt counted in `bucket`. */
  readonly clearAuthFailures: (bucket: string) => Effect.Effect<void, UpstreamError>;
}

export class StateStore extends Context.Service<StateStore, StateStoreService>()(
  "@markyard/bff/StateStore",
) {}

export interface CachedJwks {
  readonly keys: ReadonlyMap<string, CryptoKey>;
  readonly fetchedAt: number;
}

export interface CachedEpoch {
  readonly epoch: number;
  readonly fetchedAt: number;
}

/** Per-isolate cache for Google OIDC JWKS keys and per-email session epochs. */
export interface OidcCacheService {
  readonly getJwks: () => CachedJwks | undefined;
  readonly setJwks: (entry: CachedJwks) => void;
  readonly getEpoch: (email: string) => CachedEpoch | undefined;
  readonly setEpoch: (email: string, epoch: number, fetchedAt: number) => void;
}

export class OidcCache extends Context.Service<OidcCache, OidcCacheService>()(
  "@markyard/bff/OidcCache",
) {}

/** Expected storage failures shared across backends. */
export type StoreFailure =
  | Unauthenticated
  | RateLimited
  | NotFound
  | UpstreamError
  | NotImplemented;

export interface FolderUpdateOptions {
  readonly cursor?: string;
  readonly idempotencyKey?: string;
  /** Caller confirmed source is gone; succeed only if destination still holds `idempotencyKey`. */
  readonly sourceMissing?: boolean;
}

export interface TrashOptions {
  readonly rootFolderId?: string;
  readonly cursor?: string;
  readonly idempotencyKey?: string;
  /** Caller confirmed source is gone; succeed only if a trash slot still holds `idempotencyKey`. */
  readonly sourceMissing?: boolean;
}

/** Result of one step of a folder rename, move, or trash operation. */
export type FolderStep<A> =
  | { readonly done: true; readonly value: A }
  | { readonly done: false; readonly cursor: string; readonly processed: number };

/**
 * Answers the live children of each asked folder, in the same order. `partial` is set when the
 * store reached its own limit, so children may be missing.
 */
export type FolderWalk = (folderIds: ReadonlyArray<string>) => Effect.Effect<
  {
    readonly listings: ReadonlyArray<ReadonlyArray<VaultItem>>;
    readonly partial: boolean;
  },
  StoreFailure
>;

/**
 * Storage port for notes, folders, attachments, and optional backend capabilities (ADR 0007).
 *
 * Capability invariant: each boolean flag in `capabilities` except `trash` is `true` iff its
 * matching optional group (`revisions`, `thumbnails`, `fullTextSearch`, `tags`) is present;
 * `trash` is backed by the required `trash` method and has no optional group; and
 * `capabilities.changes === "delta"` iff `changeFeed` is present.
 */
export interface VaultStoreService {
  readonly capabilities: VaultCapabilities;
  /** Display name for the account root folder (`"My Drive"` on Drive, `"My files"` on S3). */
  readonly accountRootName: string;
  /** Whether attachment uploads must declare `Content-Length` rather than buffering chunked bodies. */
  readonly uploadNeedsContentLength: boolean;
  /** Whether `updateFolder` enforces destination name uniqueness atomically (allowing plan replays). */
  readonly atomicFolderDestination: boolean;
  /** Optional backend probe run before selecting a vault root (for example S3 `If-Match` check). */
  readonly selfTest?: Effect.Effect<void, StoreFailure>;
  /**
   * Optional backend-native ancestor chain from `folderId` up to `rootFolderId` (inclusive),
   * avoiding per-ancestor upstream calls on path-based stores.
   */
  readonly pathToRoot?: (
    rootFolderId: string,
    folderId: string,
  ) => Effect.Effect<ReadonlyArray<string>, StoreFailure>;
  readonly getItem: (id: string) => Effect.Effect<VaultItem, StoreFailure>;
  readonly listChildren: (
    folderId: string,
  ) => Effect.Effect<ReadonlyArray<VaultItem>, StoreFailure>;
  /** The live children of a folder named exactly `name` (several on Drive), without listing it. */
  readonly findChildrenByName: (
    folderId: string,
    name: string,
  ) => Effect.Effect<ReadonlyArray<VaultItem>, StoreFailure>;
  /**
   * Opens one walk of the folders under `rootFolderId`. A store may answer the walk with fewer
   * calls than one per folder: Drive lists several folders per query, S3 reads the tree flat.
   */
  readonly folderWalk: (rootFolderId: string) => FolderWalk;
  readonly listSubfolders: (
    folderId: string,
  ) => Effect.Effect<ReadonlyArray<VaultItem>, StoreFailure>;
  /** Direct live subfolders of `parentId`, oldest first (used for attachment path resolution). */
  readonly listSubfoldersOldestFirst: (
    parentId: string,
  ) => Effect.Effect<ReadonlyArray<VaultItem>, StoreFailure>;
  readonly noteRevision: (id: string) => Effect.Effect<NoteRevision, StoreFailure>;
  /** A file's raw body stream, unread (ADR 0003 constraint 1). */
  readonly openFile: (id: string) => Effect.Effect<ReadableStream<Uint8Array> | null, StoreFailure>;
  /** Conditional save guarded by `If-Match`; returns the new etag. */
  readonly saveNote: (
    id: string,
    ifMatch: string,
    body: UploadBody,
  ) => Effect.Effect<string, StoreFailure | Conflict>;
  readonly createNote: (
    folderId: string,
    name: string,
    content: Uint8Array,
  ) => Effect.Effect<NodeWithEtag, StoreFailure | NameExists>;
  readonly createFolder: (
    parentId: string,
    name: string,
  ) => Effect.Effect<Node, StoreFailure | NameExists>;
  readonly updateNote: (
    id: string,
    change: ItemChange,
  ) => Effect.Effect<NodeWithEtag, StoreFailure>;
  readonly updateFolder: (
    id: string,
    change: ItemChange,
    options?: FolderUpdateOptions,
  ) => Effect.Effect<FolderStep<Node>, StoreFailure | InvalidRequest | NameExists | Conflict>;
  readonly releaseFolderClaim: (
    id: string,
    change: ItemChange,
    idempotencyKey: string,
  ) => Effect.Effect<void, StoreFailure | InvalidRequest>;
  readonly trash: (
    id: string,
    options?: TrashOptions,
  ) => Effect.Effect<FolderStep<void>, StoreFailure | InvalidRequest | NameExists | Conflict>;
  readonly blobMeta: (id: string) => Effect.Effect<BlobItem, StoreFailure>;
  /**
   * Stores an attachment in `folderId` under a free name (appending a numeric suffix when `name`
   * already exists in that folder) and returns the stored blob with its final `name` always set.
   * `body` stays unread until the upload request is sent.
   */
  readonly uploadBlob: (
    folderId: string,
    name: string,
    mimeType: string,
    body: UploadBody,
  ) => Effect.Effect<CreatedBlob & { readonly name: string }, StoreFailure | NameExists>;
  readonly listAttachments: (
    folderId: string,
    range?: UploadedRange,
  ) => Effect.Effect<ReadonlyArray<AttachmentItem>, StoreFailure>;
  readonly attachment: (id: string) => Effect.Effect<AttachmentRecord, StoreFailure>;
  readonly revisions?: {
    readonly list: (id: string) => Effect.Effect<ReadonlyArray<Revision>, StoreFailure>;
    readonly meta: (id: string, revisionId: string) => Effect.Effect<RevisionMeta, StoreFailure>;
    readonly open: (
      id: string,
      revisionId: string,
    ) => Effect.Effect<ReadableStream<Uint8Array> | null, StoreFailure>;
  };
  readonly thumbnails?: {
    readonly meta: (
      id: string,
    ) => Effect.Effect<BlobItem & { readonly thumbnail?: string }, StoreFailure>;
    /**
     * Fetches a backend thumbnail at `size` pixels as an unread stream. Never fails: answers
     * `undefined` for a missing ref, disallowed host, transport error, non-2xx, non-allowlisted
     * content type, or empty body (cancelling any discarded response body).
     */
    readonly open: (
      source: string | undefined,
      size: number,
    ) => Effect.Effect<
      { readonly mimeType: ImageMime; readonly body: ReadableStream<Uint8Array> } | undefined
    >;
  };
  readonly fullTextSearch?: {
    readonly search: (queryText: string) => Effect.Effect<ReadonlyArray<VaultItem>, StoreFailure>;
  };
  readonly tags?: {
    readonly edit: (id: string) => Effect.Effect<
      {
        readonly record: AttachmentRecord;
        readonly replace: (
          tags: ReadonlyArray<string>,
        ) => Effect.Effect<AttachmentRecord, StoreFailure | InvalidRequest | Forbidden>;
      },
      StoreFailure
    >;
  };
  readonly changeFeed?: {
    readonly startToken: Effect.Effect<string, StoreFailure>;
    readonly page: (
      pageToken: string,
    ) => Effect.Effect<ChangeFeedPage, StoreFailure | TokenExpired>;
  };
}

/**
 * Storage port provided by handlers after authentication (not part of `RequestServices`), so
 * unauthenticated requests never construct a backend adapter.
 */
export class VaultStore extends Context.Service<VaultStore, VaultStoreService>()(
  "@markyard/bff/VaultStore",
) {}

/** The client address of the current request (`CF-Connecting-IP`, or the socket peer on the Node host). */
export class ClientAddress extends Context.Service<
  ClientAddress,
  { readonly ip: string | undefined }
>()("@markyard/bff/ClientAddress") {}

/** Everything a handler may require from the per-request context. */
export type RequestServices =
  | AppConfig
  | Entropy
  | Upstream
  | StorageUpstream
  | CookieSealer
  | ResponseSink
  | StateStore
  | OidcCache
  | ClientAddress;
