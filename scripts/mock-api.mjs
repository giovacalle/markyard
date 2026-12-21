// Fixture BFF for `pnpm preview:mock`: serves `web/dist` with the production CSP and a fake `/api`.
//
// `--auth-mode code` mimics an access-code deployment (`AUTH_MODE=code`): `GET /api/session`
// answers 401 with `authMode: "code"` until `POST /api/auth/code` gets the fixture code
// `mock-access-code` (any other code answers 401 "Wrong code"). Without the flag the session is
// signed in from the start, as before.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import { createStaticHandler } from "../host-node/static-host.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const scriptDir = dirname(scriptPath);
const repoRoot = resolve(scriptDir, "..");

const DEFAULT_PORT = 4173;
const DEFAULT_DIST_DIR = resolve(repoRoot, "web/dist");
const DEFAULT_FIXTURE_FILE = resolve(scriptDir, "mock-api.fixture.json");
const CSP_REPORT_PATH = "/__mock/csp-reports";
const MOCK_ACCESS_CODE = "mock-access-code";
const AUTH_MODES = new Set(["google", "code"]);

function isRegularFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function sendText(res, status, text, extraHeaders = {}) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", ...extraHeaders });
  res.end(text);
}

/** Writes a Web `Response` to a Node `ServerResponse`, streaming the body. */
export async function sendWebResponse(res, response, method) {
  const headers = {};
  for (const [name, value] of response.headers) headers[name] = value;
  res.writeHead(response.status, headers);
  if (response.body === null || method === "HEAD") {
    await response.body?.cancel();
    res.end();
    return;
  }
  // `pipeline` destroys the source when the client disconnects, so the file is closed.
  await pipeline(Readable.fromWeb(response.body), res);
}

async function serveStatic(req, res, staticHandler) {
  const method = req.method ?? "GET";
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers.set(name, value);
  }
  const request = new Request(`http://mock.invalid${req.url ?? "/"}`, { method, headers });
  const response = await staticHandler(request);
  if (response === undefined) {
    if (method !== "GET" && method !== "HEAD") {
      sendText(res, 405, "Method Not Allowed");
    } else {
      sendText(res, 404, "Not Found");
    }
    return;
  }
  const csp = response.headers.get("content-security-policy");
  if (csp !== null) {
    response.headers.set("content-security-policy-report-only", `${csp}; report-uri ${CSP_REPORT_PATH}`);
  }
  await sendWebResponse(res, response, method);
}

const DEFAULT_CAPABILITIES = {
  revisions: true,
  thumbnails: true,
  fullTextSearch: true,
  tags: true,
  trash: true,
  changes: "delta",
};
const DEFAULT_SESSION = {
  email: "fixture@example.com",
  name: "Fixture User",
  backend: "drive",
  capabilities: { ...DEFAULT_CAPABILITIES },
};
const ALLOWED_SESSION_KEYS = new Set(["email", "name", "capabilities"]);
const BOOLEAN_CAPABILITY_KEYS = new Set([
  "revisions",
  "thumbnails",
  "fullTextSearch",
  "tags",
  "trash",
]);
const ALLOWED_CAPABILITY_KEYS = new Set([...BOOLEAN_CAPABILITY_KEYS, "changes"]);
const ALLOWED_CHANGE_MODES = new Set(["delta", "snapshot"]);
const INITIAL_TIME = "2026-01-01T00:00:00.000Z";
const IMAGE_MIME_BY_EXT = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

