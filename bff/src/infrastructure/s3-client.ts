// S3-compatible HTTP client using WebCrypto SigV4 and the `Upstream` port.
// Zero `node:` imports; file uploads and downloads pass unread Web `ReadableStream` bodies.

import * as Effect from "effect/Effect";

import type { S3Config } from "../application/config.ts";
import { rateLimited } from "../application/failures.ts";
import { readAtMost } from "../application/files.ts";
import { Entropy, Upstream, type ResponseSink, type StoreFailure } from "../application/ports.ts";
import { hex, utf8 } from "../domain/encoding.ts";
import {
  conflict,
  nameExists,
  notFound,
  notImplemented,
  s3Unreachable,
  type Conflict,
  type NameExists,
  type RateLimited,
  type UpstreamError,
} from "../domain/errors.ts";
import type { UploadBody } from "../domain/vault.ts";
import { fixedLengthInit } from "./streams.ts";

export type S3R = Upstream | Entropy | ResponseSink;

export const EPOCH_ISO = "1970-01-01T00:00:00.000Z";
const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";
const DEFAULT_RETRY_AFTER = 5;
const MAX_XML_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;

// ---------------------------------------------------------------------------
// SigV4 signing (WebCrypto only)
// ---------------------------------------------------------------------------

const isUnreservedByte = (b: number): boolean =>
  (b >= 0x41 && b <= 0x5a) || // A-Z
  (b >= 0x61 && b <= 0x7a) || // a-z
  (b >= 0x30 && b <= 0x39) || // 0-9
  b === 0x2d || // -
  b === 0x5f || // _
  b === 0x2e || // .
  b === 0x7e; // ~

