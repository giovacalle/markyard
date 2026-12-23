import { IMAGE_CACHE_LIMITS, IMAGE_CACHES } from "./imageCache";

export const SHELL_CACHE_PREFIX = "markyard-shell-";

export const PLUGIN_SANDBOX_URL = "/plugin-sandbox/";
export const PLUGIN_SANDBOX_RUNTIME_PATTERN = /^assets\/plugin-sandbox-[0-9a-f]+\.js$/;

export const STATIC_SHELL_URLS = [
  "/",
  PLUGIN_SANDBOX_URL,
  "/manifest.webmanifest",
  "/icons/icon.svg",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-512.png",
  "/icons/apple-touch-icon.png",
] as const;

/** The subset of a Rollup/Vite output bundle entry that decides what gets precached. */
export type PrecacheBundleItem =
  | { type: "asset"; source?: string | Uint8Array }
  | {
      type: "chunk";
      isEntry: boolean;
      facadeModuleId?: string | null;
      imports: readonly string[];
      viteMetadata?: { importedCss: Set<string>; importedAssets: Set<string> };
      code?: string;
    };

/**
 * Lazy modules that must work offline right after a deploy: opening a note cached in IndexedDB
 * in the editor, and the panels and dialogs of `lazyViews.ts`. Matched on the chunk's facade
 * module path.
 */
export const OFFLINE_LAZY_MODULES = [
  "/components/Editor.tsx",
  "/components/TasksView.tsx",
  "/components/AttachmentsView.tsx",
  "/components/VaultPickerDialog.tsx",
  "/components/SettingsDialog.tsx",
  "/components/NewFromTemplateDialog.tsx",
] as const;

/**
 * Lists the URLs the service worker precaches on install: the static shell, every entry
 * chunk, the offline lazy modules, the chunks they import statically (transitively), and their CSS
 * and assets. Chunks reached only through `import()` from those (Mermaid, KaTeX, merge view,
 * rich copy) stay out, so install and update stay lean;
 * the fetch handler caches them on first use. Throws when an offline module has no chunk.
 */
export function collectPrecacheUrls(bundle: Record<string, PrecacheBundleItem>): string[] {
  const urls = new Set<string>(STATIC_SHELL_URLS);
  const chunkNames = Object.keys(bundle).filter((fileName) => bundle[fileName]?.type === "chunk");
  const facadeOf = (fileName: string) => {
    const item = bundle[fileName];
    return item?.type === "chunk" ? (item.facadeModuleId ?? "").replaceAll("\\", "/") : "";
  };
  const lazyRoots = OFFLINE_LAZY_MODULES.map((suffix) => {
    const fileName = chunkNames.find((name) => facadeOf(name).endsWith(suffix));
    if (fileName === undefined) {
      throw new Error(`No chunk found for ${suffix}; offline reading and editing would break.`);
    }
    return fileName;
  });
  const pending = [
    ...chunkNames.filter((fileName) => {
      const item = bundle[fileName];
      return item?.type === "chunk" && item.isEntry;
    }),
    ...lazyRoots,
  ];
  const visited = new Set<string>();

  for (let fileName = pending.pop(); fileName !== undefined; fileName = pending.pop()) {
    const item = bundle[fileName];
    if (visited.has(fileName) || item?.type !== "chunk") {
      continue;
    }
    visited.add(fileName);
    urls.add(`/${fileName}`);
    for (const file of [
      ...(item.viteMetadata?.importedCss ?? []),
      ...(item.viteMetadata?.importedAssets ?? []),
    ]) {
      urls.add(`/${file}`);
    }
    pending.push(...item.imports);
  }

  const sandboxRuntime = Object.keys(bundle).find((fileName) =>
    PLUGIN_SANDBOX_RUNTIME_PATTERN.test(fileName),
  );
  if (sandboxRuntime === undefined) {
    throw new Error("No asset found for plugin-sandbox runtime; sandbox precaching would break.");
  }
  urls.add(`/${sandboxRuntime}`);

  return Array.from(urls).sort();
}

/**
 * Collects the ordered inputs hashed to form the service worker's `CACHE_NAME` version:
 * every emitted bundle entry (except `_headers`, `sw.js`, and sourcemaps) plus the generated
 * service worker template and precache list so SW-only changes still rotate the cache name.
 */
export function collectServiceWorkerHashInputs(
  bundle: Record<string, PrecacheBundleItem>,
  precacheUrls: readonly string[],
): Array<string | Uint8Array> {
  const inputs: Array<string | Uint8Array> = [];
  for (const fileName of Object.keys(bundle).sort()) {
    if (fileName === "_headers" || fileName === "sw.js" || fileName.endsWith(".map")) {
      continue;
    }
    const item = bundle[fileName];
    inputs.push(fileName);
    if (item.type === "chunk" && item.code !== undefined) {
      inputs.push(item.code);
    } else if (item.type === "asset" && item.source !== undefined) {
      inputs.push(item.source);
    }
  }
  inputs.push(buildServiceWorkerSource("", precacheUrls));
  return inputs;
}