function imageMimeType(name) {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return undefined;
  return IMAGE_MIME_BY_EXT[name.slice(dot + 1).toLowerCase()];
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatEtag(id, rev) {
  return `"${id}-${rev}"`;
}

function toDriveNode(node) {
  return {
    id: node.id,
    name: node.name,
    kind: node.kind,
    modifiedTime: node.modifiedTime,
  };
}

/**
 * Validates and builds an in-memory fixture vault from JSON.
 * @param {unknown} json
 */
export function loadFixture(json) {
  if (!isPlainObject(json)) {
    throw new Error("Fixture must be a JSON object");
  }

  let session = {
    ...DEFAULT_SESSION,
    capabilities: { ...DEFAULT_CAPABILITIES },
  };
  if (json.session !== undefined) {
    if (!isPlainObject(json.session)) {
      throw new Error("Fixture session must be an object");
    }
    for (const key of Object.keys(json.session)) {
      if (!ALLOWED_SESSION_KEYS.has(key)) {
        throw new Error(`Unsupported fixture session key: "${key}"`);
      }
    }
    if (typeof json.session.email !== "string" || json.session.email.trim().length === 0) {
      throw new Error("Fixture session.email must be a non-empty string");
    }
    if (json.session.name !== undefined && typeof json.session.name !== "string") {
      throw new Error("Fixture session.name must be a string");
    }
    const capabilities = { ...DEFAULT_CAPABILITIES };
    if (json.session.capabilities !== undefined) {
      if (!isPlainObject(json.session.capabilities)) {
        throw new Error("Fixture session.capabilities must be an object");
      }
      for (const [key, value] of Object.entries(json.session.capabilities)) {
        if (!ALLOWED_CAPABILITY_KEYS.has(key)) {
          throw new Error(`Unsupported fixture session.capabilities key: "${key}"`);
        }
        if (BOOLEAN_CAPABILITY_KEYS.has(key)) {
          if (typeof value !== "boolean") {
            throw new Error(`Fixture session.capabilities.${key} must be a boolean`);
          }
          capabilities[key] = value;
        } else if (key === "changes") {
          if (typeof value !== "string" || !ALLOWED_CHANGE_MODES.has(value)) {
            throw new Error('Fixture session.capabilities.changes must be "delta" or "snapshot"');
          }
          capabilities.changes = value;
        }
      }
    }
    session = {
      email: json.session.email,
      ...(json.session.name !== undefined ? { name: json.session.name } : {}),
      backend: "drive",
      capabilities,
    };
  }

  if (!isPlainObject(json.files)) {
    throw new Error("Fixture files must be an object mapping paths to UTF-8 strings");
  }

  const rootId = "fixture-root";
  const nodes = new Map();
  const childrenByParent = new Map();
  const pathToId = new Map();

  const rootNode = {
    id: rootId,
    name: "Vault",
    kind: "folder",
    parentId: null,
    modifiedTime: INITIAL_TIME,
  };
  nodes.set(rootId, rootNode);
  childrenByParent.set(rootId, new Map());

  let nextNumericId = 1;
  const allocateId = () => `fixture-${nextNumericId++}`;

  for (const [rawPath, content] of Object.entries(json.files)) {
    let textContent;
    let binaryBytes;
    if (typeof content === "string") {
      textContent = content;
    } else if (isPlainObject(content)) {
      const keys = Object.keys(content);
      if (keys.length !== 1 || keys[0] !== "base64" || typeof content.base64 !== "string") {
        throw new Error(
          `Fixture file "${rawPath}" content must be a string or { base64: string }`,
        );
      }
      binaryBytes = Buffer.from(content.base64, "base64");
    } else {
      throw new Error(`Fixture file "${rawPath}" content must be a string or { base64: string }`);
    }
    if (rawPath.length === 0 || rawPath.startsWith("/") || rawPath.endsWith("/")) {
      throw new Error(`Invalid fixture file path: "${rawPath}"`);
    }
    const segments = rawPath.split("/");
    for (const seg of segments) {
      if (seg.length === 0 || seg === "." || seg === ".." || seg.includes("\0")) {
        throw new Error(`Invalid path segment "${seg}" in fixture path "${rawPath}"`);
      }
    }

    let parentId = rootId;
    let currentPath = "";
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      currentPath = currentPath.length === 0 ? seg : `${currentPath}/${seg}`;
      const existingId = pathToId.get(currentPath);
      if (existingId !== undefined) {
        const existing = nodes.get(existingId);
        if (existing.kind !== "folder") {
          throw new Error(`Fixture path conflict: "${currentPath}" is both a file and a folder`);
        }
        parentId = existingId;
      } else {
        const id = allocateId();
        const folder = {
          id,
          name: seg,
          kind: "folder",
          parentId,
          modifiedTime: INITIAL_TIME,
        };
        nodes.set(id, folder);
        childrenByParent.set(id, new Map());
        childrenByParent.get(parentId).set(seg, id);
        pathToId.set(currentPath, id);
        parentId = id;
      }
    }

    const fileName = segments[segments.length - 1];
    const fullPath = segments.join("/");
    if (pathToId.has(fullPath)) {
      throw new Error(`Fixture path conflict: "${fullPath}" already exists`);
    }
    const id = allocateId();
    const kind =
      binaryBytes === undefined && fileName.toLowerCase().endsWith(".md") ? "markdown" : "other";
    const file = {
      id,
      name: fileName,
      kind,
      parentId,
      modifiedTime: INITIAL_TIME,
      createdTime: INITIAL_TIME,
      ...(textContent !== undefined ? { content: textContent } : {}),
      ...(binaryBytes !== undefined ? { bytes: binaryBytes } : {}),
      rev: 1,
      etag: formatEtag(id, 1),
    };
    nodes.set(id, file);
    childrenByParent.get(parentId).set(fileName, id);
    pathToId.set(fullPath, id);
  }

  return {
    session,
    rootId,
    nodes,
    childrenByParent,
    changes: [],
  };
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.byteLength),
  });
  res.end(body);
}

