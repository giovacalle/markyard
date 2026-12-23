// The whole BFF as one Web handler (ADR 0003): the HttpApi JSON routes and the plain HttpRouter
// routes are merged into a single `HttpRouter.toWebHandler`, built once at module scope. Every
// request gets its ports through a per-request `Context`. The thin outer wrapper owns what Rust
// `lib.rs` did around routing: the misconfigured answer, the same-origin guard, the extra
// response headers recorded in `ResponseSink`, and the security headers.

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";

import {
  parseConfig,
  productionGoogleUrls,
  type Config,
  type GoogleUrls,
  type IdentityMode,
} from "../application/config.ts";
import { makeOidcCache } from "../application/oidc.ts";
import {
  AppConfig,
  ClientAddress,
  CookieSealer,
  Entropy,
  OidcCache,
  ResponseSink,
  StateStore,
  StorageUpstream,
  Upstream,
} from "../application/ports.ts";
import { SESSION_COOKIE } from "../domain/session.ts";
import { stateStoreFromEnv } from "../infrastructure/d1-state-store.ts";
import { importKeyring, makeCookieSealer } from "../infrastructure/cookie-seal.ts";
import { fetchUpstream, type FetchFn } from "../infrastructure/fetch-upstream.ts";
import { Api } from "./api.ts";
import { AttachmentsListLive } from "./handlers/attachments.ts";
import { ChangesLive } from "./handlers/changes.ts";
import { CreateLive } from "./handlers/create.ts";
import { DriveLive } from "./handlers/drive.ts";
import { FilesLive } from "./handlers/files.ts";
import { FoldersLive } from "./handlers/folders.ts";
import { LinkPreviewLive } from "./handlers/link-preview.ts";
import { RevisionsLive } from "./handlers/revisions.ts";
import { SearchLive } from "./handlers/search.ts";
import { SessionLive } from "./handlers/session.ts";
import { StateLive } from "./handlers/state.ts";
import { SystemLive } from "./handlers/system.ts";
import { VaultLive } from "./handlers/vault.ts";
import { AttachmentsLive } from "./routes/attachments.ts";
import { AuthPagesLive } from "./routes/auth-pages.ts";
import { FileContentLive } from "./routes/file-content.ts";
import { LinkPreviewImageLive } from "./routes/link-preview-image.ts";
import { respond } from "./routes/respond.ts";
import { RevisionContentLive } from "./routes/revision-content.ts";

export const CSP =
  "default-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
export const SANDBOX_CSP =
  "default-src 'none'; script-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src data: blob:; connect-src 'none'; frame-ancestors 'self'";
export const NOSNIFF = "nosniff";
export const REFERRER_POLICY = "no-referrer";
export const PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=()";
/** Stops proxies from caching private Drive data or weakening strong `ETag`s via compression. */
export const NO_STORE_NO_TRANSFORM = "no-store, no-transform";

const jsonError = (status: number, code: string, message: string): Response =>
  new Response(JSON.stringify({ code, message }), {
    status,
    headers: { "content-type": "application/json" },
  });

/** Any method and path no other route claims (static and parametric routes win in find-my-way). */
const NotFoundLive = HttpRouter.addAll([
  HttpRouter.route(
    "*",
    "*",
    Effect.sync(() => respond(jsonError(404, "not_found", "Not found"))),
  ),
]);

const ApiLive = HttpApiBuilder.layer(Api).pipe(
  Layer.provide([
    SystemLive,
    SessionLive,
    FoldersLive,
    CreateLive,
    FilesLive,
    SearchLive,
    ChangesLive,
    VaultLive,
    RevisionsLive,
    AttachmentsListLive,
    LinkPreviewLive,
    StateLive,
    DriveLive,
  ]),
  Layer.provide(HttpServer.layerServices),
);

const AppLive = Layer.mergeAll(
  ApiLive,
  AuthPagesLive,
  FileContentLive,
  AttachmentsLive,
  LinkPreviewImageLive,
  RevisionContentLive,
  NotFoundLive,
);

/**
 * Built once per isolate. Rust matched paths exactly, so the find-my-way leniencies are off:
 * `/api/health/`, `/API/health` and `//api/health` are 404 there, and ids had no length cap.
 */
const app = HttpRouter.toWebHandler(AppLive, {
  disableLogger: true,
  routerConfig: {
    ignoreTrailingSlash: false,
    ignoreDuplicateSlashes: false,
    caseSensitive: true,
    maxParamLength: 8192,
  },
});

const setSecurityHeaders = (headers: Headers): void => {
  headers.set("content-security-policy", CSP);
  headers.set("x-content-type-options", NOSNIFF);
  headers.set("referrer-policy", REFERRER_POLICY);
  headers.set("permissions-policy", PERMISSIONS_POLICY);
  if (!headers.has("cache-control")) headers.set("cache-control", NO_STORE_NO_TRANSFORM);
};

const withSecurityHeaders = (response: Response): Response => {
  const out = mutable(response);
  setSecurityHeaders(out.headers);
  return out;
};

/** A copy whose headers can be changed (a `fetch` answer passed through has immutable ones). */
const mutable = (response: Response): Response => new Response(response.body, response);

