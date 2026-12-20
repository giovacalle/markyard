// Route tests for the Google OpenID Connect identity mode (#114).

import * as Effect from "effect/Effect";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { SESSION_MAX_AGE } from "../src/application/auth.ts";
import { JWKS_CACHE_SECONDS } from "../src/application/idToken.ts";
import {
  EPOCH_CACHE_SECONDS,
  FUTURE_IAT_SKEW_SECONDS,
  SESSION_RENEW_AFTER,
} from "../src/application/oidc.ts";
import { encodeOidcSession, encodeSignInState, type OidcSession } from "../src/domain/session.ts";
import { makeFetch } from "../src/http/app.ts";
import { FakeD1 } from "./support/fake-d1.ts";
import {
  AT,
  CLEAR_SESSION,
  CLEAR_STATE,
  EMAIL,
  FAKE_GOOGLE,
  FakeGoogle,
  formPairs,
  get,
  json,
  KEYS_1,
  leaks,
  NOW,
  on,
  RANDOM,
  request,
  RT,
  sealWith,
  send,
  SESSION_ATTRS,
  sessionCookieOf,
  setCookies,
  signedInCookie,
  testEnv,
  text,
  unreachable,
  unsealWith,
} from "./support/harness.ts";
import { generateSigningKey, jwksOf, signIdToken, type SigningKey } from "./support/id-token.ts";

const STATE = "000102030405060708090a0b0c0d0e0f";
const VERIFIER = "pkce-verifier-value";

const base64UrlNoPad = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const challengeOf = async (verifier: string): Promise<string> =>
  base64UrlNoPad(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
  );

const queryPairs = (location: string): Array<[string, string]> =>
  formPairs(location.slice(location.indexOf("?") + 1));

const stateCookieHeader = async (): Promise<string> =>
  `__Host-state=${await sealWith(KEYS_1, encodeSignInState({ state: STATE, verifier: VERIFIER }))}`;

const oidcCookieHeader = async (session: OidcSession): Promise<string> =>
  `__Host-s=${await sealWith(KEYS_1, encodeOidcSession(session))}`;