function sendError(res, status, code, message) {
  sendJson(res, status, { code, message });
}

function decodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function compareNodes(a, b) {
  const aFolder = a.kind === "folder" ? 0 : 1;
  const bFolder = b.kind === "folder" ? 0 : 1;
  if (aFolder !== bFolder) return aFolder - bFolder;
  return a.name.localeCompare(b.name);
}

const ETAG_PATTERN = /^"[A-Za-z0-9+/=_-]{1,200}"$/;
const PAGE_TOKEN_PATTERN = /^[A-Za-z0-9._~-]{1,512}$/;
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;

function isStrongEtag(value) {
  return typeof value === "string" && ETAG_PATTERN.test(value);
}

function isPageToken(value) {
  return typeof value === "string" && PAGE_TOKEN_PATTERN.test(value);
}

function toIndexEntry(node) {
  return {
    id: node.id,
    name: node.name,
    parentId: node.parentId,
    modifiedTime: node.modifiedTime,
  };
}

function readRequestBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolveBody(Buffer.concat(chunks)));
    req.on("error", rejectBody);
  });
}

async function handleCodeSignIn(req, res, auth) {
  let body;
  try {
    body = JSON.parse((await readRequestBody(req)).toString("utf8"));
  } catch {
    body = undefined;
  }
  if (!isPlainObject(body) || typeof body.code !== "string" || typeof body.remember !== "boolean") {
    sendError(res, 400, "invalid_request", "Expected { code, remember }.");
    return;
  }
  if (body.code !== MOCK_ACCESS_CODE) {
    sendError(res, 401, "unauthenticated", "Wrong code");
    return;
  }
  auth.signedIn = true;
  res.writeHead(204);
  res.end();
}

