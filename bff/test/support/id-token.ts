// Test helper for Google OpenID Connect ID tokens: generates RSA keypairs via WebCrypto,
// exports their public JWKs, and signs RS256 JWTs for route tests.

import { base64UrlNoPad, utf8 } from "../../src/domain/encoding.ts";

export interface PublicJwk {
  readonly kty: "RSA";
  readonly use: "sig";
  readonly alg: "RS256";
  readonly kid: string;
  readonly n: string;
  readonly e: string;
}

export interface SigningKey {
  readonly kid: string;
  readonly privateKey: CryptoKey;
  readonly publicJwk: PublicJwk;
}

export const generateSigningKey = async (kid = "key-1"): Promise<SigningKey> => {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
  if (typeof exported.n !== "string" || typeof exported.e !== "string") {
    throw new Error("expected RSA public JWK");
  }
  return {
    kid,
    privateKey: pair.privateKey,
    publicJwk: {
      kty: "RSA",
      use: "sig",
      alg: "RS256",
      kid,
      n: exported.n,
      e: exported.e,
    },
  };
};

export const jwksOf = (
  ...keys: ReadonlyArray<SigningKey>
): { readonly keys: ReadonlyArray<PublicJwk> } => ({
  keys: keys.map((k) => k.publicJwk),
});

export const signIdToken = async (
  key: SigningKey,
  claims: Readonly<Record<string, unknown>>,
  headerOverrides: Readonly<Record<string, unknown>> = {},
): Promise<string> => {
  const header = base64UrlNoPad(
    utf8(JSON.stringify({ alg: "RS256", typ: "JWT", kid: key.kid, ...headerOverrides })),
  );
  const payload = base64UrlNoPad(utf8(JSON.stringify(claims)));
  const signingInput = `${header}.${payload}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "RSASSA-PKCS1-v1_5" },
      key.privateKey,
      utf8(signingInput) as BufferSource,
    ),
  );
  return `${signingInput}.${base64UrlNoPad(sig)}`;
};