/** Rust `misconfigured`: 500 text naming the bad binding, never its value. */
export const misconfigured = (bindingError: string): Response =>
  withSecurityHeaders(
    new Response(`Server misconfigured: ${bindingError}`, {
      status: 500,
      headers: { "content-type": "text/plain; charset=utf-8" },
    }),
  );

/** State-changing requests are accepted only from the app's own origin. */
const isSameOrigin = (request: Request, config: Config): boolean => {
  const site = request.headers.get("sec-fetch-site");
  return (
    request.headers.get("origin") === config.publicOrigin &&
    (site === null || site === "same-origin")
  );
};

interface Recorded {
  readonly cookies: Array<string>;
  refresh: string | undefined;
  readonly headers: Map<string, string>;
}

const makeSink = (recorded: Recorded): ResponseSink["Service"] => ({
  setCookie: (cookie) => void recorded.cookies.push(cookie),
  refreshSession: (cookie) => void (recorded.refresh = cookie),
  setHeader: (name, value) => void recorded.headers.set(name.toLowerCase(), value),
});

/** Applies the recorded headers; the refreshed session cookie follows Rust `with_cookie`. */
const applySink = (headers: Headers, recorded: Recorded): void => {
  for (const [name, value] of recorded.headers) headers.set(name, value);
  for (const cookie of recorded.cookies) headers.append("set-cookie", cookie);
  const setsSession = headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`));
  if (recorded.refresh !== undefined && !setsSession)
    headers.append("set-cookie", recorded.refresh);
};

export interface Deps {
  /** Outbound `fetch` (the Workers global in production, a fake in tests). */
  readonly fetch: FetchFn;
  /** Reaches the operator's S3 endpoint; defaults to `fetch`. Never used for user-supplied URLs. */
  readonly storageFetch?: FetchFn;
  readonly entropy: Entropy["Service"];
  readonly google?: GoogleUrls;
  /** Test seam overriding the derived identity mode for OIDC route tests. */
  readonly identity?: IdentityMode;
  /**
   * The client address of a request, for the access-code rate limit. Defaults to the
   * `CF-Connecting-IP` header the Cloudflare edge sets; the Node host passes the socket peer.
   */
  readonly clientIp?: (request: Request) => string | undefined;
}

const cfConnectingIp = (request: Request): string | undefined =>
  request.headers.get("cf-connecting-ip") ?? undefined;

type Env = Readonly<Record<string, unknown>>;

type Prepared =
  | {
      readonly ok: true;
      readonly config: Config;
      /** The services that stay the same for every request of this `env`. */
      readonly services: Promise<
        Context.Context<
          AppConfig | Entropy | Upstream | StorageUpstream | CookieSealer | StateStore | OidcCache
        >
      >;
    }
  | { readonly ok: false; readonly error: string };

/**
 * The Worker `fetch`: `(request, env) => Response`. Config and imported keys are cached per `env`
 * object (ADR 0003), so an isolate parses and imports them once.
 */
export const makeFetch = (deps: Deps) => {
  const cache = new WeakMap<Env, Prepared>();
  const upstream = fetchUpstream(deps.fetch);
  const storageUpstream = fetchUpstream(deps.storageFetch ?? deps.fetch);
  const google = deps.google ?? productionGoogleUrls;
  const oidcCache = makeOidcCache();
  const clientIp = deps.clientIp ?? cfConnectingIp;

  const prepare = (env: Env): Prepared => {
    const cached = cache.get(env);
    if (cached !== undefined) return cached;
    const stateStore = stateStoreFromEnv(env);
    const parsed = parseConfig(
      (name) => {
        const value = env[name];
        return typeof value === "string" ? value : undefined;
      },
      google,
      { stateDbBound: stateStore.enabled },
    );
    if (!parsed.ok) {
      cache.set(env, parsed);
      return parsed;
    }
    const config: Config =
      deps.identity === undefined ? parsed.config : { ...parsed.config, identity: deps.identity };
    const prepared: Prepared = {
      ok: true,
      config,
      services: importKeyring(config.keys).then((keyring) =>
        Context.make(AppConfig, config).pipe(
          Context.add(Entropy, deps.entropy),
          Context.add(Upstream, upstream),
          Context.add(StorageUpstream, storageUpstream),
          Context.add(CookieSealer, makeCookieSealer(keyring)),
          Context.add(StateStore, stateStore),
          Context.add(OidcCache, oidcCache),
        ),
      ),
    };
    cache.set(env, prepared);
    return prepared;
  };

  return async (request: Request, env: Env): Promise<Response> => {
    const prepared = prepare(env);
    if (!prepared.ok) return misconfigured(prepared.error);
    if (
      request.method !== "GET" &&
      request.method !== "HEAD" &&
      !isSameOrigin(request, prepared.config)
    ) {
      return withSecurityHeaders(
        jsonError(403, "forbidden", "Cross-origin requests are not allowed"),
      );
    }
    const recorded: Recorded = { cookies: [], refresh: undefined, headers: new Map() };
    const context = (await prepared.services).pipe(
      Context.add(ResponseSink, makeSink(recorded)),
      Context.add(ClientAddress, { ip: clientIp(request) }),
    );
    // The body stream is passed to the copy, not read.
    const response = mutable(await app.handler(request, context));
    applySink(response.headers, recorded);
    setSecurityHeaders(response.headers);
    return response;
  };
};
