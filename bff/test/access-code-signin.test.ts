// Route tests for the access-code sign-in mode (#191): `POST /api/auth/code`, its D1 rate limit,
// and the code-mode session (remember-me lifetimes, epoch, owner check).

import { describe, expect, it } from "vite-plus/test";

import type { OidcSession } from "../src/domain/session.ts";
import { FakeD1 } from "./support/fake-d1.ts";
import {
  CLEAR_SESSION,
  codeEnv,
  EMAIL,
  get,
  KEYS_1,
  NOW,
  oidcCookieHeader,
  request,
  s3Env,
  send,
  SESSION_ATTRS,
  sessionCookieOf,
  setCookies,
  TEST_ACCESS_CODE,
  testEnv,
  unsealWith,
} from "./support/harness.ts";

const SESSION_COOKIE_ATTRS = " Path=/; HttpOnly; Secure; SameSite=Strict";
const IP = "203.0.113.7";

interface SignInOptions {
  readonly db: FakeD1;
  readonly ip?: string | undefined;
  readonly env?: Record<string, unknown>;
  readonly now?: number;
  readonly sameOrigin?: boolean;
  readonly identity?: "drive" | "oidc" | "code";
}

const postCode = (body: string, options: SignInOptions): Promise<Response> => {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const ip = "ip" in options ? options.ip : IP;
  if (ip !== undefined) headers["cf-connecting-ip"] = ip;
  return send(
    request("POST", "/api/auth/code", {
      headers,
      body,
      ...(options.sameOrigin === undefined ? {} : { sameOrigin: options.sameOrigin }),
    }),
    {
      env: options.env ?? codeEnv(),
      stateDb: options.db,
      now: options.now ?? NOW,
      ...(options.identity === undefined ? {} : { identity: options.identity }),
    },
  );
};

const signIn = (code: string, remember: boolean, options: SignInOptions): Promise<Response> =>
  postCode(JSON.stringify({ code, remember }), options);

const codeCookie = (session: OidcSession): Promise<string> => oidcCookieHeader(session);

const sessionStatus = (cookie: string | undefined, db: FakeD1, now = NOW, env = codeEnv()) =>
  send(get("/api/session", cookie === undefined ? {} : { cookie }), { env, stateDb: db, now });

describe("POST /api/auth/code: signing in", () => {
  it("correct code with remember sets a 30-day session cookie", async () => {
    const db = new FakeD1();
    const res = await signIn(TEST_ACCESS_CODE, true, { db });

    expect(res.status).toBe(204);
    const cookie = sessionCookieOf(res);
    expect(cookie?.attrs).toBe(SESSION_ATTRS);
    expect(await unsealWith(KEYS_1, cookie!.value)).toEqual({
      email: EMAIL,
      iat: NOW,
      ep: 0,
      rm: true,
    });
  });

  it("correct code without remember sets a browser-session cookie (no Max-Age)", async () => {
    const db = new FakeD1();
    const res = await signIn(TEST_ACCESS_CODE, false, { db });

    expect(res.status).toBe(204);
    const cookie = sessionCookieOf(res);
    expect(cookie?.attrs).toBe(SESSION_COOKIE_ATTRS);
    expect(await unsealWith(KEYS_1, cookie!.value)).toEqual({
      email: EMAIL,
      iat: NOW,
      ep: 0,
      rm: false,
    });
  });

  it("seals the live epoch and OWNER_EMAIL lowercased (matches the Google account key of the web cache)", async () => {
    const db = new FakeD1();
    db.epochs.set(EMAIL, 4);
    const res = await signIn(TEST_ACCESS_CODE, true, {
      db,
      env: codeEnv({ OWNER_EMAIL: "Owner@Example.com" }),
    });

    expect(res.status).toBe(204);
    expect(await unsealWith(KEYS_1, sessionCookieOf(res)!.value)).toEqual({
      email: "owner@example.com",
      iat: NOW,
      ep: 4,
      rm: true,
    });
  });

  it("the issued cookie signs GET /api/session in as OWNER_EMAIL in code mode", async () => {
    for (const remember of [true, false]) {
      const db = new FakeD1();
      const signedIn = await signIn(TEST_ACCESS_CODE, remember, { db });
      const cookie = `__Host-s=${sessionCookieOf(signedIn)!.value}`;

      const res = await sessionStatus(cookie, db);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        email: EMAIL,
        authMode: "code",
        backend: "s3",
        cloudSync: true,
        signOutEverywhere: true,
      });
      expect(setCookies(res)).toEqual([]);
    }
  });

  it("a wrong code answers 401 Wrong code, sets no session, and counts one failure", async () => {
    const db = new FakeD1();
    const res = await signIn("wrong code value", true, { db });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "unauthenticated", message: "Wrong code" });
    expect(sessionCookieOf(res)).toBeUndefined();
    expect(db.authFailures.get(`ip:${IP}`)).toEqual({ failures: 1, window_start: NOW });
    expect(db.authFailures.get("global")).toEqual({ failures: 1, window_start: NOW });
  });
});

