// Worker bindings parsed into the BFF configuration (port of Rust `Config::from_bindings`).
// Error messages name the binding and never echo its value.

import { parseAccessCodeHash, type ParsedAccessCodeHash } from "../domain/access-code.ts";
import { asciiLower } from "../domain/drive.ts";
import { hasControlChar } from "../domain/vault-paths.ts";

export interface GoogleUrls {
  readonly auth: string;
  readonly token: string;
  readonly revoke: string;
  readonly drive: string;
  readonly jwks: string;
}

export const productionGoogleUrls: GoogleUrls = {
  auth: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  revoke: "https://oauth2.googleapis.com/revoke",
  drive: "https://www.googleapis.com",
  jwks: "https://www.googleapis.com/oauth2/v3/certs",
};

/** One AES-256 cookie key and its version byte. */
export interface CookieKey {
  readonly version: number;
  readonly key: Uint8Array;
}

/** Supported storage backends selected by `VAULT_BACKEND`. */
export const VAULT_BACKENDS = ["drive", "s3"] as const;
export type VaultBackend = (typeof VAULT_BACKENDS)[number];

/** Sign-in mode selected by `AUTH_MODE` (only on `s3`; `drive` is always Google). */
export type AuthMode = "google" | "code";

/** Identity mode: Drive OAuth, Google OIDC, or the single-owner access code (#191). */
export type IdentityMode = "drive" | "oidc" | "code";

export const identityFor = (vaultBackend: VaultBackend, authMode: AuthMode): IdentityMode => {
  switch (vaultBackend) {
    case "drive":
      return "drive";
    case "s3":
      return authMode === "code" ? "code" : "oidc";
  }
};

/** The single-owner access code of `AUTH_MODE=code`. */
export interface AccessCodeConfig {
  readonly hash: ParsedAccessCodeHash;
  /** `OWNER_EMAIL` trimmed, case kept. */
  readonly ownerEmail: string;
  /** `ownerEmail` ASCII-lowercased: the epoch and state key. */
  readonly ownerKey: string;
}

/** S3-compatible object storage configuration, present when `vaultBackend === "s3"`. */
export interface S3Config {
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  /** Key prefix with outer slashes trimmed, or `""` when unprefixed. */
  readonly prefix: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly forcePathStyle: boolean;
}

export interface Config {
  readonly publicOrigin: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** Lowercased (ASCII) addresses, without the `*` wildcard. */
  readonly allowedEmails: ReadonlyArray<string>;
  /** `ALLOWED_EMAILS` lists `*`: any Google account may sign in. */
  readonly allowAllEmails: boolean;
  /** Sorted by ascending version; the last one seals. */
  readonly keys: ReadonlyArray<CookieKey>;
  readonly google: GoogleUrls;
  readonly vaultBackend: VaultBackend;
  readonly identity: IdentityMode;
  readonly authMode: AuthMode;
  /** Present when `authMode === "code"`. */
  readonly accessCode?: AccessCodeConfig;
  readonly s3?: S3Config;
}

export type ConfigResult =
  | { readonly ok: true; readonly config: Config }
  | { readonly ok: false; readonly error: string };

class BindingError {
  readonly message: string;
  constructor(message: string) {
    this.message = message;
  }
}

const requireNonEmpty = (get: (name: string) => string | undefined, name: string): string => {
  const trimmed = get(name)?.trim();
  if (trimmed === undefined || trimmed === "") throw new BindingError(`missing ${name}`);
  return trimmed;
};

const parseHex32 = (hex: string): Uint8Array | undefined => {
  if (hex.length !== 64) return undefined;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    const pair = hex.slice(i * 2, i * 2 + 2);
    // Rust `u8::from_str_radix` also accepts a leading `+`.
    if (!/^(\+[0-9a-fA-F]|[0-9a-fA-F]{2})$/.test(pair)) return undefined;
    out[i] = Number.parseInt(pair, 16);
  }
  return out;
};

const parseCookieKeys = (raw: string): Array<CookieKey> => {
  const invalid = () => new BindingError("invalid COOKIE_KEYS");
  const keys: Array<CookieKey> = [];
  for (const rawEntry of raw.split(",")) {
    const entry = rawEntry.trim();
    if (entry === "") continue;
    const colon = entry.indexOf(":");
    if (colon === -1) throw invalid();
    const versionText = entry.slice(0, colon).trim();
    if (!/^\+?[0-9]+$/.test(versionText)) throw invalid();
    const version = Number.parseInt(versionText, 10);
    if (version > 255) throw invalid();
    const key = parseHex32(entry.slice(colon + 1).trim());
    if (key === undefined || keys.some((k) => k.version === version)) throw invalid();
    keys.push({ version, key });
  }
  if (keys.length === 0) throw invalid();
  return keys.sort((a, b) => a.version - b.version);
};

const parseVaultBackend = (raw: string | undefined): VaultBackend => {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === "" || trimmed === "drive") return "drive";
  if (trimmed === "s3") return "s3";
  throw new BindingError("invalid VAULT_BACKEND");
};

/** `AUTH_MODE`, read only on `s3`; `code` on `drive` is invalid, anything else there is ignored. */
const parseAuthMode = (raw: string | undefined, vaultBackend: VaultBackend): AuthMode => {
  const trimmed = raw?.trim();
  if (vaultBackend === "drive") {
    if (trimmed === "code") throw new BindingError("invalid AUTH_MODE");
    return "google";
  }
  if (trimmed === undefined || trimmed === "" || trimmed === "google") return "google";
  if (trimmed === "code") return "code";
  throw new BindingError("invalid AUTH_MODE");
};

