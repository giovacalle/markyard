// VAULT_BACKEND configuration parsing and VaultStore backend equivalence tests.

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
    for (const raw of [undefined, "", "   ", "drive", " drive "]) {
      const result = parseConfig(bindingWith({ VAULT_BACKEND: raw }));
      if (!result.ok) throw new Error(result.error);
      expect(result.config.vaultBackend, String(raw)).toBe("drive");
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
