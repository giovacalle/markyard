// Port of the Rust `core/src/config.rs` tests.

import { describe, expect, it } from "vite-plus/test";

import { parseConfig, productionGoogleUrls } from "../src/application/config.ts";
import { FakeD1 } from "./support/fake-d1.ts";
import { codeEnv, s3Env, testEnv, TEST_ACCESS_CODE_HASH } from "./support/harness.ts";
import { get, send } from "./support/harness.ts";

const validBinding = (name: string): string | undefined =>
  ({
    PUBLIC_ORIGIN: "https://notes.example.com",
    ALLOWED_EMAILS: "  Owner@Example.COM , SECOND@Example.COM ",
    GOOGLE_CLIENT_ID: "cid-123",
    GOOGLE_CLIENT_SECRET: "super-secret-value-xyz",
    COOKIE_KEYS: `2:${"ab".repeat(32)}, 1:${"01".repeat(32)}`,
  })[name];

const errorOf = (
  get: (name: string) => string | undefined,
  options: { readonly stateDbBound?: boolean } = {},
): string => {
  const result = parseConfig(get, productionGoogleUrls, options);
  if (result.ok) throw new Error("expected an error");
  return result.error;
};

describe("config", () => {
  it("from_bindings_parses_keys_sorted_and_lowercases_emails", () => {
    const result = parseConfig(validBinding);
    if (!result.ok) throw new Error(result.error);
    const cfg = result.config;
    expect(cfg.publicOrigin).toBe("https://notes.example.com");
    expect(cfg.clientId).toBe("cid-123");
    expect(cfg.clientSecret).toBe("super-secret-value-xyz");
    expect(cfg.allowedEmails).toEqual(["owner@example.com", "second@example.com"]);
    expect(cfg.allowAllEmails).toBe(false);
    expect(cfg.keys).toEqual([
      { version: 1, key: new Uint8Array(32).fill(0x01) },
      { version: 2, key: new Uint8Array(32).fill(0xab) },
    ]);
    expect(cfg.google).toEqual(productionGoogleUrls);
  });

  it("missing_or_invalid_binding_is_error_naming_it_without_value", () => {
    for (const missing of [
      "PUBLIC_ORIGIN",
      "ALLOWED_EMAILS",
      "GOOGLE_CLIENT_ID",
      "GOOGLE_CLIENT_SECRET",
      "COOKIE_KEYS",
    ]) {
      const err = errorOf((name) => (name === missing ? undefined : validBinding(name)));
      expect(err, missing).toContain(missing);
      expect(err).not.toContain("super-secret-value-xyz");
    }

    expect(errorOf((name) => (name === "ALLOWED_EMAILS" ? " ,  " : validBinding(name)))).toContain(
      "ALLOWED_EMAILS",
    );

    const badKeySecret = "not-valid-hex-secret-material";
    const badKeyErr = errorOf((name) =>
      name === "COOKIE_KEYS" ? `1:${badKeySecret}` : validBinding(name),
    );
    expect(badKeyErr).toContain("COOKIE_KEYS");
    expect(badKeyErr).not.toContain(badKeySecret);
  });

  it("ignores_legacy_root_folder_id_binding", () => {
    const result = parseConfig((name) =>
      name === "ROOT_FOLDER_ID" ? "legacy-root-id" : validBinding(name),
    );
    if (!result.ok) throw new Error(result.error);
    expect("rootFolderId" in result.config).toBe(false);
  });

  it("allowed_emails_wildcard_allows_any_account", () => {
    const parse = (raw: string) => {
      const result = parseConfig((name) => (name === "ALLOWED_EMAILS" ? raw : validBinding(name)));
      if (!result.ok) throw new Error(result.error);
      return result.config;
    };
    expect(parse("*")).toMatchObject({ allowAllEmails: true, allowedEmails: [] });
    expect(parse(" Owner@Example.COM , * ")).toMatchObject({
      allowAllEmails: true,
      allowedEmails: ["owner@example.com"],
    });
    expect(parse("a@example.com,b@example.com")).toMatchObject({
      allowAllEmails: false,
      allowedEmails: ["a@example.com", "b@example.com"],
    });
  });

  // Not in Rust (it tested `misconfigured` alone): the Worker answers it for a bad binding.
  it("worker_with_missing_binding_answers_misconfigured", async () => {
    const res = await send(get("/api/health"), { env: testEnv({ COOKIE_KEYS: undefined }) });
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.text()).toBe("Server misconfigured: missing COOKIE_KEYS");
  });
});