describe("POST /api/auth/code: rate limit", () => {
  it("after 5 failures from one IP the 6th attempt is 429, even with the correct code", async () => {
    const db = new FakeD1();
    for (let i = 0; i < 5; i++) {
      expect((await signIn("wrong code value", false, { db })).status).toBe(401);
    }

    const res = await signIn(TEST_ACCESS_CODE, true, { db, now: NOW + 100 });

    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("800");
    expect(await res.json()).toEqual({
      code: "rate_limited",
      message: "Too many attempts. Try again later.",
    });
    expect(sessionCookieOf(res)).toBeUndefined();
  });

  it("the global limit of 50 failures blocks a fresh IP without counting against it", async () => {
    const db = new FakeD1();
    db.authFailures.set("global", { failures: 50, window_start: NOW - 60 });

    const res = await signIn(TEST_ACCESS_CODE, true, { db, ip: "198.51.100.9" });

    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("840");
    expect(db.authFailures.get("ip:198.51.100.9")?.failures ?? 0).toBe(0);
    expect(db.authFailures.get("global")?.failures).toBe(50);
  });

  it("49 global failures still let a fresh IP try", async () => {
    const db = new FakeD1();
    db.authFailures.set("global", { failures: 49, window_start: NOW });

    expect((await signIn(TEST_ACCESS_CODE, true, { db, ip: "198.51.100.9" })).status).toBe(204);
  });

  it("a success clears that IP's counter and leaves the global counter as it was", async () => {
    const db = new FakeD1();
    for (let i = 0; i < 3; i++) await signIn("wrong code value", false, { db });
    expect(db.authFailures.get(`ip:${IP}`)?.failures).toBe(3);

    const res = await signIn(TEST_ACCESS_CODE, true, { db });

    expect(res.status).toBe(204);
    expect(db.authFailures.has(`ip:${IP}`)).toBe(false);
    expect(db.authFailures.get("global")).toEqual({ failures: 3, window_start: NOW });
  });

  it("a window that started 900 s ago or more starts over", async () => {
    const db = new FakeD1();
    db.authFailures.set(`ip:${IP}`, { failures: 5, window_start: NOW - 899 });
    const blocked = await signIn(TEST_ACCESS_CODE, true, { db });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBe("1");

    db.authFailures.set(`ip:${IP}`, { failures: 5, window_start: NOW - 900 });
    expect((await signIn(TEST_ACCESS_CODE, true, { db })).status).toBe(204);
  });

  it("a new window after an expired one counts from 1 again", async () => {
    const db = new FakeD1();
    db.authFailures.set(`ip:${IP}`, { failures: 5, window_start: NOW - 2000 });

    expect((await signIn("wrong code value", true, { db })).status).toBe(401);
    expect(db.authFailures.get(`ip:${IP}`)).toEqual({ failures: 1, window_start: NOW });
  });

  it("concurrent wrong codes from one IP get at most 5 hash checks", async () => {
    const db = new FakeD1();
    const answers = await Promise.all(
      Array.from({ length: 9 }, () => signIn("wrong code value", true, { db })),
    );
    const statuses = answers.map((r) => r.status);

    expect(statuses.filter((s) => s === 401)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(4);
  });

  it("cf-connecting-ip separates buckets on the Worker", async () => {
    const db = new FakeD1();
    for (let i = 0; i < 5; i++) await signIn("wrong code value", true, { db, ip: "192.0.2.1" });
    expect((await signIn(TEST_ACCESS_CODE, true, { db, ip: "192.0.2.1" })).status).toBe(429);

    expect((await signIn(TEST_ACCESS_CODE, true, { db, ip: "192.0.2.2" })).status).toBe(204);
  });

  it("a request without a client address shares the ip:unknown bucket", async () => {
    const db = new FakeD1();
    await signIn("wrong code value", true, { db, ip: undefined });

    expect(db.authFailures.get("ip:unknown")).toEqual({ failures: 1, window_start: NOW });
  });

  it("fails closed with 502 when the state database is unreachable", async () => {
    const db = new FakeD1();
    db.failWith = "D1 down";

    const res = await signIn(TEST_ACCESS_CODE, true, { db });

    expect(res.status).toBe(502);
    expect(sessionCookieOf(res)).toBeUndefined();
  });
});

describe("POST /api/auth/code: availability and request checks", () => {
  it("answers 404 outside code mode", async () => {
    const cases: Array<[string, Record<string, unknown>, SignInOptions["identity"]]> = [
      ["drive", testEnv(), undefined],
      ["s3 + google", s3Env(), undefined],
      ["identity seam without an access code", s3Env(), "code"],
    ];
    for (const [name, env, identity] of cases) {
      const db = new FakeD1();
      const res = await signIn(TEST_ACCESS_CODE, true, { db, env, identity });
      expect(res.status, name).toBe(404);
      expect(await res.json(), name).toEqual({ code: "not_found", message: "Not found" });
      expect(db.authFailures.size, name).toBe(0);
    }
  });

  it("rejects a cross-origin POST with 403", async () => {
    const db = new FakeD1();
    const res = await signIn(TEST_ACCESS_CODE, true, { db, sameOrigin: false });

    expect(res.status).toBe(403);
    expect(sessionCookieOf(res)).toBeUndefined();
  });

  it("answers 400 for a bad body without counting a failure", async () => {
    const bodies = [
      "",
      "not json",
      "[]",
      JSON.stringify({ code: TEST_ACCESS_CODE }),
      JSON.stringify({ remember: true }),
      JSON.stringify({ code: 12, remember: true }),
      JSON.stringify({ code: "", remember: true }),
      JSON.stringify({ code: TEST_ACCESS_CODE, remember: "yes" }),
      JSON.stringify({ code: "x".repeat(1025), remember: true }),
    ];
    for (const body of bodies) {
      const db = new FakeD1();
      const res = await postCode(body, { db });
      expect(res.status, body).toBe(400);
      expect(((await res.json()) as { code: string }).code, body).toBe("invalid_request");
      expect(db.authFailures.size, body).toBe(0);
    }
  });

  it("accepts a 1024-character code (and refuses it as wrong)", async () => {
    const db = new FakeD1();
    expect((await signIn("x".repeat(1024), true, { db })).status).toBe(401);
  });

  it("GET /api/auth/login and /api/auth/callback answer JSON 404 in code mode", async () => {
    for (const path of ["/api/auth/login", "/api/auth/callback?code=c&state=s"]) {
      const res = await send(get(path), { env: codeEnv(), stateDb: new FakeD1() });
      expect(res.status, path).toBe(404);
      expect(await res.json(), path).toEqual({ code: "not_found", message: "Not found" });
    }
  });
});

describe("code-mode sessions", () => {
  it("a remember-false session ends at 24 hours and is never renewed", async () => {
    const db = new FakeD1();
    const cookie = await codeCookie({ email: EMAIL, iat: NOW - 86_399, ep: 0, rm: false });
    const fresh = await sessionStatus(cookie, db);
    expect(fresh.status).toBe(200);
    expect(setCookies(fresh)).toEqual([]);

    const expired = await codeCookie({ email: EMAIL, iat: NOW - 86_400, ep: 0, rm: false });
    const ended = await sessionStatus(expired, db);
    expect(ended.status).toBe(401);
    expect(await ended.json()).toEqual({
      code: "unauthenticated",
      message: "Your session has ended. Sign in again.",
      reason: "session_ended",
      authMode: "code",
    });
    expect(setCookies(ended)).toEqual([CLEAR_SESSION]);
  });

  it("a remember-true session a day old is renewed for 30 days", async () => {
    const db = new FakeD1();
    const cookie = await codeCookie({ email: EMAIL, iat: NOW - 86_400, ep: 0, rm: true });

    const res = await sessionStatus(cookie, db);

    expect(res.status).toBe(200);
    const renewed = sessionCookieOf(res);
    expect(renewed?.attrs).toBe(SESSION_ATTRS);
    expect(await unsealWith(KEYS_1, renewed!.value)).toEqual({
      email: EMAIL,
      iat: NOW,
      ep: 0,
      rm: true,
    });
  });

  it("a remember-true session ends at 30 days", async () => {
    const db = new FakeD1();
    const cookie = await codeCookie({ email: EMAIL, iat: NOW - 2_592_000, ep: 0, rm: true });

    expect((await sessionStatus(cookie, db)).status).toBe(401);
  });

  it("a session issued in the future beyond the skew is refused", async () => {
    const db = new FakeD1();
    const cookie = await codeCookie({ email: EMAIL, iat: NOW + 61, ep: 0, rm: true });

    expect((await sessionStatus(cookie, db)).status).toBe(401);
  });

  it("a remember-false session adopting a synced vault root stays a browser-session cookie", async () => {
    const db = new FakeD1();
    db.rows.set(EMAIL, { state_json: JSON.stringify({ rootFolderId: "root-id" }), updated_at: 1 });
    const cookie = await codeCookie({ email: EMAIL, iat: NOW - 10, ep: 0, rm: false });

    const res = await sessionStatus(cookie, db);

    expect(res.status).toBe(200);
    const resealed = sessionCookieOf(res);
    expect(resealed?.attrs).toBe(SESSION_COOKIE_ATTRS);
    expect(await unsealWith(KEYS_1, resealed!.value)).toEqual({
      email: EMAIL,
      rootFolderId: "root-id",
      iat: NOW - 10,
      ep: 0,
      rm: false,
    });
  });

  it("rejects a Google-mode OIDC cookie (no rm) and a cookie for another email", async () => {
    const db = new FakeD1();
    const cases: Array<[string, string]> = [
      ["oidc cookie", await oidcCookieHeader({ email: EMAIL, iat: NOW, ep: 0 })],
      ["other email", await codeCookie({ email: "other@example.com", iat: NOW, ep: 0, rm: true })],
    ];
    for (const [name, cookie] of cases) {
      const res = await sessionStatus(cookie, db);
      expect(res.status, name).toBe(401);
      expect(((await res.json()) as { reason?: string }).reason, name).toBe("session_ended");
    }
  });

  it("accepts the owner email in another case", async () => {
    const db = new FakeD1();
    const cookie = await codeCookie({ email: "OWNER@example.com", iat: NOW, ep: 0, rm: true });

    expect((await sessionStatus(cookie, db)).status).toBe(200);
  });

  it("sign out everywhere bumps the epoch and ends the old session", async () => {
    const db = new FakeD1();
    const signedIn = await signIn(TEST_ACCESS_CODE, true, { db });
    const cookie = `__Host-s=${sessionCookieOf(signedIn)!.value}`;

    const bumped = await send(request("POST", "/api/auth/logout-everywhere", { cookie }), {
      env: codeEnv(),
      stateDb: db,
    });
    expect(bumped.status).toBe(204);
    expect(setCookies(bumped)).toEqual([CLEAR_SESSION]);
    expect(db.epochs.get(EMAIL)).toBe(1);

    const ended = await sessionStatus(cookie, db);
    expect(ended.status).toBe(401);
    expect(((await ended.json()) as { reason?: string }).reason).toBe("session_ended");

    const again = await signIn(TEST_ACCESS_CODE, true, { db });
    const fresh = `__Host-s=${sessionCookieOf(again)!.value}`;
    expect((await sessionStatus(fresh, db)).status).toBe(200);
  });

  it("logout clears the cookie", async () => {
    const res = await send(request("POST", "/api/auth/logout"), {
      env: codeEnv(),
      stateDb: new FakeD1(),
    });

    expect(res.status).toBe(204);
    expect(setCookies(res)).toEqual([CLEAR_SESSION]);
  });
});

describe("GET /api/session reports the auth mode", () => {
  it("a 401 carries authMode code in code mode", async () => {
    const res = await sessionStatus(undefined, new FakeD1());

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      code: "unauthenticated",
      message: "Not signed in",
      authMode: "code",
    });
  });

  it("a 401 outside code mode stays byte-identical (no authMode)", async () => {
    for (const env of [testEnv(), s3Env()]) {
      const res = await send(get("/api/session"), { env });
      expect(res.status).toBe(401);
      expect(await res.text()).toBe(
        JSON.stringify({ code: "unauthenticated", message: "Not signed in" }),
      );
    }
  });

  it("a Google-mode success body carries no authMode", async () => {
    const cookie = await oidcCookieHeader({ email: EMAIL, iat: NOW, ep: 0 });
    const res = await send(get("/api/session", { cookie }), { env: s3Env() });

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["email"]).toBe(EMAIL);
    expect("authMode" in body).toBe(false);
  });
});
