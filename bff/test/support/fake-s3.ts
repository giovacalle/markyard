// Stateful in-memory S3-compatible fake on the `Upstream` fetch seam.
// Records calls like `FakeGoogle`, verifies SigV4 Authorization headers, honours conditional
// write headers (`If-Match`, `If-None-Match`, `x-amz-copy-source-if-match`), paginates
// ListObjectsV2 responses, and refuses uploads missing `Content-Length` with 411.

import { hex, utf8 } from "../../src/domain/encoding.ts";

export interface FakeS3Object {
  readonly bytes: Uint8Array;
  readonly etag: string;
  readonly lastModified: string;
  readonly contentType: string;
  readonly metadata: Readonly<Record<string, string>>;
}

export interface RecordedS3Call {
  readonly method: string;
  readonly url: string;
  readonly bucket: string;
  readonly key: string;
  readonly headers: Headers;
  readonly body: Uint8Array;
  readonly text: string;
}

export interface FakeS3Options {
  readonly bucket?: string;
  readonly endpoint?: string;
  readonly forcePathStyle?: boolean;
  /** Cap ListObjectsV2 page size to exercise continuation-token pagination. */
  readonly maxKeysCap?: number;
  /** Omit `<ETag>` from ListObjectsV2 entries to test the fallback source-HEAD budget. */
  readonly omitListEtag?: boolean;
  /** How conditional write headers are handled (`enforce` by default). */
  readonly conditional?: "enforce" | "ignore" | "reject501";
  /** Drops user metadata on keys ending in `/`, like SeaweedFS (#239). */
  readonly dropMarkerMetadata?: boolean;
  /**
   * Weakens read ETags like Cloudflare R2 reached through Node's `fetch` (#161): GET and HEAD
   * answers for objects over 100 bytes carry `W/"…"` because R2 gzips them for the
   * `Accept-Encoding: gzip` that Node sends by default. `unless-identity` keeps the strong ETag
   * for requests that send `Accept-Encoding: identity`; `always` models a hop that compresses
   * anyway. Conditional headers still compare strongly, so a weak tag never matches.
   */
  readonly weakReadEtags?: "unless-identity" | "always";
  /** Override status for the next matching request (for error mapping tests). */
  readonly failNext?: {
    readonly status: number;
    readonly body?: string;
    readonly headers?: Record<string, string>;
  };
}

const xmlEscape = (text: string): string =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