const S3_BINDINGS: Readonly<Record<string, string>> = {
  VAULT_BACKEND: "s3",
  S3_ENDPOINT: "https://s3.example.com",
  S3_REGION: "us-east-1",
  S3_BUCKET: "notes",
  S3_ACCESS_KEY_ID: "AKIAEXAMPLE",
  S3_SECRET_ACCESS_KEY: "s3-secret-value",
};

/** `validBinding` with overrides; an `undefined` override removes the binding. */
const bindings =
  (overrides: Readonly<Record<string, string | undefined>>) =>
  (name: string): string | undefined =>
    name in overrides ? overrides[name] : validBinding(name);

const CODE_BINDINGS: Readonly<Record<string, string | undefined>> = {
  ...S3_BINDINGS,
  AUTH_MODE: "code",
  ACCESS_CODE_HASH: TEST_ACCESS_CODE_HASH,
  OWNER_EMAIL: "  Owner@Example.com ",
  GOOGLE_CLIENT_ID: undefined,
  GOOGLE_CLIENT_SECRET: undefined,
  ALLOWED_EMAILS: undefined,
};

const parseOk = (
  get: (name: string) => string | undefined,
  options: { readonly stateDbBound?: boolean } = {},
) => {
  const result = parseConfig(get, productionGoogleUrls, options);
  if (!result.ok) throw new Error(result.error);
  return result.config;
};

