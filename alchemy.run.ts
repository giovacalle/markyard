import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

// `ALCHEMY_LOCAL_STATE=1` keeps state in `.alchemy/` for local-only `alchemy dev` runs (no Cloudflare state writes).
const state = process.env.ALCHEMY_LOCAL_STATE ? Alchemy.localState() : Cloudflare.state();

export default Alchemy.Stack(
  "Markyard",
  { providers: Cloudflare.providers(), state },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    // Storage backend (`drive` default when absent/blank, or `s3` for S3-compatible object storage).
    const vaultBackendRaw = yield* Config.String("VAULT_BACKEND").pipe(Config.withDefault(""));
    const vaultBackend = vaultBackendRaw.trim();
    // Sign-in mode on `s3` (`google` default when absent/blank, or `code` for single-owner access code).
    const authModeRaw = yield* Config.String("AUTH_MODE").pipe(Config.withDefault(""));
    const authMode = authModeRaw.trim();
    const codeAuth = vaultBackend === "s3" && authMode === "code";
    // `ENABLE_STATE_DB=1` (or `true`) provisions the optional D1 database behind `/api/state`;
    // `AUTH_MODE=code` on `s3` always requires D1 (for rate limiting and session epochs).
    const enableStateDbRaw = yield* Config.String("ENABLE_STATE_DB").pipe(Config.withDefault(""));
    const enableStateDb =
      enableStateDbRaw.trim() === "1" || enableStateDbRaw.trim().toLowerCase() === "true";
    const stateDb =
      enableStateDb || codeAuth
        ? yield* Cloudflare.D1.Database("StateDb", { migrations: "./bff/migrations" })
        : undefined;
    // Custom domain is attached on `prod` deploys from `CUSTOM_DOMAIN` (read from `.env` or shell).
    const customDomainRaw = yield* Config.String("CUSTOM_DOMAIN").pipe(Config.withDefault(""));
    const customDomain = customDomainRaw.trim() || undefined;
    const env: Cloudflare.WorkerBindingProps = {
      PUBLIC_ORIGIN: Config.String("PUBLIC_ORIGIN"),
      COOKIE_KEYS: Config.Redacted("COOKIE_KEYS"),
    };
    if (codeAuth) {
      env.ACCESS_CODE_HASH = Config.Redacted("ACCESS_CODE_HASH");
      env.OWNER_EMAIL = Config.String("OWNER_EMAIL");
    } else {
      env.ALLOWED_EMAILS = Config.String("ALLOWED_EMAILS");
      env.GOOGLE_CLIENT_ID = Config.Redacted("GOOGLE_CLIENT_ID");
      env.GOOGLE_CLIENT_SECRET = Config.Redacted("GOOGLE_CLIENT_SECRET");
    }
    if (vaultBackend) {
      env.VAULT_BACKEND = Config.String("VAULT_BACKEND");
    }
    if (authMode) {
      env.AUTH_MODE = Config.String("AUTH_MODE");
    }
    if (vaultBackend === "s3") {
      env.S3_ENDPOINT = Config.String("S3_ENDPOINT");
      env.S3_REGION = Config.String("S3_REGION");
      env.S3_BUCKET = Config.String("S3_BUCKET");
      env.S3_PREFIX = Config.String("S3_PREFIX").pipe(Config.withDefault(""));
      env.S3_ACCESS_KEY_ID = Config.Redacted("S3_ACCESS_KEY_ID");
      env.S3_SECRET_ACCESS_KEY = Config.Redacted("S3_SECRET_ACCESS_KEY");
      env.S3_FORCE_PATH_STYLE = Config.String("S3_FORCE_PATH_STYLE").pipe(Config.withDefault(""));
    }
    if (stateDb) {
      env.STATE_DB = stateDb;
    }
    const bff = yield* Cloudflare.Worker("Bff", {
      // The Worker entry imports neither `alchemy` nor `@alchemy.run/cloudflare` (ADR 0003).
      main: "./bff/src/worker.ts",
      bundle: true,
      compatibility: { date: "2026-11-01" },
      domain: stage === "prod" ? customDomain : undefined,
      assets: {
        directory: "./web/dist",
        notFoundHandling: "single-page-application",
        runWorkerFirst: ["/api/*"],
      },
      env,
      dev: { port: Number(process.env.BFF_DEV_PORT ?? 8787) },
    });
    return { bff: bff.urls };
  }),
);
