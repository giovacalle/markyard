// The Node 24 host (#39): one Web-standard handler that sends `/api/*` to the unchanged BFF and
// everything else to the shared static host, like `runWorkerFirst: ["/api/*"]` on Cloudflare.

import { makeFetch } from "../bff/src/http/app.ts";
import { systemEntropy } from "../bff/src/infrastructure/entropy.ts";
import { createGuardedFetch } from "./ssrf-guard.mjs";
import { createStaticHandler } from "./static-host.mjs";

/** The variables the BFF reads, with the same names as the Cloudflare Worker bindings. */
export const BFF_ENV_NAMES = Object.freeze([
  "PUBLIC_ORIGIN",
  "ALLOWED_EMAILS",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "COOKIE_KEYS",
  "VAULT_BACKEND",
  "S3_ENDPOINT",
  "S3_REGION",
  "S3_BUCKET",
  "S3_PREFIX",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
  "S3_FORCE_PATH_STYLE",
  "AUTH_MODE",
  "ACCESS_CODE_HASH",
  "OWNER_EMAIL",
]);

/**
 * The BFF `env`, built once. `makeFetch` caches config and imported keys per `env` object, so the
 * host must pass this same object to every request. `bindings` adds non-string bindings
 * (`STATE_DB`).
 */
export const bffEnvFrom = (source, bindings = {}) => {
  const env = { ...bindings };
  for (const name of BFF_ENV_NAMES) {
    if (typeof source[name] === "string") env[name] = source[name];
  }
  return Object.freeze(env);
};

const isApiPath = (pathname) => pathname === "/api" || pathname.startsWith("/api/");

/**
 * @param {{
 *   distDir: string,
 *   env: Readonly<Record<string, unknown>>,
 *   fetch?: (request: Request) => Promise<Response>,
 *   resolve?: typeof import("node:dns").lookup,
 *   entropy?: unknown,
 *   google?: unknown,
 * }} options
 * @returns {(request: Request) => Promise<Response>}
 */
export const createHost = ({ distDir, env, fetch: upstreamFetch, resolve, entropy, google }) => {
  const bff = makeFetch({
    fetch: upstreamFetch ?? createGuardedFetch({ resolve }),
    // `S3_ENDPOINT` is the operator's choice and may be private (MinIO on the Docker network), so
    // only the object store skips the guard. A redirect could lead anywhere, so it is not followed.
    storageFetch: upstreamFetch ?? ((request) => fetch(request, { redirect: "manual" })),
    entropy: entropy ?? systemEntropy,
    google,
    // The socket peer (srvx `request.ip`), never a client-supplied `CF-Connecting-IP`.
    clientIp: (request) => request.ip,
  });
  const serveStatic = createStaticHandler({ distDir });

  return async (request) => {
    const { pathname } = new URL(request.url);
    if (!isApiPath(pathname)) {
      const response = await serveStatic(request);
      if (response !== undefined) return response;
    }
    // `/api/*`, and static misses that are not navigations: the BFF answers (JSON 404 catch-all).
    return bff(request, env);
  };
};

/**
 * Wraps a handler with a one-line access log per request. Only the path is logged, so query
 * strings (OAuth `code` and `state`, Drive page tokens, link-preview URLs) stay out of the log.
 * Drive file and folder ids that sit in the path, such as `/api/files/<id>/content`, are still
 * logged.
 */
export const withAccessLog = (handler, log) => async (request) => {
  const started = performance.now();
  const { pathname } = new URL(request.url);
  let status = 500;
  try {
    const response = await handler(request);
    status = response.status;
    return response;
  } finally {
    const ms = (performance.now() - started).toFixed(1);
    log(`${new Date().toISOString()} ${request.method} ${pathname} ${status} ${ms}ms`);
  }
};