describe("config AUTH_MODE", () => {
  it("drive without AUTH_MODE or with AUTH_MODE=google is google mode", () => {
    for (const authMode of [undefined, "", " google ", "google"]) {
      const cfg = parseOk(bindings({ AUTH_MODE: authMode }));
      expect(cfg.authMode, String(authMode)).toBe("google");
      expect(cfg.vaultBackend).toBe("drive");
      expect(cfg.accessCode).toBeUndefined();
    }
  });

  it("drive with AUTH_MODE=code is invalid, explicit or default backend", () => {
    expect(errorOf(bindings({ AUTH_MODE: "code" }), { stateDbBound: true })).toBe(
      "invalid AUTH_MODE",
    );
    expect(
      errorOf(bindings({ AUTH_MODE: "code", VAULT_BACKEND: "drive" }), { stateDbBound: true }),
    ).toBe("invalid AUTH_MODE");
  });

  it("an unknown AUTH_MODE is invalid on s3", () => {
    expect(errorOf(bindings({ ...S3_BINDINGS, AUTH_MODE: "bogus" }))).toBe("invalid AUTH_MODE");
  });

  it("s3 with blank or google AUTH_MODE still requires every Google variable", () => {
    for (const authMode of [undefined, "", "google"]) {
      const cfg = parseOk(bindings({ ...S3_BINDINGS, AUTH_MODE: authMode }));
      expect(cfg.authMode).toBe("google");
      expect(cfg.clientId).toBe("cid-123");
      expect(cfg.accessCode).toBeUndefined();
      for (const missing of ["ALLOWED_EMAILS", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"]) {
        expect(
          errorOf(bindings({ ...S3_BINDINGS, AUTH_MODE: authMode, [missing]: undefined })),
        ).toBe(`missing ${missing}`);
      }
    }
  });

  it("s3 + AUTH_MODE=code parses without Google variables", () => {
    const cfg = parseOk(bindings(CODE_BINDINGS), { stateDbBound: true });
    expect(cfg.authMode).toBe("code");
    expect(cfg.vaultBackend).toBe("s3");
    expect(cfg.clientId).toBe("");
    expect(cfg.clientSecret).toBe("");
    expect(cfg.allowedEmails).toEqual([]);
    expect(cfg.allowAllEmails).toBe(false);
    expect(cfg.accessCode?.ownerEmail).toBe("Owner@Example.com");
    expect(cfg.accessCode?.ownerKey).toBe("owner@example.com");
    expect(cfg.accessCode?.hash.iterations).toBe(1000);
  });

  it("s3 + AUTH_MODE=code names each missing variable", () => {
    for (const missing of ["ACCESS_CODE_HASH", "OWNER_EMAIL", "COOKIE_KEYS"]) {
      expect(
        errorOf(bindings({ ...CODE_BINDINGS, [missing]: undefined }), { stateDbBound: true }),
        missing,
      ).toBe(`missing ${missing}`);
      expect(
        errorOf(bindings({ ...CODE_BINDINGS, [missing]: "   " }), { stateDbBound: true }),
        missing,
      ).toBe(`missing ${missing}`);
    }
    expect(errorOf(bindings(CODE_BINDINGS))).toBe("missing STATE_DB");
    expect(errorOf(bindings(CODE_BINDINGS), { stateDbBound: false })).toBe("missing STATE_DB");
  });

  it("s3 + AUTH_MODE=code rejects a malformed ACCESS_CODE_HASH without echoing it", () => {
    const salt = "AAECAwQFBgcICQoLDA0ODw==";
    const hash = "AhaeZ02AwPxykuhhDI8XvhQN8GKvmqM+qF6qvs/98I0=";
    for (const bad of [
      `pbkdf2-sha512$1000$${salt}$${hash}`,
      `scrypt$1000$${salt}$${hash}`,
      `pbkdf2-sha256$1.5$${salt}$${hash}`,
      `pbkdf2-sha256$abc$${salt}$${hash}`,
      `pbkdf2-sha256$0$${salt}$${hash}`,
      `pbkdf2-sha256$100001$${salt}$${hash}`,
      `pbkdf2-sha256$1000$not*base64$${hash}`,
      `pbkdf2-sha256$1000$$${hash}`,
      `pbkdf2-sha256$1000$${salt}$%%%%`,
      `pbkdf2-sha256$1000$${salt}$AAECAwQFBgcICQoLDA0ODw==`,
      `pbkdf2-sha256$1000$${salt}`,
      `pbkdf2-sha256$1000$${salt}$${hash}$extra`,
    ]) {
      const err = errorOf(bindings({ ...CODE_BINDINGS, ACCESS_CODE_HASH: bad }), {
        stateDbBound: true,
      });
      expect(err, bad).toBe("invalid ACCESS_CODE_HASH");
    }
  });

  it("s3 + AUTH_MODE=code rejects an invalid OWNER_EMAIL", () => {
    for (const bad of ["owner", "a@b@c", "own er@example.com", "owner@exa\u0001mple.com", "@"]) {
      expect(
        errorOf(bindings({ ...CODE_BINDINGS, OWNER_EMAIL: bad }), { stateDbBound: true }),
        bad,
      ).toBe("invalid OWNER_EMAIL");
    }
  });

  it("worker in code mode without STATE_DB answers misconfigured, with it answers 200", async () => {
    const missing = await send(get("/api/health"), { env: codeEnv() });
    expect(missing.status).toBe(500);
    expect(await missing.text()).toBe("Server misconfigured: missing STATE_DB");
    const ok = await send(get("/api/health"), { env: codeEnv(), stateDb: new FakeD1() });
    expect(ok.status).toBe(200);
  });

  it("worker with today's s3 + Google env still starts without STATE_DB", async () => {
    const res = await send(get("/api/health"), { env: s3Env() });
    expect(res.status).toBe(200);
  });
});