const xmlError = (
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): Response =>
  new Response(
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${xmlEscape(code)}</Code><Message>${xmlEscape(message)}</Message></Error>`,
    { status, headers: { "content-type": "application/xml", ...headers } },
  );

const computeEtag = async (bytes: Uint8Array): Promise<string> => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  return `"${hex(digest.slice(0, 16))}"`;
};

const decodePathSegments = (raw: string): string =>
  raw
    .split("/")
    .map((segment) => decodeURIComponent(segment))
    .join("/");

export class FakeS3 {
  readonly calls: Array<RecordedS3Call> = [];
  readonly objects = new Map<string, FakeS3Object>();
  readonly bucket: string;
  readonly endpointHost: string;
  readonly forcePathStyle: boolean;
  readonly maxKeysCap: number;
  readonly omitListEtag: boolean;
  readonly dropMarkerMetadata: boolean;
  /** Set on a store that lists from the start whatever `start-after` says. */
  ignoreStartAfter = false;
  readonly weakReadEtags: "unless-identity" | "always" | undefined;
  conditional: "enforce" | "ignore" | "reject501";
  failNext:
    | { readonly status: number; readonly body?: string; readonly headers?: Record<string, string> }
    | undefined;
  /** One-shot failure triggered on the next call matching `method` and `key`. */
  failOnceOn:
    | {
        readonly method: string;
        readonly key: string;
        readonly status: number;
        readonly body?: string;
        readonly headers?: Record<string, string>;
      }
    | undefined;
  private tick = 0;

  constructor(options: FakeS3Options = {}) {
    this.bucket = options.bucket ?? "notes-bucket";
    this.endpointHost = new URL(options.endpoint ?? "https://s3.fake.test").host;
    this.forcePathStyle = options.forcePathStyle ?? true;
    this.maxKeysCap = options.maxKeysCap ?? 1000;
    this.omitListEtag = options.omitListEtag ?? false;
    this.dropMarkerMetadata = options.dropMarkerMetadata ?? false;
    this.weakReadEtags = options.weakReadEtags;
    this.conditional = options.conditional ?? "enforce";
    this.failNext = options.failNext;
  }

  /** Seeds an object directly into the bucket without recording a call. */
  async seed(
    key: string,
    content: string | Uint8Array = "",
    options: {
      readonly etag?: string;
      readonly lastModified?: string;
      readonly contentType?: string;
      readonly metadata?: Readonly<Record<string, string>>;
    } = {},
  ): Promise<FakeS3Object> {
    const bytes = typeof content === "string" ? utf8(content) : content.slice();
    const metadata: Record<string, string> = {};
    if (options.metadata !== undefined) {
      for (const [k, v] of Object.entries(options.metadata)) {
        metadata[k.toLowerCase()] = v;
      }
    }
    const obj: FakeS3Object = {
      bytes,
      etag: options.etag ?? (await computeEtag(bytes)),
      lastModified: options.lastModified ?? this.nextTimestamp(),
      contentType: options.contentType ?? "application/octet-stream",
      metadata,
    };
    this.objects.set(key, obj);
    return obj;
  }

  private nextTimestamp(): string {
    const ms = Date.UTC(2026, 10, 20, 10, 0, this.tick++);
    return new Date(ms).toISOString();
  }

  private parseTarget(url: URL): { readonly bucket: string; readonly key: string } | undefined {
    const rawPath = url.pathname.replace(/^\/+/, "");
    if (this.forcePathStyle) {
      if (url.host !== this.endpointHost) return undefined;
      const slash = rawPath.indexOf("/");
      if (slash === -1) {
        return rawPath === "" ? undefined : { bucket: decodeURIComponent(rawPath), key: "" };
      }
      const bucket = decodeURIComponent(rawPath.slice(0, slash));
      const key = decodePathSegments(rawPath.slice(slash + 1));
      return { bucket, key };
    }
    const suffix = `.${this.endpointHost}`;
    if (!url.host.endsWith(suffix)) return undefined;
    const bucket = url.host.slice(0, url.host.length - suffix.length);
    if (bucket === "") return undefined;
    return { bucket, key: rawPath === "" ? "" : decodePathSegments(rawPath) };
  }

  readonly fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const target = this.parseTarget(url);
    const body = new Uint8Array(await request.arrayBuffer());
    const call: RecordedS3Call = {
      method: request.method,
      url: request.url,
      bucket: target?.bucket ?? "",
      key: target?.key ?? "",
      headers: request.headers,
      body,
      text: new TextDecoder().decode(body),
    };
    this.calls.push(call);

    if (this.failNext !== undefined) {
      const { status, body: failBody, headers } = this.failNext;
      this.failNext = undefined;
      return new Response(failBody ?? "", { status, headers });
    }

    if (
      this.failOnceOn !== undefined &&
      request.method === this.failOnceOn.method &&
      target?.key === this.failOnceOn.key
    ) {
      const { status, body: failBody, headers } = this.failOnceOn;
      this.failOnceOn = undefined;
      return new Response(failBody ?? "", { status, headers });
    }

    const auth = request.headers.get("authorization") ?? "";
    if (
      !auth.startsWith("AWS4-HMAC-SHA256 ") ||
      !auth.includes("Credential=") ||
      !auth.includes("SignedHeaders=") ||
      !auth.includes("Signature=") ||
      request.headers.get("x-amz-date") === null ||
      request.headers.get("x-amz-content-sha256") === null
    ) {
      return xmlError(403, "AccessDenied", "Missing or malformed SigV4 Authorization header");
    }

    if (target === undefined || target.bucket !== this.bucket) {
      return xmlError(404, "NoSuchBucket", "Bucket not found");
    }

    if (request.method === "GET" && url.searchParams.get("list-type") === "2") {
      return this.handleList(url);
    }

    switch (request.method) {
      case "HEAD":
        return this.handleHead(target.key, request.headers);
      case "GET":
        return this.handleGet(target.key, request.headers);
      case "PUT":
        return request.headers.has("x-amz-copy-source")
          ? this.handleCopy(target.key, request.headers)
          : this.handlePut(target.key, request.headers, body);
      case "DELETE":
        this.objects.delete(target.key);
        return new Response(null, { status: 204 });
      default:
        return xmlError(405, "MethodNotAllowed", `Unsupported method ${request.method}`);
    }
  };

  private metadataHeaders(metadata: Readonly<Record<string, string>>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(metadata)) {
      out[`x-amz-meta-${k}`] = v;
    }
    return out;
  }

  private readEtag(obj: FakeS3Object, headers: Headers): string {
    const compressed =
      obj.bytes.byteLength > 100 &&
      (this.weakReadEtags === "always" ||
        (this.weakReadEtags === "unless-identity" &&
          headers.get("accept-encoding")?.trim().toLowerCase() !== "identity"));
    return compressed ? `W/${obj.etag}` : obj.etag;
  }

  private handleHead(key: string, headers: Headers): Response {
    const obj = this.objects.get(key);
    if (obj === undefined) return new Response(null, { status: 404 });
    return new Response(null, {
      status: 200,
      headers: {
        etag: this.readEtag(obj, headers),
        "content-length": String(obj.bytes.byteLength),
        "last-modified": new Date(obj.lastModified).toUTCString(),
        "content-type": obj.contentType,
        ...this.metadataHeaders(obj.metadata),
      },
    });
  }

  private handleGet(key: string, headers: Headers): Response {
    const obj = this.objects.get(key);
    if (obj === undefined) return xmlError(404, "NoSuchKey", "The specified key does not exist.");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (obj.bytes.byteLength > 0) controller.enqueue(obj.bytes.slice());
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        etag: this.readEtag(obj, headers),
        "content-length": String(obj.bytes.byteLength),
        "last-modified": new Date(obj.lastModified).toUTCString(),
        "content-type": obj.contentType,
        ...this.metadataHeaders(obj.metadata),
      },
    });
  }

  private async handlePut(key: string, headers: Headers, body: Uint8Array): Promise<Response> {
    const contentLength = headers.get("content-length");
    if (contentLength === null || !/^[0-9]+$/.test(contentLength.trim())) {
      return xmlError(
        411,
        "MissingContentLength",
        "You must provide the Content-Length HTTP header.",
      );
    }
    if (Number(contentLength) !== body.byteLength) {
      return xmlError(400, "BadDigest", "Content-Length does not match body length.");
    }

    const ifMatch = headers.get("if-match");
    const ifNoneMatch = headers.get("if-none-match");
    const hasCondition = ifMatch !== null || ifNoneMatch !== null;

    if (hasCondition && this.conditional === "reject501") {
      return xmlError(501, "NotImplemented", "Conditional writes are not implemented.");
    }

    if (hasCondition && this.conditional === "enforce") {
      const existing = this.objects.get(key);
      if (ifNoneMatch === "*" && existing !== undefined) {
        return xmlError(
          412,
          "PreconditionFailed",
          "At least one of the pre-conditions you specified did not hold.",
        );
      }
      if (ifMatch !== null) {
        if (existing === undefined || existing.etag !== ifMatch) {
          return xmlError(
            412,
            "PreconditionFailed",
            "At least one of the pre-conditions you specified did not hold.",
          );
        }
      }
    }

    const metadata: Record<string, string> = {};
    headers.forEach((value, name) => {
      const lower = name.toLowerCase();
      if (lower.startsWith("x-amz-meta-") && !(this.dropMarkerMetadata && key.endsWith("/"))) {
        metadata[lower.slice("x-amz-meta-".length)] = value;
      }
    });
    const etag = await computeEtag(body);
    this.objects.set(key, {
      bytes: body.slice(),
      etag,
      lastModified: this.nextTimestamp(),
      contentType: headers.get("content-type") ?? "application/octet-stream",
      metadata,
    });
    return new Response(null, { status: 200, headers: { etag } });
  }

  private async handleCopy(destKey: string, headers: Headers): Promise<Response> {
    const rawSource = headers.get("x-amz-copy-source") ?? "";
    const trimmed = rawSource.startsWith("/") ? rawSource.slice(1) : rawSource;
    const slash = trimmed.indexOf("/");
    if (slash === -1) return xmlError(400, "InvalidArgument", "Malformed x-amz-copy-source");
    const srcBucket = decodeURIComponent(trimmed.slice(0, slash));
    const srcKey = decodePathSegments(trimmed.slice(slash + 1));
    if (srcBucket !== this.bucket) return xmlError(404, "NoSuchBucket", "Source bucket not found");

    const source = this.objects.get(srcKey);
    if (source === undefined) return xmlError(404, "NoSuchKey", "Source key does not exist");

    const sourceIfMatch = headers.get("x-amz-copy-source-if-match");
    if (sourceIfMatch !== null) {
      if (this.conditional === "reject501") {
        return xmlError(501, "NotImplemented", "Conditional copy is not implemented.");
      }
      if (this.conditional === "enforce" && source.etag !== sourceIfMatch) {
        return xmlError(412, "PreconditionFailed", "Copy source ETag did not match.");
      }
    }

    const lastModified = this.nextTimestamp();
    const copied: FakeS3Object = {
      bytes: source.bytes.slice(),
      etag: source.etag,
      lastModified,
      contentType: source.contentType,
      metadata: { ...source.metadata },
    };
    this.objects.set(destKey, copied);
    const body =
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<CopyObjectResult><LastModified>${xmlEscape(lastModified)}</LastModified>` +
      `<ETag>${xmlEscape(copied.etag)}</ETag></CopyObjectResult>`;
    return new Response(body, { status: 200, headers: { "content-type": "application/xml" } });
  }

  private handleList(url: URL): Response {
    const prefix = url.searchParams.get("prefix") ?? "";
    const delimiter = url.searchParams.get("delimiter") ?? "";
    const requestedMax = Number(url.searchParams.get("max-keys") ?? "1000");
    const maxKeys = Math.max(
      1,
      Math.min(Number.isFinite(requestedMax) ? requestedMax : 1000, this.maxKeysCap),
    );
    const token = url.searchParams.get("continuation-token");
    const offset = token === null ? 0 : Number(token);

    type Entry =
      | {
          readonly kind: "content";
          readonly sortKey: string;
          readonly key: string;
          readonly obj: FakeS3Object;
        }
      | { readonly kind: "prefix"; readonly sortKey: string; readonly prefix: string };

    const entries: Array<Entry> = [];
    const seenPrefixes = new Set<string>();
    const keys = [...this.objects.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const startAfter = url.searchParams.get("start-after");
    for (const key of keys) {
      if (!key.startsWith(prefix)) continue;
      if (startAfter !== null && !this.ignoreStartAfter && key <= startAfter) continue;
      const rest = key.slice(prefix.length);
      if (delimiter !== "") {
        const delimIdx = rest.indexOf(delimiter);
        if (delimIdx !== -1) {
          const common = prefix + rest.slice(0, delimIdx + delimiter.length);
          if (!seenPrefixes.has(common)) {
            seenPrefixes.add(common);
            entries.push({ kind: "prefix", sortKey: common, prefix: common });
          }
          continue;
        }
      }
      entries.push({ kind: "content", sortKey: key, key, obj: this.objects.get(key)! });
    }

    entries.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
    const page = entries.slice(offset, offset + maxKeys);
    const isTruncated = offset + maxKeys < entries.length;
    const nextToken = isTruncated ? String(offset + maxKeys) : undefined;

    const contentsXml = page
      .filter((e): e is Extract<Entry, { kind: "content" }> => e.kind === "content")
      .map(
        ({ key, obj }) =>
          `<Contents><Key>${xmlEscape(key)}</Key><LastModified>${xmlEscape(obj.lastModified)}</LastModified>${this.omitListEtag ? "" : `<ETag>${xmlEscape(obj.etag)}</ETag>`}<Size>${obj.bytes.byteLength}</Size></Contents>`,
      )
      .join("");
    const prefixesXml = page
      .filter((e): e is Extract<Entry, { kind: "prefix" }> => e.kind === "prefix")
      .map(({ prefix: p }) => `<CommonPrefixes><Prefix>${xmlEscape(p)}</Prefix></CommonPrefixes>`)
      .join("");

    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
      `<Name>${xmlEscape(this.bucket)}</Name>` +
      `<Prefix>${xmlEscape(prefix)}</Prefix>` +
      `<KeyCount>${page.length}</KeyCount>` +
      `<MaxKeys>${maxKeys}</MaxKeys>` +
      `<IsTruncated>${isTruncated ? "true" : "false"}</IsTruncated>` +
      (nextToken === undefined
        ? ""
        : `<NextContinuationToken>${xmlEscape(nextToken)}</NextContinuationToken>`) +
      contentsXml +
      prefixesXml +
      `</ListBucketResult>`;
    return new Response(xml, { status: 200, headers: { "content-type": "application/xml" } });
  }
}