const validClaims = (
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> => ({
  iss: "https://accounts.google.com",
  aud: "client-id.test",
  sub: "110169484474386276334",
  email: EMAIL,
  email_verified: true,
  name: "Owner Name",
  nonce: STATE,
  iat: NOW - 10,
  exp: NOW + 3600,
  ...overrides,
});

const makeOidcHandle = (google: FakeGoogle, clock: { now: number }) =>
  makeFetch({
    fetch: google.fetch,
    google: FAKE_GOOGLE,
    identity: "oidc",
    entropy: {
      nowSeconds: Effect.sync(() => clock.now),
      random64: Effect.sync(() => RANDOM.slice()),
    },
  });

describe("oidc identity", () => {
  let keyA: SigningKey;
  let keyB: SigningKey;

  beforeAll(async () => {
    keyA = await generateSigningKey("kid-a");
    keyB = await generateSigningKey("kid-b");
  });

  // -------------------------------------------------------------------------
  // Login (AC1)
  // -------------------------------------------------------------------------

  it("login_redirects_with_openid_scope_pkce_and_nonce_without_drive_scope_or_offline", async () => {
    const google = new FakeGoogle();
    const res = await send(get("/api/auth/login"), { google, identity: "oidc" });

    expect(res.status).toBe(302);
    const location = res.headers.get("location")!;
    expect(location.startsWith("https://fake.test/auth?")).toBe(true);

    const state = "000102030405060708090a0b0c0d0e0f";
    const verifier = base64UrlNoPad(Uint8Array.from({ length: 32 }, (_, i) => i + 16));
    expect(queryPairs(location)).toEqual(
      formPairs(
        new URLSearchParams([
          ["client_id", "client-id.test"],
          ["code_challenge", await challengeOf(verifier)],
          ["code_challenge_method", "S256"],
          ["nonce", state],
          ["redirect_uri", "https://notes.test/api/auth/callback"],
          ["response_type", "code"],
          ["scope", "openid email profile"],
          ["state", state],
        ]).toString(),
      ),
    );
    const params = new URL(location).searchParams;
    expect(params.get("access_type")).toBeNull();
    expect(params.get("prompt")).toBeNull();
    expect(params.get("scope")).not.toContain("drive");

    const cookies = setCookies(res);
    expect(cookies).toHaveLength(1);
    expect(cookies[0]!.startsWith("__Host-state=")).toBe(true);
    const rest = cookies[0]!.slice("__Host-state=".length);
    const semi = rest.indexOf(";");
    const sealed = (await unsealWith(KEYS_1, rest.slice(0, semi))) as Record<string, unknown>;
    expect(sealed).toEqual({ state, verifier });
    expect(google.calls).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // Callback verification & cookie shape (AC2, AC3)
  // -------------------------------------------------------------------------

  it("callback_rejects_bad_signature_without_session", async () => {
    const forged = await signIdToken(keyB, validClaims(), { kid: keyA.kid });
    const google = new FakeGoogle([
      on("POST", "https://fake.test/token", json(200, { id_token: forged, token_type: "Bearer" })),
      on("GET", "https://fake.test/jwks", json(200, jwksOf(keyA))),
    ]);

    const res = await send(
      get(`/api/auth/callback?code=abc&state=${STATE}`, { cookie: await stateCookieHeader() }),
      { google, identity: "oidc" },
    );

    expect(res.status).toBe(502);
    expect(await res.text()).toContain("Sign-in failed");
    expect(sessionCookieOf(res)).toBeUndefined();
    expect(setCookies(res)).toEqual([CLEAR_STATE]);
    expect(google.callsTo("GET", "https://fake.test/jwks")).toHaveLength(1);
    expect(google.callsTo("GET", "https://fake.test/drive")).toHaveLength(0);
  });

  it("callback_rejects_wrong_aud_wrong_iss_expired_wrong_nonce_missing_token_and_jwks_failure", async () => {
    const cases: Array<[string, Promise<string> | undefined, FakeGoogle | undefined]> = [
      ["wrong aud", signIdToken(keyA, validClaims({ aud: "other-client.test" })), undefined],
      ["wrong iss", signIdToken(keyA, validClaims({ iss: "https://evil.example" })), undefined],
      ["expired at now", signIdToken(keyA, validClaims({ exp: NOW })), undefined],
      ["expired past", signIdToken(keyA, validClaims({ exp: NOW - 1 })), undefined],
      ["wrong nonce", signIdToken(keyA, validClaims({ nonce: "different-nonce" })), undefined],
      ["wrong alg", signIdToken(keyA, validClaims(), { alg: "none" }), undefined],
      ["missing id_token", undefined, undefined],
    ];

    for (const [label, tokenPromise] of cases) {
      const idToken = tokenPromise === undefined ? undefined : await tokenPromise;
      const google = new FakeGoogle([
        on(
          "POST",
          "https://fake.test/token",
          json(200, idToken === undefined ? { access_token: AT } : { id_token: idToken }),
        ),
        on("GET", "https://fake.test/jwks", json(200, jwksOf(keyA))),
      ]);
      const res = await send(
        get(`/api/auth/callback?code=abc&state=${STATE}`, { cookie: await stateCookieHeader() }),
        { google, identity: "oidc" },
      );
      expect(res.status, label).toBe(502);
      expect(await res.text(), label).toContain("Sign-in failed");
      expect(sessionCookieOf(res), label).toBeUndefined();
      expect(setCookies(res), label).toEqual([CLEAR_STATE]);
    }

    // JWKS unreachable (transport failure and 500)
    const goodToken = await signIdToken(keyA, validClaims());
    for (const jwksAnswer of [unreachable("dns failed"), text(500, "down")]) {
      const google = new FakeGoogle([
        on("POST", "https://fake.test/token", json(200, { id_token: goodToken })),
        on("GET", "https://fake.test/jwks", jwksAnswer),
      ]);
      const res = await send(
        get(`/api/auth/callback?code=abc&state=${STATE}`, { cookie: await stateCookieHeader() }),
        { google, identity: "oidc" },
      );
      expect(res.status).toBe(502);
      expect(await res.text()).toContain("Sign-in failed");
      expect(sessionCookieOf(res)).toBeUndefined();
      expect(setCookies(res)).toEqual([CLEAR_STATE]);
    }
  });

  it("callback_rejects_unverified_and_disallowed_email_with_403_and_no_revoke", async () => {
    const unverified = await signIdToken(keyA, validClaims({ email_verified: false }));
    const stringVerified = await signIdToken(keyA, validClaims({ email_verified: "true" }));
    const disallowed = await signIdToken(keyA, validClaims({ email: "stranger@example.com" }));

    for (const token of [unverified, stringVerified, disallowed]) {
      const google = new FakeGoogle([
        on(
          "POST",
          "https://fake.test/token",
          json(200, { id_token: token, access_token: AT, refresh_token: RT }),
        ),
        on("GET", "https://fake.test/jwks", json(200, jwksOf(keyA))),
      ]);
      const res = await send(
        get(`/api/auth/callback?code=abc&state=${STATE}`, { cookie: await stateCookieHeader() }),
        { google, identity: "oidc" },
      );
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("This instance is private");
      expect(sessionCookieOf(res)).toBeUndefined();
      expect(setCookies(res)).toEqual([CLEAR_STATE]);
      expect(google.callsTo("POST", "https://fake.test/revoke")).toHaveLength(0);
    }
  });

  it("callback_accepts_both_google_issuers_and_seals_tokenless_session_cookie", async () => {
    for (const iss of ["https://accounts.google.com", "accounts.google.com"]) {
      const idToken = await signIdToken(keyA, validClaims({ iss }));
      const google = new FakeGoogle([
        on(
          "POST",
          "https://fake.test/token",
          json(200, { id_token: idToken, access_token: AT, refresh_token: RT, expires_in: 3600 }),
        ),
        on("GET", "https://fake.test/jwks", json(200, jwksOf(keyA))),
      ]);
      const res = await send(
        get(`/api/auth/callback?code=abc&state=${STATE}`, { cookie: await stateCookieHeader() }),
        { google, identity: "oidc" },
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/");
      expect(setCookies(res)).toContain(CLEAR_STATE);
      expect(await leaks(res, [AT, RT, idToken])).toEqual([]);

      const cookie = sessionCookieOf(res);
      expect(cookie).toBeDefined();
      expect(cookie!.attrs).toBe(SESSION_ATTRS);
      const unsealed = (await unsealWith(KEYS_1, cookie!.value)) as Record<string, unknown>;
      expect(Object.keys(unsealed).sort()).toEqual(["email", "ep", "iat", "name"]);
      expect(unsealed).toEqual({
        email: EMAIL,
        name: "Owner Name",
        iat: NOW,
        ep: 0,
      });
      const serialized = JSON.stringify(unsealed);
      expect(serialized).not.toContain(AT);
      expect(serialized).not.toContain(RT);
      expect(serialized).not.toContain(idToken);
      expect("rt" in unsealed).toBe(false);
      expect("at" in unsealed).toBe(false);
      expect("exp" in unsealed).toBe(false);

      // Token exchange sent PKCE verifier and client secret; no Drive about call occurred.
      const tokenCalls = google.callsTo("POST", "https://fake.test/token");
      expect(tokenCalls).toHaveLength(1);
      expect(formPairs(tokenCalls[0]!.text)).toEqual(
        formPairs(
          new URLSearchParams([
            ["client_id", "client-id.test"],
            ["client_secret", "client-secret-value"],
            ["code", "abc"],
            ["code_verifier", VERIFIER],
            ["grant_type", "authorization_code"],
            ["redirect_uri", "https://notes.test/api/auth/callback"],
          ]).toString(),
        ),
      );
      expect(google.callsTo("GET", "https://fake.test/drive")).toHaveLength(0);
    }
  });

  it("callback_caches_jwks_per_isolate_refetches_on_unknown_kid_and_expires_after_ttl", async () => {
    const clock = { now: NOW };
    const tokenA = await signIdToken(keyA, validClaims({ exp: NOW + 10_000 }));
    const tokenB = await signIdToken(keyB, validClaims({ exp: NOW + 10_000 }));
    const google = new FakeGoogle([
      on("POST", "https://fake.test/token", json(200, { id_token: tokenA }), { once: true }),
      on("POST", "https://fake.test/token", json(200, { id_token: tokenA }), { once: true }),
      on("POST", "https://fake.test/token", json(200, { id_token: tokenB }), { once: true }),
      on("POST", "https://fake.test/token", json(200, { id_token: tokenB }), { once: true }),
      on("GET", "https://fake.test/jwks", json(200, jwksOf(keyA)), { once: true }),
      on("GET", "https://fake.test/jwks", json(200, jwksOf(keyA, keyB))),
    ]);
    const handle = makeOidcHandle(google, clock);
    const env = testEnv();
    const stateCookie = await stateCookieHeader();

    // First callback fetches JWKS.
    const r1 = await handle(
      get(`/api/auth/callback?code=c1&state=${STATE}`, { cookie: stateCookie }),
      env,
    );
    expect(r1.status).toBe(302);
    expect(google.callsTo("GET", "https://fake.test/jwks")).toHaveLength(1);

    // Second callback within TTL reuses cached JWKS.
    clock.now = NOW + 60;
    const r2 = await handle(
      get(`/api/auth/callback?code=c2&state=${STATE}`, { cookie: stateCookie }),
      env,
    );
    expect(r2.status).toBe(302);
    expect(google.callsTo("GET", "https://fake.test/jwks")).toHaveLength(1);

    // Unknown kid triggers a single refetch and succeeds with the rotated key.
    clock.now = NOW + 120;
    const r3 = await handle(
      get(`/api/auth/callback?code=c3&state=${STATE}`, { cookie: stateCookie }),
      env,
    );
    expect(r3.status).toBe(302);
    expect(google.callsTo("GET", "https://fake.test/jwks")).toHaveLength(2);

    // After JWKS_CACHE_SECONDS elapses from the last fetch, JWKS is fetched again.
    clock.now = NOW + 120 + JWKS_CACHE_SECONDS;
    const r4 = await handle(
      get(`/api/auth/callback?code=c4&state=${STATE}`, { cookie: stateCookie }),
      env,
    );
    expect(r4.status).toBe(302);
    expect(google.callsTo("GET", "https://fake.test/jwks")).toHaveLength(3);
  });

  it("callback_fails_closed_with_502_when_epoch_read_fails", async () => {
    const db = new FakeD1();
    db.failWith = "D1_ERROR: unavailable";
    const idToken = await signIdToken(keyA, validClaims());
    const google = new FakeGoogle([
      on("POST", "https://fake.test/token", json(200, { id_token: idToken })),
      on("GET", "https://fake.test/jwks", json(200, jwksOf(keyA))),
    ]);

    const res = await send(
      get(`/api/auth/callback?code=abc&state=${STATE}`, { cookie: await stateCookieHeader() }),
      { google, identity: "oidc", stateDb: db },
    );

    expect(res.status).toBe(502);
    expect(await res.text()).toContain("Sign-in failed");
    expect(sessionCookieOf(res)).toBeUndefined();
    expect(setCookies(res)).toEqual([CLEAR_STATE]);
  });

  // -------------------------------------------------------------------------
  // Sliding 30-day lifetime, future iat, ALLOWED_EMAILS, root adoption (AC4)
  // -------------------------------------------------------------------------

  it("session_enforces_30_day_expiry_future_iat_and_daily_sliding_renewal", async () => {
    // At exact 30-day boundary -> 401 session_ended, cookie cleared.
    const expired = await send(
      get("/api/session", {
        cookie: await oidcCookieHeader({ email: EMAIL, iat: NOW - SESSION_MAX_AGE, ep: 0 }),
      }),
      { identity: "oidc" },
    );
    expect(expired.status).toBe(401);
    expect((await expired.json()) as Record<string, unknown>).toMatchObject({
      code: "unauthenticated",
      reason: "session_ended",
    });
    expect(setCookies(expired)).toEqual([CLEAR_SESSION]);

    // Future iat beyond clock skew -> 401 session_ended, cookie cleared.
    const future = await send(
      get("/api/session", {
        cookie: await oidcCookieHeader({
          email: EMAIL,
          iat: NOW + FUTURE_IAT_SKEW_SECONDS + 1,
          ep: 0,
        }),
      }),
      { identity: "oidc" },
    );
    expect(future.status).toBe(401);
    expect((await future.json()) as Record<string, unknown>).toMatchObject({
      code: "unauthenticated",
      reason: "session_ended",
    });
    expect(setCookies(future)).toEqual([CLEAR_SESSION]);

    // Future iat within skew -> 200, not rewritten.
    const withinSkew = await send(
      get("/api/session", {
        cookie: await oidcCookieHeader({
          email: EMAIL,
          iat: NOW + FUTURE_IAT_SKEW_SECONDS,
          ep: 0,
        }),
      }),
      { identity: "oidc" },
    );
    expect(withinSkew.status).toBe(200);
    expect(sessionCookieOf(withinSkew)).toBeUndefined();

    // Fresher than SESSION_RENEW_AFTER -> 200, not rewritten.
    const fresh = await send(
      get("/api/session", {
        cookie: await oidcCookieHeader({
          email: EMAIL,
          iat: NOW - SESSION_RENEW_AFTER + 1,
          ep: 0,
        }),
      }),
      { identity: "oidc" },
    );
    expect(fresh.status).toBe(200);
    expect(sessionCookieOf(fresh)).toBeUndefined();

    // At SESSION_RENEW_AFTER -> 200, resealed with iat = NOW.
    const due = await send(
      get("/api/session", {
        cookie: await oidcCookieHeader({
          email: EMAIL,
          name: "Owner Name",
          rootFolderId: "vault-1",
          iat: NOW - SESSION_RENEW_AFTER,
          ep: 3,
        }),
      }),
      { identity: "oidc" },
    );
    expect(due.status).toBe(200);
    const renewedCookie = sessionCookieOf(due);
    expect(renewedCookie).toBeDefined();
    expect(renewedCookie!.attrs).toBe(SESSION_ATTRS);
    expect(await unsealWith(KEYS_1, renewedCookie!.value)).toEqual({
      email: EMAIL,
      name: "Owner Name",
      rootFolderId: "vault-1",
      iat: NOW,
      ep: 3,
    });
  });

  it("session_renewal_preserves_adopted_vault_root_in_a_single_cookie", async () => {
    const db = new FakeD1();
    db.rows.set(EMAIL, {
      state_json: JSON.stringify({ rootFolderId: "vault-root-42" }),
      updated_at: 1000,
    });
    db.epochs.set(EMAIL, 2);

    const res = await send(
      get("/api/session", {
        cookie: await oidcCookieHeader({
          email: EMAIL,
          name: "Owner Name",
          iat: NOW - SESSION_RENEW_AFTER - 100,
          ep: 2,
        }),
      }),
      { identity: "oidc", stateDb: db },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["needsVaultSetup"]).toBeUndefined();
    expect(body["signOutEverywhere"]).toBe(true);
    const sessionCookies = setCookies(res).filter((c) => c.startsWith("__Host-s="));
    expect(sessionCookies).toHaveLength(1);
    const cookie = sessionCookieOf(res)!;
    expect(await unsealWith(KEYS_1, cookie.value)).toEqual({
      email: EMAIL,
      name: "Owner Name",
      rootFolderId: "vault-root-42",
      iat: NOW,
      ep: 2,
    });
  });

  it("session_rechecks_allowed_emails_on_every_request", async () => {
    const res = await send(
      get("/api/session", {
        cookie: await oidcCookieHeader({ email: EMAIL, iat: NOW, ep: 0 }),
      }),
      { identity: "oidc", env: testEnv({ ALLOWED_EMAILS: "other@example.com" }) },
    );
    expect(res.status).toBe(401);
    expect((await res.json()) as Record<string, unknown>).toMatchObject({
      code: "unauthenticated",
      reason: "session_ended",
    });
    expect(setCookies(res)).toEqual([CLEAR_SESSION]);
  });

  // -------------------------------------------------------------------------
  // Epoch invalidation, cache TTL, multi-isolate callback bypass (AC5)
  // -------------------------------------------------------------------------

  it("logout_everywhere_bumps_epoch_invalidates_older_cookies_and_fresh_signin_works", async () => {
    const db = new FakeD1();
    const clock = { now: NOW };
    const idToken = await signIdToken(keyA, validClaims({ exp: NOW + 10_000 }));
    const google = new FakeGoogle([
      on("POST", "https://fake.test/token", json(200, { id_token: idToken })),
      on("GET", "https://fake.test/jwks", json(200, jwksOf(keyA))),
    ]);
    const handle = makeOidcHandle(google, clock);
    const env = { ...testEnv(), STATE_DB: db };

    // Initial sign-in seals ep: 0.
    const oldCookie = await oidcCookieHeader({ email: EMAIL, iat: NOW, ep: 0 });
    const statusBefore = await handle(get("/api/session", { cookie: oldCookie }), env);
    expect(statusBefore.status).toBe(200);
    expect((await statusBefore.json()) as Record<string, unknown>).toMatchObject({
      email: EMAIL,
      cloudSync: true,
      signOutEverywhere: true,
    });

    // Cross-origin POST is rejected with 403 and does not bump.
    const crossOrigin = await handle(
      request("POST", "/api/auth/logout-everywhere", { cookie: oldCookie, sameOrigin: false }),
      env,
    );
    expect(crossOrigin.status).toBe(403);
    expect(db.epochs.get(EMAIL)).toBeUndefined();

    // Unauthenticated POST is rejected with 401 and does not bump.
    const unauth = await handle(request("POST", "/api/auth/logout-everywhere"), env);
    expect(unauth.status).toBe(401);
    expect(db.epochs.get(EMAIL)).toBeUndefined();

    // Signed-in same-origin POST bumps epoch, clears cookie and browser cache, answers 204.
    const bumped = await handle(
      request("POST", "/api/auth/logout-everywhere", { cookie: oldCookie }),
      env,
    );
    expect(bumped.status).toBe(204);
    expect(setCookies(bumped)).toEqual([CLEAR_SESSION]);
    expect(bumped.headers.get("clear-site-data")).toBe('"cache"');
    expect(db.epochs.get(EMAIL)).toBe(1);

    // Older cookie (ep: 0) is rejected immediately on the same isolate.
    const rejected = await handle(get("/api/session", { cookie: oldCookie }), env);
    expect(rejected.status).toBe(401);
    expect((await rejected.json()) as Record<string, unknown>).toMatchObject({
      code: "unauthenticated",
      reason: "session_ended",
    });
    expect(setCookies(rejected)).toEqual([CLEAR_SESSION]);

    // A fresh sign-in seals ep: 1 and works.
    const cb = await handle(
      get(`/api/auth/callback?code=abc&state=${STATE}`, { cookie: await stateCookieHeader() }),
      env,
    );
    expect(cb.status).toBe(302);
    const freshCookie = sessionCookieOf(cb)!;
    expect(await unsealWith(KEYS_1, freshCookie.value)).toMatchObject({ email: EMAIL, ep: 1 });

    const okAfter = await handle(
      get("/api/session", { cookie: `__Host-s=${freshCookie.value}` }),
      env,
    );
    expect(okAfter.status).toBe(200);
  });

  it("epoch_reads_are_cached_per_isolate_for_300s_and_refreshed_after_ttl", async () => {
    const db = new FakeD1();
    const clock = { now: NOW };
    const handle = makeOidcHandle(new FakeGoogle(), clock);
    const env = { ...testEnv(), STATE_DB: db };
    const cookie = await oidcCookieHeader({ email: EMAIL, iat: NOW, ep: 0 });
    const epochSelects = () =>
      db.queries.filter((q) => q.startsWith("SELECT epoch FROM session_epoch"));

    expect((await handle(get("/api/session", { cookie }), env)).status).toBe(200);
    expect(epochSelects()).toHaveLength(1);

    // Still inside the 300 s TTL -> no second SELECT.
    clock.now = NOW + EPOCH_CACHE_SECONDS - 1;
    expect((await handle(get("/api/session", { cookie }), env)).status).toBe(200);
    expect(epochSelects()).toHaveLength(1);

    // At TTL boundary -> refreshed from the store.
    clock.now = NOW + EPOCH_CACHE_SECONDS;
    expect((await handle(get("/api/session", { cookie }), env)).status).toBe(200);
    expect(epochSelects()).toHaveLength(2);
  });

  it("callback_bypasses_isolate_epoch_cache_after_cross_isolate_bump", async () => {
    const db = new FakeD1();
    const clock = { now: NOW };
    const idToken = await signIdToken(keyA, validClaims({ exp: NOW + 10_000 }));
    const googleA = new FakeGoogle([
      on("POST", "https://fake.test/token", json(200, { id_token: idToken })),
      on("GET", "https://fake.test/jwks", json(200, jwksOf(keyA))),
    ]);
    const handleA = makeOidcHandle(googleA, clock);
    const handleB = makeOidcHandle(new FakeGoogle(), clock);
    const handleC = makeOidcHandle(new FakeGoogle(), clock);
    const env = { ...testEnv(), STATE_DB: db };
    const preBumpCookie = await oidcCookieHeader({ email: EMAIL, iat: NOW, ep: 0 });

    // Isolates A and C both cache epoch 0.
    expect((await handleA(get("/api/session", { cookie: preBumpCookie }), env)).status).toBe(200);
    expect((await handleC(get("/api/session", { cookie: preBumpCookie }), env)).status).toBe(200);

    // Isolate B bumps epoch to 1.
    clock.now = NOW + 10;
    const bumpRes = await handleB(
      request("POST", "/api/auth/logout-everywhere", { cookie: preBumpCookie }),
      env,
    );
    expect(bumpRes.status).toBe(204);

    // User signs in on isolate A while A's 300 s cache would still say 0: callback must read uncached.
    clock.now = NOW + 20;
    const cb = await handleA(
      get(`/api/auth/callback?code=abc&state=${STATE}`, { cookie: await stateCookieHeader() }),
      env,
    );
    expect(cb.status).toBe(302);
    const postBumpCookie = sessionCookieOf(cb)!;
    expect(await unsealWith(KEYS_1, postBumpCookie.value)).toMatchObject({ email: EMAIL, ep: 1 });

    // The newly sealed cookie works on A and B, and the pre-bump cookie is rejected on A immediately
    // (because callback wrote 1 into A's cache) and on C after C's 300 s TTL expires.
    expect(
      (await handleA(get("/api/session", { cookie: `__Host-s=${postBumpCookie.value}` }), env))
        .status,
    ).toBe(200);
    expect(
      (await handleB(get("/api/session", { cookie: `__Host-s=${postBumpCookie.value}` }), env))
        .status,
    ).toBe(200);
    expect((await handleA(get("/api/session", { cookie: preBumpCookie }), env)).status).toBe(401);

    clock.now = NOW + EPOCH_CACHE_SECONDS;
    const rejectedOnC = await handleC(get("/api/session", { cookie: preBumpCookie }), env);
    expect(rejectedOnC.status).toBe(401);
    expect((await rejectedOnC.json()) as Record<string, unknown>).toMatchObject({
      code: "unauthenticated",
      reason: "session_ended",
    });
  });

  it("epoch_read_failure_fails_closed_with_502", async () => {
    const db = new FakeD1();
    db.failWith = "D1_ERROR: network";
    const res = await send(
      get("/api/session", {
        cookie: await oidcCookieHeader({ email: EMAIL, iat: NOW, ep: 0 }),
      }),
      { identity: "oidc", stateDb: db },
    );
    expect(res.status).toBe(502);
    expect((await res.json()) as Record<string, unknown>).toMatchObject({ code: "upstream_error" });
    expect(setCookies(res)).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // Without state DB (AC6)
  // -------------------------------------------------------------------------

  it("without_state_db_sessions_seal_ep_0_omit_flag_and_logout_everywhere_is_501", async () => {
    const cookie = await oidcCookieHeader({ email: EMAIL, iat: NOW, ep: 0 });
    const status = await send(get("/api/session", { cookie }), { identity: "oidc" });
    expect(status.status).toBe(200);
    const body = (await status.json()) as Record<string, unknown>;
    expect(body["signOutEverywhere"]).toBeUndefined();
    expect(body["cloudSync"]).toBeUndefined();

    const logoutAll = await send(request("POST", "/api/auth/logout-everywhere", { cookie }), {
      identity: "oidc",
    });
    expect(logoutAll.status).toBe(501);
    expect((await logoutAll.json()) as Record<string, unknown>).toMatchObject({
      code: "not_implemented",
    });
  });

  // -------------------------------------------------------------------------
  // Drive mode isolation & cross-mode cookie rejection (AC7)
  // -------------------------------------------------------------------------

  it("drive_mode_omits_sign_out_everywhere_returns_501_and_issues_no_epoch_sql", async () => {
    const db = new FakeD1();
    const driveCookie = await signedInCookie();

    const status = await send(get("/api/session", { cookie: driveCookie }), { stateDb: db });
    expect(status.status).toBe(200);
    const body = (await status.json()) as Record<string, unknown>;
    expect(body["cloudSync"]).toBe(true);
    expect(body["signOutEverywhere"]).toBeUndefined();

    const logoutAll = await send(
      request("POST", "/api/auth/logout-everywhere", { cookie: driveCookie }),
      { stateDb: db },
    );
    expect(logoutAll.status).toBe(501);
    expect((await logoutAll.json()) as Record<string, unknown>).toMatchObject({
      code: "not_implemented",
    });

    expect(db.queries.filter((q) => q.includes("session_epoch"))).toEqual([]);
  });

  it("rejects_drive_cookie_in_oidc_mode_and_oidc_cookie_in_drive_mode", async () => {
    const driveInOidc = await send(get("/api/session", { cookie: await signedInCookie() }), {
      identity: "oidc",
    });
    expect(driveInOidc.status).toBe(401);
    expect((await driveInOidc.json()) as Record<string, unknown>).toMatchObject({
      code: "unauthenticated",
      reason: "session_ended",
    });
    expect(setCookies(driveInOidc)).toEqual([CLEAR_SESSION]);

    const oidcInDrive = await send(
      get("/api/session", {
        cookie: await oidcCookieHeader({ email: EMAIL, iat: NOW, ep: 0 }),
      }),
    );
    expect(oidcInDrive.status).toBe(401);
    expect((await oidcInDrive.json()) as Record<string, unknown>).toMatchObject({
      code: "unauthenticated",
      reason: "session_ended",
    });
    expect(setCookies(oidcInDrive)).toEqual([CLEAR_SESSION]);
  });
});
