// Google OpenID Connect ID token verification: RS256 signature verification against Google's
// JWKS (fetched via `Upstream` and cached per isolate) plus `iss`, `aud`, `exp`, `nonce`, and
// `email_verified` checks (#114).

import * as Effect from "effect/Effect";

import { decodeBase64UrlNoPad, utf8 } from "../domain/encoding.ts";
import { normalizeName, parseJson } from "../domain/session.ts";
import { AppConfig, Entropy, OidcCache, type Upstream } from "./ports.ts";
import { sendBuffered } from "./upstream.ts";

/** How long a fetched Google JWKS key set is reused per isolate before refreshing. */
export const JWKS_CACHE_SECONDS = 3600;

const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export type IdTokenVerification =
  | { readonly _tag: "Verified"; readonly email: string; readonly name: string | undefined }
  | { readonly _tag: "Unverified" }
  | { readonly _tag: "Invalid" };

const isRecord = (u: unknown): u is Record<string, unknown> =>
  typeof u === "object" && u !== null && !Array.isArray(u);

const decodeJwtJsonPart = (part: string): Record<string, unknown> | undefined => {
  const bytes = decodeBase64UrlNoPad(part);
  if (bytes === undefined) return undefined;
  try {
    const parsed = parseJson(UTF8_DECODER.decode(bytes));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

const importJwks = (json: unknown): Effect.Effect<ReadonlyMap<string, CryptoKey> | undefined> =>
  Effect.promise(async () => {
    if (!isRecord(json) || !Array.isArray(json["keys"])) return undefined;
    const keys = new Map<string, CryptoKey>();
    for (const entry of json["keys"]) {
      if (!isRecord(entry)) continue;
      const { kty, kid, n, e, use, alg } = entry;
      if (kty !== "RSA" || typeof kid !== "string" || kid === "") continue;
      if (typeof n !== "string" || typeof e !== "string") continue;
      if (use !== undefined && use !== "sig") continue;
      if (alg !== undefined && alg !== "RS256") continue;
      try {
        const imported = await crypto.subtle.importKey(
          "jwk",
          { kty: "RSA", n, e, alg: "RS256", ext: true },
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"],
        );
        keys.set(kid, imported);
      } catch {
        // Ignore individual malformed keys; a matching valid key may still verify the token.
      }
    }
    return keys.size > 0 ? keys : undefined;
  });

const fetchJwks = (
  now: number,
): Effect.Effect<
  ReadonlyMap<string, CryptoKey> | undefined,
  never,
  AppConfig | Upstream | OidcCache
> =>
  Effect.gen(function* () {
    const config = yield* AppConfig;
    const answer = yield* Effect.option(sendBuffered(new Request(config.google.jwks)));
    if (answer._tag === "None" || !answer.value.ok) return undefined;
    const keys = yield* importJwks(answer.value.json);
    if (keys === undefined) return undefined;
    (yield* OidcCache).setJwks({ keys, fetchedAt: now });
    return keys;
  });

const lookupSigningKey = (
  kid: string,
  now: number,
): Effect.Effect<CryptoKey | undefined, never, AppConfig | Upstream | OidcCache> =>
  Effect.gen(function* () {
    const cache = yield* OidcCache;
    const cached = cache.getJwks();
    const fresh =
      cached !== undefined &&
      now >= cached.fetchedAt &&
      now - cached.fetchedAt < JWKS_CACHE_SECONDS;
    if (fresh) {
      const hit = cached.keys.get(kid);
      if (hit !== undefined) return hit;
      // Unknown `kid` against a cached set: refetch once in case Google rotated signing keys.
      const refetched = yield* fetchJwks(now);
      return refetched?.get(kid);
    }
    const fetched = yield* fetchJwks(now);
    return fetched?.get(kid);
  });

/** Verifies a Google OIDC `id_token` JWT and returns its verified account identity. */
export const verifyIdToken = (
  token: string,
  expectedNonce: string,
): Effect.Effect<IdTokenVerification, never, AppConfig | Entropy | Upstream | OidcCache> =>
  Effect.gen(function* () {
    const parts = token.split(".");
    if (parts.length !== 3) return { _tag: "Invalid" } as const;
    const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];

    const header = decodeJwtJsonPart(headerPart);
    const payload = decodeJwtJsonPart(payloadPart);
    const signature = decodeBase64UrlNoPad(signaturePart);
    if (
      header === undefined ||
      payload === undefined ||
      signature === undefined ||
      signature.length === 0
    )
      return { _tag: "Invalid" } as const;
    if (header["alg"] !== "RS256" || typeof header["kid"] !== "string" || header["kid"] === "")
      return { _tag: "Invalid" } as const;

    const now = yield* (yield* Entropy).nowSeconds;
    const key = yield* lookupSigningKey(header["kid"], now);
    if (key === undefined) return { _tag: "Invalid" } as const;

    const validSig = yield* Effect.tryPromise(() =>
      crypto.subtle.verify(
        { name: "RSASSA-PKCS1-v1_5" },
        key,
        signature as BufferSource,
        utf8(`${headerPart}.${payloadPart}`) as BufferSource,
      ),
    ).pipe(Effect.orElseSucceed(() => false));
    if (!validSig) return { _tag: "Invalid" } as const;

    const config = yield* AppConfig;
    const iss = payload["iss"];
    const aud = payload["aud"];
    const exp = payload["exp"];
    const nonce = payload["nonce"];
    const rawEmail = payload["email"];
    if (
      typeof iss !== "string" ||
      !GOOGLE_ISSUERS.has(iss) ||
      aud !== config.clientId ||
      typeof exp !== "number" ||
      !Number.isFinite(exp) ||
      exp <= now ||
      nonce !== expectedNonce ||
      typeof rawEmail !== "string" ||
      rawEmail.trim() === ""
    ) {
      return { _tag: "Invalid" } as const;
    }

    if (payload["email_verified"] !== true) return { _tag: "Unverified" } as const;

    return {
      _tag: "Verified",
      email: rawEmail.trim(),
      name: normalizeName(payload["name"]),
    } as const;
  });