const parseAccessCodeConfig = (get: (name: string) => string | undefined): AccessCodeConfig => {
  const hash = parseAccessCodeHash(requireNonEmpty(get, "ACCESS_CODE_HASH"));
  if (hash === undefined) throw new BindingError("invalid ACCESS_CODE_HASH");
  const ownerEmail = requireNonEmpty(get, "OWNER_EMAIL");
  const at = ownerEmail.indexOf("@");
  if (
    /\s/.test(ownerEmail) ||
    hasControlChar(ownerEmail) ||
    at <= 0 ||
    at === ownerEmail.length - 1 ||
    ownerEmail.indexOf("@", at + 1) !== -1
  ) {
    throw new BindingError("invalid OWNER_EMAIL");
  }
  return { hash, ownerEmail, ownerKey: asciiLower(ownerEmail) };
};

interface GoogleIdentity {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly allowedEmails: ReadonlyArray<string>;
  readonly allowAllEmails: boolean;
}

const parseGoogleIdentity = (get: (name: string) => string | undefined): GoogleIdentity => {
  const entries = requireNonEmpty(get, "ALLOWED_EMAILS")
    .split(",")
    .map((e) => e.trim().replace(/[A-Z]/g, (c) => c.toLowerCase()))
    .filter((e) => e !== "");
  if (entries.length === 0) throw new BindingError("invalid ALLOWED_EMAILS");
  const allowAllEmails = entries.includes("*");
  const allowedEmails = entries.filter((e) => e !== "*");
  const clientId = requireNonEmpty(get, "GOOGLE_CLIENT_ID");
  const clientSecret = requireNonEmpty(get, "GOOGLE_CLIENT_SECRET");
  return { clientId, clientSecret, allowedEmails, allowAllEmails };
};

/** `AUTH_MODE=code` configures no Google client and allows no Google account. */
const NO_GOOGLE_IDENTITY: GoogleIdentity = {
  clientId: "",
  clientSecret: "",
  allowedEmails: [],
  allowAllEmails: false,
};

const parseS3Endpoint = (raw: string): string => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BindingError("invalid S3_ENDPOINT");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.hostname === "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new BindingError("invalid S3_ENDPOINT");
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path}`;
};

const parseS3Prefix = (raw: string | undefined): string => {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === "") return "";
  if (hasControlChar(trimmed)) throw new BindingError("invalid S3_PREFIX");
  const stripped = trimmed.replace(/^\/+|\/+$/g, "");
  if (stripped === "") return "";
  const segments = stripped.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    throw new BindingError("invalid S3_PREFIX");
  }
  return stripped;
};

const parseS3ForcePathStyle = (raw: string | undefined): boolean => {
  const trimmed = raw?.trim().toLowerCase();
  if (trimmed === undefined || trimmed === "" || trimmed === "0" || trimmed === "false") {
    return false;
  }
  if (trimmed === "1" || trimmed === "true") return true;
  throw new BindingError("invalid S3_FORCE_PATH_STYLE");
};

const parseS3Config = (get: (name: string) => string | undefined): S3Config => {
  const endpoint = parseS3Endpoint(requireNonEmpty(get, "S3_ENDPOINT"));
  const region = requireNonEmpty(get, "S3_REGION");
  if (/[\s]/.test(region) || hasControlChar(region)) throw new BindingError("invalid S3_REGION");
  const bucket = requireNonEmpty(get, "S3_BUCKET");
  if (/[/\\\s]/.test(bucket) || hasControlChar(bucket)) throw new BindingError("invalid S3_BUCKET");
  const accessKeyId = requireNonEmpty(get, "S3_ACCESS_KEY_ID");
  const secretAccessKey = requireNonEmpty(get, "S3_SECRET_ACCESS_KEY");
  const prefix = parseS3Prefix(get("S3_PREFIX"));
  const forcePathStyle = parseS3ForcePathStyle(get("S3_FORCE_PATH_STYLE"));
  return {
    endpoint,
    region,
    bucket,
    prefix,
    accessKeyId,
    secretAccessKey,
    forcePathStyle,
  };
};

export interface ParseConfigOptions {
  /** Whether a usable `STATE_DB` binding is present (required by `AUTH_MODE=code`). */
  readonly stateDbBound?: boolean;
}

export const parseConfig = (
  get: (name: string) => string | undefined,
  google: GoogleUrls = productionGoogleUrls,
  options: ParseConfigOptions = {},
): ConfigResult => {
  try {
    const publicOrigin = requireNonEmpty(get, "PUBLIC_ORIGIN");
    const vaultBackend = parseVaultBackend(get("VAULT_BACKEND"));
    const authMode = parseAuthMode(get("AUTH_MODE"), vaultBackend);
    const accessCode = authMode === "code" ? parseAccessCodeConfig(get) : undefined;
    const googleIdentity = authMode === "code" ? NO_GOOGLE_IDENTITY : parseGoogleIdentity(get);
    const keys = parseCookieKeys(requireNonEmpty(get, "COOKIE_KEYS"));
    const s3 = vaultBackend === "s3" ? parseS3Config(get) : undefined;
    if (authMode === "code" && options.stateDbBound !== true) {
      throw new BindingError("missing STATE_DB");
    }
    return {
      ok: true,
      config: {
        publicOrigin,
        ...googleIdentity,
        keys,
        google,
        vaultBackend,
        identity: identityFor(vaultBackend, authMode),
        authMode,
        ...(accessCode === undefined ? {} : { accessCode }),
        ...(s3 === undefined ? {} : { s3 }),
      },
    };
  } catch (e) {
    if (e instanceof BindingError) return { ok: false, error: e.message };
    throw e;
  }
};
