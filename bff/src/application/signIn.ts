// What the Drive, OIDC and access-code sign-in flows share.

import * as Effect from "effect/Effect";

import { utf8 } from "../domain/encoding.ts";

/** The cookie-sealing nonce: the part of `Entropy.random64` that `state` and PKCE leave unused. */
export const nonceOf = (random: Uint8Array): Uint8Array => random.slice(48, 60);

export const sha256 = (text: string): Effect.Effect<Uint8Array> =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", utf8(text) as BufferSource)).pipe(
    Effect.map((digest) => new Uint8Array(digest)),
  );

export interface LoginRedirect {
  readonly location: string;
  /** The full `Set-Cookie` value of the sealed sign-in state. */
  readonly stateCookie: string;
}

export type CallbackOutcome =
  | { readonly _tag: "SignedIn"; readonly sessionCookie: string }
  | { readonly _tag: "Failed"; readonly status: 400 | 502; readonly message: string }
  | { readonly _tag: "NotAllowed" };

export const INVALID_REQUEST = {
  _tag: "Failed",
  status: 400,
  message: "The sign-in request was not valid. Try again.",
} as const;

export const GOOGLE_FAILED = {
  _tag: "Failed",
  status: 502,
  message: "Google did not complete the sign-in. Try again.",
} as const;