async function handleApi(req, res, pathname, searchParams, vault, auth) {
  const method = req.method ?? "GET";

  if (auth.mode === "code") {
    if (method === "POST" && pathname === "/api/auth/code") {
      await handleCodeSignIn(req, res, auth);
      return;
    }
    if (!auth.signedIn) {
      // As in the BFF, only `/api/session` reports the auth mode on its 401.
      const body = { code: "unauthenticated", message: "Not signed in" };
      sendJson(res, 401, pathname === "/api/session" ? { ...body, authMode: "code" } : body);
      return;
    }
  }

  if (method === "GET" && pathname === "/api/session") {
    sendJson(res, 200, auth.mode === "code" ? { ...vault.session, authMode: "code" } : vault.session);
    return;
  }

  if (method === "GET" && pathname === "/api/root") {
    sendJson(res, 200, toDriveNode(vault.nodes.get(vault.rootId)));
    return;
  }

  if (method === "GET" && pathname === "/api/changes/start-token") {
    sendJson(res, 200, { startPageToken: String(vault.changes.length + 1) });
    return;
  }

  if (method === "GET" && pathname === "/api/changes") {
    const pageToken = searchParams.get("pageToken");
    if (pageToken === null || !isPageToken(pageToken)) {
      sendError(res, 400, "invalid_request", "A valid pageToken is required.");
      return;
    }
    const maxToken = vault.changes.length + 1;
    const numeric = POSITIVE_INT_PATTERN.test(pageToken) ? Number(pageToken) : NaN;
    if (!Number.isSafeInteger(numeric) || numeric > maxToken) {
      sendError(res, 410, "token_expired", "The change token expired. Reload the folder tree.");
      return;
    }
    const changes = vault.changes.slice(numeric - 1);
    sendJson(res, 200, {
      nextPageToken: String(maxToken),
      hasMore: false,
      changes,
    });
    return;
  }

  if (method === "GET" && pathname === "/api/vault/index") {
    const folders = [];
    const files = [];
    const images = [];
    const queue = [vault.rootId];
    while (queue.length > 0) {
      const parentId = queue.shift();
      const childIds = Array.from(vault.childrenByParent.get(parentId)?.values() ?? []);
      const children = childIds.map((cid) => vault.nodes.get(cid)).sort(compareNodes);
      for (const child of children) {
        if (child.kind === "folder") {
          folders.push(toIndexEntry(child));
          queue.push(child.id);
        } else if (child.kind === "markdown") {
          files.push(toIndexEntry(child));
        } else if (imageMimeType(child.name) !== undefined) {
          images.push({ ...toIndexEntry(child), createdTime: child.createdTime });
        }
      }
    }
    sendJson(res, 200, { rootId: vault.rootId, folders, files, images, truncated: false });
    return;
  }

  const attachmentMatch = pathname.match(/^\/api\/files\/([^/]+)\/(blob|thumb)$/);
  if (method === "GET" && attachmentMatch) {
    const id = decodeSegment(attachmentMatch[1]);
    const variant = attachmentMatch[2];
    const file = id === null ? undefined : vault.nodes.get(id);
    const mime = file && file.kind !== "folder" ? imageMimeType(file.name) : undefined;
    if (!file || mime === undefined) {
      sendError(res, 404, "not_found", "Not found");
      return;
    }
    const body = file.bytes ?? Buffer.from(file.content ?? "", "utf8");
    const headers = {
      "Content-Type": mime,
      "Content-Length": String(body.byteLength),
      "X-Content-Type-Options": "nosniff",
      ...(variant === "thumb" ? { "x-thumbnail-source": "original" } : {}),
    };
    res.writeHead(200, headers);
    res.end(body);
    return;
  }

  const childrenMatch = pathname.match(/^\/api\/folders\/([^/]+)\/children$/);
  if (method === "GET" && childrenMatch) {
    const id = decodeSegment(childrenMatch[1]);
    const folder = id === null ? undefined : vault.nodes.get(id);
    if (!folder || folder.kind !== "folder") {
      sendError(res, 404, "not_found", "Not found");
      return;
    }
    const childIds = Array.from(vault.childrenByParent.get(folder.id)?.values() ?? []);
    const nodes = childIds.map((cid) => toDriveNode(vault.nodes.get(cid))).sort(compareNodes);
    sendJson(res, 200, { nodes });
    return;
  }

  const contentMatch = pathname.match(/^\/api\/files\/([^/]+)\/content$/);
  if (contentMatch && (method === "GET" || method === "PUT")) {
    const id = decodeSegment(contentMatch[1]);
    const file = id === null ? undefined : vault.nodes.get(id);

    if (method === "GET") {
      if (!file || file.kind !== "markdown") {
        sendError(res, 404, "not_found", "Not found");
        return;
      }
      const body = Buffer.from(file.content, "utf8");
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        ETag: file.etag,
        "Content-Length": String(body.byteLength),
      });
      res.end(body);
      return;
    }

    const rawIfMatch = req.headers["if-match"];
    const ifMatch = typeof rawIfMatch === "string" ? rawIfMatch.trim() : "";
    if (!isStrongEtag(ifMatch)) {
      sendError(res, 428, "precondition_required", "A revision tag is required to save.");
      return;
    }
    if (!file || file.kind !== "markdown") {
      sendError(res, 404, "not_found", "Not found");
      return;
    }
    if (ifMatch !== file.etag) {
      sendError(res, 412, "conflict", "The note changed on Drive since it was opened.");
      return;
    }

    const body = await readRequestBody(req);
    file.content = body.toString("utf8");
    file.rev += 1;
    file.etag = formatEtag(file.id, file.rev);
    file.modifiedTime = new Date().toISOString();
    vault.changes.push({
      fileId: file.id,
      removed: false,
      time: file.modifiedTime,
      node: toDriveNode(file),
      parentIds: [file.parentId],
    });
    res.writeHead(204, { ETag: file.etag });
    res.end();
    return;
  }

  sendError(res, 501, "not_implemented", "Not served by the mock-api fixture");
}

async function handleCspReports(req, res, reports, log) {
  const method = req.method ?? "GET";
  if (method === "GET") {
    sendJson(res, 200, reports);
    return;
  }
  if (method !== "POST") {
    res.writeHead(405, {
      Allow: "GET, POST",
      "Content-Type": "text/plain; charset=utf-8",
    });
    res.end("Method Not Allowed");
    return;
  }
  const contentType =
    typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : "";
  const mediaType = contentType.split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/csp-report" && mediaType !== "application/reports+json") {
    sendError(
      res,
      415,
      "unsupported_media_type",
      "Expected application/csp-report or application/reports+json",
    );
    return;
  }
  const rawBody = (await readRequestBody(req)).toString("utf8");
  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    sendError(res, 400, "invalid_json", "Request body must be valid JSON");
    return;
  }
  const entries =
    mediaType === "application/reports+json" && Array.isArray(parsed) ? parsed : [parsed];
  for (const entry of entries) {
    reports.push(entry);
    log(`csp-report ${JSON.stringify(entry)}`);
  }
  res.writeHead(204);
  res.end();
}