/**
 * Generates the standalone `/sw.js` app-shell service worker source.
 *
 * Guarantees:
 * - Never intercepts or caches `/api` or `/api/*` (including `/api/auth/*` navigations), except
 *   attachment images: `GET /api/files/<id>/blob` and `/thumb` are cache-first in their own
 *   caches (`IMAGE_CACHES`), trimmed to `IMAGE_CACHE_LIMITS`. Only OK same-origin image answers
 *   are stored (never a 401 or a redirect), and a thumbnail the BFF filled in with the original
 *   is not, so Drive's real thumbnail replaces it later.
 * - Never intercepts non-GET, cross-origin, or `/sw.js` requests.
 * - Network-first for HTML navigations with offline fallback to cached `/` (never precaching or
 *   returning redirected responses, which Safari rejects for service worker navigations).
 * - Cache-first for static app-shell assets (hashed JS/CSS chunks, icons, manifest).
 * - Replaces stale `markyard-shell-*` caches on activate.
 */
export function buildServiceWorkerSource(
  cacheName: string,
  precacheUrls: readonly string[],
): string {
  const uniqueUrls = Array.from(new Set(precacheUrls)).sort();
  return `const CACHE_PREFIX = ${JSON.stringify(SHELL_CACHE_PREFIX)};
const CACHE_NAME = ${JSON.stringify(cacheName)};
const PLUGIN_SANDBOX_URL = ${JSON.stringify(PLUGIN_SANDBOX_URL)};
const PRECACHE_URLS = ${JSON.stringify(uniqueUrls, null, 2)};
const IMAGE_CACHES = ${JSON.stringify(IMAGE_CACHES)};
const IMAGE_CACHE_LIMITS = ${JSON.stringify(IMAGE_CACHE_LIMITS)};
const IMAGE_PATH = new RegExp("^/api/files/[^/]+/(blob|thumb)$");

function cacheableImage(kind, response) {
  return (
    response.ok &&
    response.type === "basic" &&
    !response.redirected &&
    (response.headers.get("content-type") || "").startsWith("image/") &&
    !(kind === "thumb" && response.headers.get("x-thumbnail-source") === "original")
  );
}

async function trimCache(cache, limit) {
  const keys = await cache.keys();
  for (const key of keys.slice(0, Math.max(0, keys.length - limit))) {
    await cache.delete(key);
  }
}

// Stores an answer in the shell cache; a failed write (quota) only means it is not offline.
function putInShell(key, response) {
  return self.caches
    .open(CACHE_NAME)
    .then((cache) => cache.put(key, response))
    .catch(() => undefined);
}

function cleanRedirectedResponse(response) {
  if (!response || !response.redirected) {
    return response;
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    self.caches
      .open(CACHE_NAME)
      .then((cache) =>
        cache.addAll(
          PRECACHE_URLS.map((url) =>
            url === PLUGIN_SANDBOX_URL
              ? new Request(new URL(url, self.location.origin).href, { cache: "no-cache" })
              : url,
          ),
        ),
      )
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    self.caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
            .map((key) => self.caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") {
    return;
  }

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    return;
  }

  // Attachment images: cache-first, so they load once and stay available offline.
  const image = IMAGE_PATH.exec(url.pathname);
  if (image !== null) {
    const kind = image[1];
    event.respondWith(
      self.caches.open(IMAGE_CACHES[kind]).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) {
          return cached;
        }
        const response = await self.fetch(request);
        if (cacheableImage(kind, response)) {
          event.waitUntil(
            cache
              .put(request, response.clone())
              .then(() => trimCache(cache, IMAGE_CACHE_LIMITS[kind]))
              .catch(() => undefined),
          );
        }
        return response;
      }),
    );
    return;
  }

  // Never intercept or cache any other BFF /api/* request (auth redirects, Drive reads, writes).
  if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
    return;
  }

  if (url.pathname === "/sw.js") {
    return;
  }

  if (request.mode === "navigate") {
    if (url.pathname === "/plugin-sandbox/" || url.pathname === "/plugin-sandbox/index.html") {
      event.respondWith(
        self
          .fetch(request)
          .then((response) => {
            if (response.ok && response.type === "basic" && !response.redirected) {
              const copy = response.clone();
              event.waitUntil(putInShell(PLUGIN_SANDBOX_URL, copy));
            }
            return response;
          })
          .catch(async () => {
            const cache = await self.caches.open(CACHE_NAME);
            return cleanRedirectedResponse(await cache.match(PLUGIN_SANDBOX_URL)) ?? Response.error();
          }),
      );
      return;
    }

    event.respondWith(
      self
        .fetch(request)
        .then((response) => {
          if (response.ok && response.type === "basic" && !response.redirected) {
            const copy = response.clone();
            event.waitUntil(putInShell("/", copy));
          }
          return response;
        })
        .catch(async () => {
          const cache = await self.caches.open(CACHE_NAME);
          return cleanRedirectedResponse(await cache.match("/")) ?? Response.error();
        }),
    );
    return;
  }

  event.respondWith(
    self.caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(request);
      if (cached) {
        return cached;
      }
      const response = await self.fetch(request);
      if (response.ok && response.type === "basic" && !response.redirected) {
        event.waitUntil(putInShell(request, response.clone()));
      }
      return response;
    }),
  );
});
`;
}