/** RFC 3986 percent-encoding with uppercase hex, optionally preserving `/`. */
export const uriEncode = (input: string, encodeSlash = true): string => {
  const bytes = utf8(input);
  let out = "";
  for (const b of bytes) {
    if (isUnreservedByte(b) || (!encodeSlash && b === 0x2f)) {
      out += String.fromCharCode(b);
    } else {
      out += `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
};

const pad2 = (n: number): string => String(n).padStart(2, "0");

const formatAmzDate = (
  nowSeconds: number,
): { readonly dateStamp: string; readonly amzDate: string } => {
  const d = new Date(nowSeconds * 1000);
  const dateStamp =
    String(d.getUTCFullYear()).padStart(4, "0") + pad2(d.getUTCMonth() + 1) + pad2(d.getUTCDate());
  const amzDate = `${dateStamp}T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`;
  return { dateStamp, amzDate };
};

const sha256Hex = (text: string): Promise<string> =>
  crypto.subtle
    .digest("SHA-256", utf8(text) as BufferSource)
    .then((buf) => hex(new Uint8Array(buf)));

const hmacKey = (key: Uint8Array): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);

const hmacSha256 = async (key: CryptoKey, message: string): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(message) as BufferSource));

/** The last signing key derived per config: it changes only with the UTC day. */
const signingKeys = new WeakMap<
  S3Config,
  { readonly dateStamp: string; readonly key: CryptoKey }
>();

const signingKey = async (config: S3Config, dateStamp: string): Promise<CryptoKey> => {
  const cached = signingKeys.get(config);
  if (cached?.dateStamp === dateStamp) return cached.key;
  let key = await hmacKey(utf8(`AWS4${config.secretAccessKey}`));
  for (const part of [dateStamp, config.region, "s3", "aws4_request"]) {
    key = await hmacKey(await hmacSha256(key, part));
  }
  // The key, not the promise: a Worker request must not await work another request started.
  signingKeys.set(config, { dateStamp, key });
  return key;
};

const shouldSignHeader = (lowerName: string): boolean =>
  lowerName === "host" ||
  lowerName.startsWith("x-amz-") ||
  lowerName === "if-match" ||
  lowerName === "if-none-match";

const collapseSpaces = (value: string): string => value.trim().replace(/\s+/g, " ");

export interface SignParams {
  readonly method: string;
  /** Bucket-relative S3 key, or `""` for bucket-level operations such as ListObjectsV2. */
  readonly key: string;
  readonly query?: ReadonlyArray<readonly [string, string]>;
  readonly headers?: Readonly<Record<string, string>>;
  /** Payload hash for `x-amz-content-sha256` (defaults to `UNSIGNED-PAYLOAD`). */
  readonly payloadHash?: string;
}

export interface SignedS3Request {
  readonly url: string;
  readonly headers: Record<string, string>;
}

const buildTarget = (
  config: S3Config,
  key: string,
  query: ReadonlyArray<readonly [string, string]>,
): {
  readonly url: string;
  readonly host: string;
  readonly canonicalUri: string;
  readonly canonicalQuery: string;
} => {
  const endpointUrl = new URL(config.endpoint);
  const basePath = endpointUrl.pathname.replace(/\/+$/, "");
  const encodedKey = key === "" ? "" : uriEncode(key, false);

  let host: string;
  let canonicalUri: string;
  if (config.forcePathStyle) {
    host = endpointUrl.host;
    const encodedBucket = uriEncode(config.bucket, true);
    canonicalUri =
      encodedKey === ""
        ? `${basePath}/${encodedBucket}`
        : `${basePath}/${encodedBucket}/${encodedKey}`;
  } else {
    host = `${config.bucket}.${endpointUrl.host}`;
    canonicalUri = `${basePath}/${encodedKey}`;
  }

  const encodedQuery = query
    .map(([k, v]) => [uriEncode(k, true), uriEncode(v, true)] as const)
    .sort(([ak, av], [bk, bv]) => (ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0));
  const canonicalQuery = encodedQuery.map(([k, v]) => `${k}=${v}`).join("&");
  const url = `${endpointUrl.protocol}//${host}${canonicalUri}${canonicalQuery === "" ? "" : `?${canonicalQuery}`}`;
  return { url, host, canonicalUri, canonicalQuery };
};

/** Signs one S3 request with AWS Signature Version 4 using `Entropy.nowSeconds`. */
export const signS3Request = (
  config: S3Config,
  params: SignParams,
): Effect.Effect<SignedS3Request, never, Entropy> =>
  Effect.gen(function* () {
    const nowSeconds = yield* (yield* Entropy).nowSeconds;
    const { dateStamp, amzDate } = formatAmzDate(nowSeconds);
    const payloadHash = params.payloadHash ?? UNSIGNED_PAYLOAD;
    const { url, host, canonicalUri, canonicalQuery } = buildTarget(
      config,
      params.key,
      params.query ?? [],
    );

    const outHeaders: Record<string, string> = {};
    const toSign = new Map<string, string>([
      ["host", host],
      ["x-amz-content-sha256", payloadHash],
      ["x-amz-date", amzDate],
    ]);

    if (params.headers !== undefined) {
      for (const [name, value] of Object.entries(params.headers)) {
        const lower = name.toLowerCase();
        if (lower === "host") continue;
        outHeaders[lower] = value;
        if (shouldSignHeader(lower)) toSign.set(lower, value);
      }
    }
    outHeaders["x-amz-content-sha256"] = payloadHash;
    outHeaders["x-amz-date"] = amzDate;

    const sortedNames = [...toSign.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const canonicalHeaders = sortedNames
      .map((name) => `${name}:${collapseSpaces(toSign.get(name)!)}\n`)
      .join("");
    const signedHeaders = sortedNames.join(";");
    const canonicalRequest = [
      params.method.toUpperCase(),
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${config.region}/s3/aws4_request`;
    const signature = yield* Effect.promise(async () => {
      const canonicalHash = await sha256Hex(canonicalRequest);
      const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, canonicalHash].join("\n");
      return hex(await hmacSha256(await signingKey(config, dateStamp), stringToSign));
    });

    outHeaders["authorization"] =
      `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return { url, headers: outHeaders };
  });

// ---------------------------------------------------------------------------
// XML helpers (Workers and Node have no DOMParser)
// ---------------------------------------------------------------------------

const decodeXmlEntities = (raw: string): string =>
  raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (match, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        const code = entity.startsWith("#x")
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
    }
  });

const firstTag = (xml: string, tag: string): string | undefined => {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`);
  const match = re.exec(xml);
  return match === null ? undefined : decodeXmlEntities(match[1]!);
};

const allTags = (xml: string, tag: string): Array<string> => {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g");
  const results: Array<string> = [];
  for (let match = re.exec(xml); match !== null; match = re.exec(xml)) {
    results.push(match[1]!);
  }
  return results;
};

export interface ListedObject {
  readonly key: string;
  readonly lastModified: string;
  readonly etag: string | undefined;
  readonly size: number;
}

export interface ListObjectsPage {
  readonly contents: ReadonlyArray<ListedObject>;
  readonly commonPrefixes: ReadonlyArray<string>;
  readonly isTruncated: boolean;
  readonly nextContinuationToken: string | undefined;
}

/**
 * The strong, quoted form of an S3 ETag. A compressing hop marks the same tag weak (`W/"…"`), but
 * S3 compares `If-Match` strongly, so the marker is dropped to keep the tag usable for conditional
 * writes (#161). A tag the hop also rewrote just fails the precondition (412), never a lost write.
 */
const normalizeEtag = (raw: string | null | undefined): string | undefined => {
  if (raw === null || raw === undefined) return undefined;
  const trimmed = raw.trim().replace(/^W\//, "");
  if (trimmed === "") return undefined;
  return trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed : `"${trimmed}"`;
};

/**
 * Asks for the stored bytes on reads whose ETag is reused. Node's `fetch` otherwise sends
 * `Accept-Encoding: gzip` and R2 answers larger objects gzipped with a weak ETag (#161).
 */
const IDENTITY_ENCODING = { "accept-encoding": "identity" } as const;

const parseIsoOrEpoch = (raw: string | null | undefined): string => {
  if (raw === null || raw === undefined || raw.trim() === "") return EPOCH_ISO;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : EPOCH_ISO;
};

const parseListBucketResult = (xml: string): ListObjectsPage | undefined => {
  if (!xml.includes("<ListBucketResult")) return undefined;
  const isTruncated = firstTag(xml, "IsTruncated")?.trim().toLowerCase() === "true";
  const nextContinuationToken = firstTag(xml, "NextContinuationToken");
  const contents: Array<ListedObject> = [];
  for (const block of allTags(xml, "Contents")) {
    const key = firstTag(block, "Key");
    if (key === undefined) continue;
    const lastModified = parseIsoOrEpoch(firstTag(block, "LastModified"));
    const etag = normalizeEtag(firstTag(block, "ETag"));
    const sizeText = firstTag(block, "Size");
    const size = sizeText !== undefined && /^[0-9]+$/.test(sizeText.trim()) ? Number(sizeText) : 0;
    contents.push({ key, lastModified, etag, size });
  }
  const commonPrefixes: Array<string> = [];
  for (const block of allTags(xml, "CommonPrefixes")) {
    const prefix = firstTag(block, "Prefix");
    if (prefix !== undefined) commonPrefixes.push(prefix);
  }
  return { contents, commonPrefixes, isTruncated, nextContinuationToken };
};

const parseCopyObjectResult = (
  xml: string,
): { readonly etag: string; readonly lastModified: string } | undefined => {
  if (xml.includes("<Error>") || !xml.includes("<CopyObjectResult")) return undefined;
  const etag = normalizeEtag(firstTag(xml, "ETag"));
  if (etag === undefined) return undefined;
  const lastModified = parseIsoOrEpoch(firstTag(xml, "LastModified"));
  return { etag, lastModified };
};

// ---------------------------------------------------------------------------
// Response handling & error mapping
// ---------------------------------------------------------------------------

const discard = (response: Response): void => {
  void response.body?.cancel().catch(() => undefined);
};

const readBoundedText = (
  response: Response,
  maxBytes: number,
): Effect.Effect<string | undefined, UpstreamError> =>
  response.body === null
    ? Effect.succeed("")
    : readAtMost(response.body, maxBytes).pipe(
        Effect.mapError(s3Unreachable),
        Effect.map((bytes) =>
          bytes === undefined ? undefined : new TextDecoder("utf-8").decode(bytes),
        ),
      );

const retryAfterOf = (headers: Headers): number => {
  const raw = headers.get("retry-after")?.trim();
  if (raw !== undefined && /^\+?[0-9]+$/.test(raw)) {
    const n = Number(raw);
    if (n <= 0xffff_ffff) return n;
  }
  return DEFAULT_RETRY_AFTER;
};

const mapS3Failure = (response: Response): Effect.Effect<never, StoreFailure, ResponseSink> =>
  Effect.gen(function* () {
    const status = response.status;
    if (status === 404) {
      discard(response);
      return yield* Effect.fail(notFound());
    }
    if (status === 429) {
      discard(response);
      return yield* rateLimited(retryAfterOf(response.headers), false);
    }
    if (status === 503) {
      const text = yield* readBoundedText(response, MAX_ERROR_BYTES);
      if (text !== undefined && firstTag(text, "Code") === "SlowDown") {
        return yield* rateLimited(retryAfterOf(response.headers), false);
      }
      return yield* Effect.fail(s3Unreachable());
    }
    if (status === 501) {
      discard(response);
      return yield* Effect.fail(notImplemented());
    }
    // 401, 403, and all other errors become UpstreamError (never Unauthenticated).
    discard(response);
    return yield* Effect.fail(s3Unreachable());
  });

const sendRequest = (request: Request): Effect.Effect<Response, UpstreamError, Upstream> =>
  Effect.flatMap(Upstream, (upstream) =>
    upstream.send(request).pipe(Effect.mapError(s3Unreachable)),
  );

// ---------------------------------------------------------------------------
// S3 operations
// ---------------------------------------------------------------------------

export interface HeadResult {
  readonly etag: string;
  readonly contentLength: number | undefined;
  readonly lastModified: string;
  readonly contentType: string | undefined;
  /** User-defined `x-amz-meta-*` headers keyed by lowercased metadata name (without prefix). */
  readonly metadata: Readonly<Record<string, string>>;
}

const META_HEADER_PREFIX = "x-amz-meta-";

const extractUserMetadata = (headers: Headers): Record<string, string> => {
  const metadata: Record<string, string> = {};
  headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (lower.startsWith(META_HEADER_PREFIX)) {
      metadata[lower.slice(META_HEADER_PREFIX.length)] = value;
    }
  });
  return metadata;
};

const applyUserMetadata = (
  headers: Record<string, string>,
  metadata: Readonly<Record<string, string>> | undefined,
): void => {
  if (metadata === undefined) return;
  for (const [name, value] of Object.entries(metadata)) {
    headers[`${META_HEADER_PREFIX}${name.toLowerCase()}`] = value;
  }
};

export const headObject = (
  config: S3Config,
  key: string,
): Effect.Effect<HeadResult, StoreFailure, S3R> =>
  Effect.gen(function* () {
    const signed = yield* signS3Request(config, {
      method: "HEAD",
      key,
      headers: IDENTITY_ENCODING,
    });
    const res = yield* sendRequest(
      new Request(signed.url, { method: "HEAD", headers: signed.headers }),
    );
    if (!res.ok) return yield* mapS3Failure(res);
    discard(res);
    const etag = normalizeEtag(res.headers.get("etag"));
    if (etag === undefined) return yield* Effect.fail(s3Unreachable());
    const rawLen = res.headers.get("content-length")?.trim();
    const contentLength =
      rawLen !== undefined && /^[0-9]+$/.test(rawLen) ? Number(rawLen) : undefined;
    return {
      etag,
      contentLength,
      lastModified: parseIsoOrEpoch(res.headers.get("last-modified")),
      contentType: res.headers.get("content-type") ?? undefined,
      metadata: extractUserMetadata(res.headers),
    };
  });

/** Fetches an object and returns its unread Web `ReadableStream` body. */
export const getObject = (
  config: S3Config,
  key: string,
): Effect.Effect<ReadableStream<Uint8Array> | null, StoreFailure, S3R> =>
  Effect.gen(function* () {
    const signed = yield* signS3Request(config, { method: "GET", key });
    const res = yield* sendRequest(
      new Request(signed.url, { method: "GET", headers: signed.headers }),
    );
    if (!res.ok) return yield* mapS3Failure(res);
    return res.body;
  });

export interface ObjectTextWithEtag {
  readonly text: string;
  readonly etag: string;
}

/**
 * Fetches a bounded UTF-8 text object together with its ETag (used for small metadata sidecars).
 * Answers `undefined` when the key does not exist (404).
 */
export const getObjectTextWithEtag = (
  config: S3Config,
  key: string,
  maxBytes: number,
): Effect.Effect<ObjectTextWithEtag | undefined, StoreFailure, S3R> =>
  Effect.gen(function* () {
    const signed = yield* signS3Request(config, {
      method: "GET",
      key,
      headers: IDENTITY_ENCODING,
    });
    const res = yield* sendRequest(
      new Request(signed.url, { method: "GET", headers: signed.headers }),
    );
    if (res.status === 404) {
      discard(res);
      return undefined;
    }
    if (!res.ok) return yield* mapS3Failure(res);
    const etag = normalizeEtag(res.headers.get("etag"));
    if (etag === undefined) {
      discard(res);
      return yield* Effect.fail(s3Unreachable());
    }
    const text = yield* readBoundedText(res, maxBytes);
    if (text === undefined) return yield* Effect.fail(s3Unreachable());
    return { text, etag };
  });

export interface PutOptions {
  readonly contentType?: string;
  readonly ifMatch?: string;
  readonly ifNoneMatch?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

const buildPutRequest = (signed: SignedS3Request, body: UploadBody): Request => {
  if (body instanceof Uint8Array) {
    return new Request(signed.url, {
      method: "PUT",
      headers: { ...signed.headers, "content-length": String(body.byteLength) },
      body: body as BodyInit,
    });
  }
  return new Request(
    signed.url,
    fixedLengthInit({ method: "PUT", headers: signed.headers, body: body.stream }, body.length),
  );
};

const sendPut = (
  config: S3Config,
  key: string,
  body: UploadBody,
  options: PutOptions = {},
): Effect.Effect<Response, UpstreamError, S3R> =>
  Effect.gen(function* () {
    const extra: Record<string, string> = {};
    if (options.contentType !== undefined) extra["content-type"] = options.contentType;
    if (options.ifMatch !== undefined) extra["if-match"] = options.ifMatch;
    if (options.ifNoneMatch !== undefined) extra["if-none-match"] = options.ifNoneMatch;
    applyUserMetadata(extra, options.metadata);
    const signed = yield* signS3Request(config, { method: "PUT", key, headers: extra });
    return yield* sendRequest(buildPutRequest(signed, body));
  });

const finishPut = (res: Response): Effect.Effect<string, StoreFailure, ResponseSink> =>
  Effect.gen(function* () {
    if (!res.ok) return yield* mapS3Failure(res);
    discard(res);
    const etag = normalizeEtag(res.headers.get("etag"));
    if (etag === undefined) return yield* Effect.fail(s3Unreachable());
    return etag;
  });

/** Sends a PUT and returns the raw HTTP status and ETag (used by `selfTest`). */
export const putObjectRaw = (
  config: S3Config,
  key: string,
  body: Uint8Array,
  options: PutOptions = {},
): Effect.Effect<
  { readonly status: number; readonly etag: string | undefined; readonly headers: Headers },
  UpstreamError,
  S3R
> =>
  Effect.gen(function* () {
    const res = yield* sendPut(config, key, body, options);
    const etag = normalizeEtag(res.headers.get("etag"));
    discard(res);
    return { status: res.status, etag, headers: res.headers };
  });

/** Unconditional PUT (used to rewrite zero-byte folder markers when clearing claim metadata). */
export const putObject = (
  config: S3Config,
  key: string,
  body: UploadBody,
  contentType: string,
  metadata?: Readonly<Record<string, string>>,
): Effect.Effect<string, StoreFailure, S3R> =>
  Effect.flatMap(sendPut(config, key, body, { contentType, metadata }), finishPut);

/** Conditional save guarded by `If-Match`: 412 maps to `Conflict`. */
export const putObjectIfMatch = (
  config: S3Config,
  key: string,
  ifMatch: string,
  body: UploadBody,
  contentType: string,
): Effect.Effect<string, StoreFailure | Conflict, S3R> =>
  Effect.gen(function* () {
    const res = yield* sendPut(config, key, body, { contentType, ifMatch });
    if (res.status === 412) {
      discard(res);
      return yield* Effect.fail(conflict(false));
    }
    return yield* finishPut(res);
  });

/** Conditional create guarded by `If-None-Match: *`: 412 or 409 maps to `NameExists`. */
export const putObjectIfNoneMatch = (
  config: S3Config,
  key: string,
  body: UploadBody,
  contentType: string,
  collisionMessage: string,
  metadata?: Readonly<Record<string, string>>,
): Effect.Effect<string, StoreFailure | NameExists, S3R> =>
  Effect.gen(function* () {
    const res = yield* sendPut(config, key, body, { contentType, ifNoneMatch: "*", metadata });
    if (res.status === 412 || res.status === 409) {
      discard(res);
      return yield* Effect.fail(nameExists(collisionMessage));
    }
    return yield* finishPut(res);
  });

/** Copies one object within the same bucket, guarded by `x-amz-copy-source-if-match`. */
export const copyObject = (
  config: S3Config,
  sourceKey: string,
  destKey: string,
  sourceIfMatch: string,
): Effect.Effect<{ readonly etag: string; readonly lastModified: string }, StoreFailure, S3R> =>
  Effect.gen(function* () {
    const copySource = `/${uriEncode(config.bucket, true)}/${uriEncode(sourceKey, false)}`;
    const signed = yield* signS3Request(config, {
      method: "PUT",
      key: destKey,
      headers: {
        "x-amz-copy-source": copySource,
        "x-amz-copy-source-if-match": sourceIfMatch,
      },
    });
    const res = yield* sendRequest(buildPutRequest(signed, new Uint8Array(0)));
    if (!res.ok) return yield* mapS3Failure(res);
    const xml = yield* readBoundedText(res, MAX_XML_BYTES);
    if (xml === undefined) return yield* Effect.fail(s3Unreachable());
    const parsed = parseCopyObjectResult(xml);
    if (parsed === undefined) return yield* Effect.fail(s3Unreachable());
    return parsed;
  });

export const deleteObject = (
  config: S3Config,
  key: string,
): Effect.Effect<void, StoreFailure, S3R> =>
  Effect.gen(function* () {
    const signed = yield* signS3Request(config, { method: "DELETE", key });
    const res = yield* sendRequest(
      new Request(signed.url, { method: "DELETE", headers: signed.headers }),
    );
    if (!res.ok && res.status !== 404) return yield* mapS3Failure(res);
    discard(res);
  });

export const listObjectsV2 = (
  config: S3Config,
  prefix: string,
  options: {
    readonly delimiter?: string;
    readonly maxKeys?: number;
    readonly continuationToken?: string;
    /** Lists only keys after this one; some stores ignore it. */
    readonly startAfter?: string;
  } = {},
): Effect.Effect<ListObjectsPage, StoreFailure, S3R> =>
  Effect.gen(function* () {
    const query: Array<readonly [string, string]> = [
      ["list-type", "2"],
      ["prefix", prefix],
      ["max-keys", String(options.maxKeys ?? 1000)],
    ];
    if (options.delimiter !== undefined) query.push(["delimiter", options.delimiter]);
    if (options.continuationToken !== undefined) {
      query.push(["continuation-token", options.continuationToken]);
    }
    if (options.startAfter !== undefined) query.push(["start-after", options.startAfter]);
    const signed = yield* signS3Request(config, { method: "GET", key: "", query });
    const res = yield* sendRequest(
      new Request(signed.url, { method: "GET", headers: signed.headers }),
    );
    if (!res.ok) return yield* mapS3Failure(res);
    const xml = yield* readBoundedText(res, MAX_XML_BYTES);
    if (xml === undefined) return yield* Effect.fail(s3Unreachable());
    const parsed = parseListBucketResult(xml);
    if (parsed === undefined) return yield* Effect.fail(s3Unreachable());
    return parsed;
  });

export const rateLimitedFromHeaders = (
  headers: Headers,
): Effect.Effect<never, RateLimited, ResponseSink> => rateLimited(retryAfterOf(headers), false);