export function createMockServer({
  distDir = DEFAULT_DIST_DIR,
  fixture,
  authMode = "google",
  log = () => {},
} = {}) {
  if (!AUTH_MODES.has(authMode)) {
    throw new Error(`Invalid authMode "${authMode}" (expected google or code)`);
  }
  const auth = { mode: authMode, signedIn: authMode !== "code" };
  const staticHandler = createStaticHandler({ distDir });
  const vault = fixture ?? loadFixture({ files: {} });
  const cspReports = [];
  return createServer((req, res) => {
    const rawUrl = req.url ?? "/";
    const queryIndex = rawUrl.indexOf("?");
    const rawPathname = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
    if (rawPathname === CSP_REPORT_PATH) {
      void handleCspReports(req, res, cspReports, log).catch(() => {
        if (!res.headersSent) {
          sendError(res, 500, "internal_error", "Mock CSP report handler error");
        }
      });
      return;
    }
    if (rawPathname === "/api" || rawPathname.startsWith("/api/")) {
      const method = req.method ?? "GET";
      res.on("finish", () => {
        log(`${method} ${rawPathname} -> ${res.statusCode}`);
      });
      const searchParams = new URLSearchParams(
        queryIndex === -1 ? "" : rawUrl.slice(queryIndex + 1),
      );
      void handleApi(req, res, rawPathname, searchParams, vault, auth).catch(() => {
        if (!res.headersSent) {
          sendError(res, 500, "internal_error", "Mock API handler error");
        }
      });
      return;
    }
    void serveStatic(req, res, staticHandler).catch(() => {
      if (!res.headersSent) sendText(res, 500, "Internal Server Error");
      else res.destroy();
    });
  });
}

function parseCliArgs(argv) {
  let port = DEFAULT_PORT;
  let distDir = DEFAULT_DIST_DIR;
  let fixtureFile = DEFAULT_FIXTURE_FILE;
  let authMode = "google";

  const takeValue = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Missing value for ${flag}`);
    }
    return value;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port") {
      const raw = takeValue(i, arg);
      i += 1;
      if (!/^\d+$/.test(raw)) {
        throw new Error(`Invalid --port value "${raw}" (expected an integer 0..65535)`);
      }
      const parsed = Number(raw);
      if (parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid --port value "${raw}" (expected an integer 0..65535)`);
      }
      port = parsed;
    } else if (arg === "--dist") {
      distDir = resolve(takeValue(i, arg));
      i += 1;
    } else if (arg === "--fixture") {
      fixtureFile = resolve(takeValue(i, arg));
      i += 1;
    } else if (arg === "--auth-mode") {
      authMode = takeValue(i, arg);
      i += 1;
      if (!AUTH_MODES.has(authMode)) {
        throw new Error(`Invalid --auth-mode value "${authMode}" (expected google or code)`);
      }
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { port, distDir, fixtureFile, authMode };
}

function main() {
  let options;
  try {
    options = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`mock-api: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }

  const indexPath = resolve(options.distDir, "index.html");
  if (!isRegularFile(indexPath)) {
    process.stderr.write(
      `mock-api: missing ${indexPath}. Run "pnpm build" before starting mock-api.\n`,
    );
    process.exit(1);
  }

  let fixture;
  try {
    const rawFixture = JSON.parse(readFileSync(options.fixtureFile, "utf8"));
    fixture = loadFixture(rawFixture);
  } catch (err) {
    process.stderr.write(
      `mock-api: failed to load fixture "${options.fixtureFile}": ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }

  let server;
  try {
    server = createMockServer({
      distDir: options.distDir,
      fixture,
      authMode: options.authMode,
      log: (line) => process.stderr.write(`${line}\n`),
    });
  } catch (err) {
    process.stderr.write(
      `mock-api: failed to initialize server: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }

  server.on("error", (err) => {
    const code = err && typeof err === "object" && "code" in err ? err.code : "ERROR";
    process.stderr.write(
      `mock-api: could not listen on 127.0.0.1:${options.port} (${code}). Pass --port <n> to choose another port.\n`,
    );
    process.exit(1);
  });

  server.listen(options.port, "127.0.0.1", () => {
    const address = server.address();
    const actualPort = address && typeof address === "object" ? address.port : options.port;
    process.stdout.write(`mock-api listening on http://127.0.0.1:${actualPort}\n`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

export function isMainEntry(entryPath) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(entryPath);
  } catch {
    return resolve(process.argv[1]) === entryPath;
  }
}

if (isMainEntry(scriptPath)) {
  main();
}
