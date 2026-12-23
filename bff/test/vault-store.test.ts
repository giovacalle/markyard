// VAULT_BACKEND configuration parsing tests.

import { describe, expect, it } from "vite-plus/test";

import { parseConfig } from "../src/application/config.ts";
import { get, send, testEnv } from "./support/harness.ts";

const bindingWith =
  (overrides: Readonly<Record<string, string | undefined>> = {}) =>
  (name: string): string | undefined => {
    const env = testEnv(overrides);
    const value = env[name];
    return typeof value === "string" ? value : undefined;
  };

describe("VAULT_BACKEND config", () => {
  it("unknown_vault_backend_is_invalid", () => {
    for (const bad of ["ftp", "DRIVE", "s3-typo"]) {
      const result = parseConfig(bindingWith({ VAULT_BACKEND: bad }));
      expect(result.ok, bad).toBe(false);
      if (result.ok) throw new Error("expected an error");
      expect(result.error, bad).toBe("invalid VAULT_BACKEND");
      expect(result.error, bad).not.toContain(bad);
    }
  });

  it("absent_blank_or_trimmed_drive_selects_drive", () => {
    const absent = parseConfig(bindingWith({ VAULT_BACKEND: undefined }));
    if (!absent.ok) throw new Error(absent.error);
    for (const raw of [undefined, "", "   ", "drive", " drive "]) {
      const result = parseConfig(bindingWith({ VAULT_BACKEND: raw }));
      if (!result.ok) throw new Error(result.error);
      expect(result.config.vaultBackend, String(raw)).toBe("drive");
      expect(result.config.identity, String(raw)).toBe("drive");
      expect(result.config.s3, String(raw)).toBeUndefined();
      expect(result.config, String(raw)).toEqual(absent.config);
    }
  });

  it("s3_backend_parses_and_selects_oidc_identity", () => {
    const result = parseConfig(
      bindingWith({
        VAULT_BACKEND: " s3 ",
        S3_ENDPOINT: "https://s3.example.test/",
        S3_REGION: "auto",
        S3_BUCKET: "notes-bucket",
        S3_PREFIX: "/vaults/prod/",
        S3_ACCESS_KEY_ID: "AKIAEXAMPLE",
        S3_SECRET_ACCESS_KEY: "secret-key-value",
        S3_FORCE_PATH_STYLE: "true",
      }),
    );
    if (!result.ok) throw new Error(result.error);
    expect(result.config.vaultBackend).toBe("s3");
    expect(result.config.identity).toBe("oidc");
    expect(result.config.s3).toEqual({
      endpoint: "https://s3.example.test",
      region: "auto",
      bucket: "notes-bucket",
      prefix: "vaults/prod",
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "secret-key-value",
      forcePathStyle: true,
    });
  });

  it("s3_backend_defaults_optional_prefix_and_path_style", () => {
    const result = parseConfig(
      bindingWith({
        VAULT_BACKEND: "s3",
        S3_ENDPOINT: "http://127.0.0.1:9000",
        S3_REGION: "us-east-1",
        S3_BUCKET: "local-notes",
        S3_ACCESS_KEY_ID: "minioadmin",
        S3_SECRET_ACCESS_KEY: "miniosecret",
      }),
    );
    if (!result.ok) throw new Error(result.error);
    expect(result.config.s3).toEqual({
      endpoint: "http://127.0.0.1:9000",
      region: "us-east-1",
      bucket: "local-notes",
      prefix: "",
      accessKeyId: "minioadmin",
      secretAccessKey: "miniosecret",
      forcePathStyle: false,
    });

    const withOne = parseConfig(
      bindingWith({
        VAULT_BACKEND: "s3",
        S3_ENDPOINT: "http://127.0.0.1:9000",
        S3_REGION: "us-east-1",
        S3_BUCKET: "local-notes",
        S3_ACCESS_KEY_ID: "minioadmin",
        S3_SECRET_ACCESS_KEY: "miniosecret",
        S3_FORCE_PATH_STYLE: "1",
      }),
    );
    if (!withOne.ok) throw new Error(withOne.error);
    expect(withOne.config.s3?.forcePathStyle).toBe(true);
  });

  it("s3_backend_rejects_missing_or_invalid_bindings_without_echoing_values", () => {
    const valid = {
      VAULT_BACKEND: "s3",
      S3_ENDPOINT: "https://s3.example.test",
      S3_REGION: "us-east-1",
      S3_BUCKET: "notes-bucket",
      S3_ACCESS_KEY_ID: "AKIAEXAMPLE",
      S3_SECRET_ACCESS_KEY: "secret-key-value",
    };

    for (const required of [
      "S3_ENDPOINT",
      "S3_REGION",
      "S3_BUCKET",
      "S3_ACCESS_KEY_ID",
      "S3_SECRET_ACCESS_KEY",
    ]) {
      const missing = parseConfig(bindingWith({ ...valid, [required]: undefined }));
      expect(missing, `missing ${required}`).toEqual({ ok: false, error: `missing ${required}` });
      const blank = parseConfig(bindingWith({ ...valid, [required]: "   " }));
      expect(blank, `blank ${required}`).toEqual({ ok: false, error: `missing ${required}` });
    }

    const invalidCases: ReadonlyArray<readonly [string, string]> = [
      ["S3_ENDPOINT", "ftp://secret-host.example"],
      ["S3_ENDPOINT", "not-a-url-secret"],
      ["S3_ENDPOINT", "https://user:pass@s3.example.test"],
      ["S3_ENDPOINT", "https://s3.example.test?secret=1"],
      ["S3_BUCKET", "bad/bucket"],
      ["S3_PREFIX", "a/../secret"],
      ["S3_FORCE_PATH_STYLE", "maybe-secret"],
    ];
    for (const [binding, badValue] of invalidCases) {
      const result = parseConfig(bindingWith({ ...valid, [binding]: badValue }));
      expect(result, `${binding}=${badValue}`).toEqual({
        ok: false,
        error: `invalid ${binding}`,
      });
      if (!result.ok) expect(result.error).not.toContain(badValue);
    }
  });

  it("worker_with_unknown_vault_backend_answers_misconfigured", async () => {
    const res = await send(get("/api/health"), {
      env: testEnv({ VAULT_BACKEND: "ftp" }),
    });
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const body = await res.text();
    expect(body).toBe("Server misconfigured: invalid VAULT_BACKEND");
    expect(body).not.toContain("ftp");
  });
});
