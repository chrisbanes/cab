import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { PasswordAuth } from "../server/auth.js";
import { openDatabase } from "../server/db.js";
import { createFixture, sessionClient } from "./fixtures.js";

/** The `name=value` part of a reply's session cookie, if it sets one. */
function setCookie(response: Response) {
  return response.headers.get("set-cookie")?.split(";")[0];
}

async function authenticated(response: Response) {
  return ((await response.json()) as { authenticated: boolean }).authenticated;
}

test("a sign-out ends its session without clearing the cookie, and that cookie then gets a new anonymous session", async (t) => {
  const fixture = await createFixture(t);
  const web = await fixture.startWeb();
  const client = await sessionClient(web);
  const signedOut = await client.post("/api/logout", {});
  assert.equal(signedOut.status, 200);
  assert.equal(setCookie(signedOut), undefined);
  assert.equal((await client.get("/api/assistant/v1/inbox")).status, 401);
  const read = await client.get("/api/session");
  assert.equal(await authenticated(read), false);
  const minted = setCookie(read);
  assert.match(minted ?? "", /^cab_assistant_session=.+/);
  assert.notEqual(minted, client.cookie);
});

test("a session read sets the cookie only when it starts a new session", async (t) => {
  const fixture = await createFixture(t);
  const web = await fixture.startWeb();
  const read = (cookie?: string) =>
    fetch(`${web.origin}/api/session`, cookie ? { headers: { cookie } } : {});
  const fresh = await read();
  const anonymous = setCookie(fresh);
  assert.match(anonymous ?? "", /^cab_assistant_session=.+/);
  const live = await read(anonymous);
  assert.equal(await authenticated(live), false);
  assert.equal(setCookie(live), undefined);
  const unknown = await read("cab_assistant_session=unknown");
  assert.equal(await authenticated(unknown), false);
  assert.match(setCookie(unknown) ?? "", /^cab_assistant_session=.+/);
  const client = await sessionClient(web);
  const signedIn = await client.get("/api/session");
  assert.equal(await authenticated(signedIn), true);
  assert.equal(setCookie(signedIn), undefined);
});

const DAY = 24 * 60 * 60 * 1_000;
const ORIGIN = "http://127.0.0.1:8788";
const OTHER = "http://localhost:8788";

/** A `PasswordAuth` on a clock the test moves, with the real default lifetimes. */
async function clockedAuth(
  t: TestContext,
  options: Partial<Parameters<typeof PasswordAuth.open>[0]> = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "cab-auth-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const authFile = join(dir, "auth.json");
  await PasswordAuth.initialize(authFile, "pa55word");
  const clock = { now: 1_000_000 };
  const database = join(dir, "assistant.sqlite");
  let db = openDatabase(database);
  const open = () =>
    PasswordAuth.open({
      authFile,
      db,
      origins: [ORIGIN, OTHER],
      now: () => clock.now,
      ...options,
    });
  let auth = await open();
  t.after(() => {
    auth.close();
    db.close();
  });
  /** As a restart does: the same password file and database, and nothing held in memory. */
  const reopen = async () => {
    auth.close();
    db.close();
    db = openDatabase(database);
    auth = await open();
    return auth;
  };
  return { auth, clock, authFile, reopen, db: () => db };
}

async function signIn(auth: PasswordAuth, origin = ORIGIN) {
  const anonymous = auth.createAnonymousSession(origin);
  const session = await auth.authenticate(anonymous.id, "pa55word", origin);
  assert.ok(session);
  return session;
}

test("a sign-in used every 29 days lasts 90 days, and one idle for 30 days ends", async (t) => {
  const { auth, clock } = await clockedAuth(t);
  const start = clock.now;
  const used = await signIn(auth);
  const idle = await signIn(auth);
  clock.now = start + 29 * DAY;
  assert.ok(auth.getSession(used.id, ORIGIN));
  const peeked = await signIn(auth);
  clock.now = start + 30 * DAY;
  assert.equal(auth.getSession(idle.id, ORIGIN), undefined);
  clock.now = start + 45 * DAY;
  assert.ok(auth.peekSession(peeked.id, ORIGIN)); // peeking does not refresh
  clock.now = start + 58 * DAY;
  assert.ok(auth.getSession(used.id, ORIGIN));
  clock.now = start + 59 * DAY;
  assert.equal(auth.getSession(peeked.id, ORIGIN), undefined);
  assert.ok(auth.getSession(used.id, ORIGIN));
  clock.now = start + 87 * DAY;
  assert.ok(auth.getSession(used.id, ORIGIN));
  clock.now = start + 89 * DAY;
  assert.ok(auth.getSession(used.id, ORIGIN));
  clock.now = start + 90 * DAY;
  assert.equal(auth.getSession(used.id, ORIGIN), undefined);
});

test("a full table of sign-ins still takes new sessions by dropping the least recently used sign-in", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cab-auth-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const authFile = join(dir, "auth.json");
  await PasswordAuth.initialize(authFile, "pa55word");
  const verifier = Buffer.from(
    (JSON.parse(await readFile(authFile, "utf8")) as { verifier: string })
      .verifier,
    "base64url",
  );
  const clock = { now: 1_000_000 };
  // The real sign-in path, with the 256 scrypt derivations replaced by the stored verifier.
  const db = openDatabase(":memory:");
  const auth = await PasswordAuth.open({
    authFile,
    db,
    origins: [ORIGIN],
    now: () => clock.now,
    derivePassword: async () => verifier,
  });
  t.after(() => auth.close());
  const held = [];
  for (let i = 0; i < 256; i += 1) {
    clock.now += 1_000;
    held.push(await signIn(auth));
  }
  clock.now += 1_000;
  assert.ok(auth.getSession(held[0]!.id, ORIGIN)); // now the most recently used
  clock.now += 1_000;
  const anonymous = auth.createAnonymousSession(ORIGIN);
  assert.ok(auth.peekSession(anonymous.id, ORIGIN));
  assert.equal(auth.peekSession(held[1]!.id, ORIGIN), undefined);
  assert.ok(auth.peekSession(held[0]!.id, ORIGIN));
  clock.now += 1_000;
  const next = await auth.authenticate(anonymous.id, "pa55word", ORIGIN);
  assert.ok(next);
  assert.ok(auth.peekSession(held[2]!.id, ORIGIN));
  assert.ok(auth.peekSession(next.id, ORIGIN));
  // Evicted sign-ins leave no row for a restart to bring back.
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sessions").get()!.n, 256);
});

test("a sign-in keeps its cookie, CSRF token and origin across a restart, and a sign-out stays signed out", async (t) => {
  const { auth, reopen, db } = await clockedAuth(t);
  const kept = await signIn(auth);
  const signedOut = await signIn(auth);
  auth.logout(signedOut.id, ORIGIN);
  const restarted = await reopen();
  assert.deepEqual(restarted.getSession(kept.id, ORIGIN), kept);
  assert.ok(restarted.validateCsrf(kept.id, kept.csrfToken, ORIGIN));
  assert.equal(restarted.getSession(kept.id, OTHER), undefined);
  assert.equal(restarted.getSession(signedOut.id, ORIGIN), undefined);
  const stored = JSON.stringify(db().prepare("SELECT * FROM sessions").all());
  assert.ok(!stored.includes(kept.id));
  assert.ok(!stored.includes(kept.csrfToken));
});

test("the idle and 90-day limits hold across restarts", async (t) => {
  const { auth, clock, reopen } = await clockedAuth(t);
  const start = clock.now;
  const used = await signIn(auth);
  const idle = await signIn(auth);
  clock.now = start + 29 * DAY;
  assert.ok(auth.getSession(used.id, ORIGIN));
  clock.now = start + 30 * DAY;
  let restarted = await reopen();
  assert.equal(restarted.getSession(idle.id, ORIGIN), undefined);
  for (const day of [58, 87, 89]) {
    clock.now = start + day * DAY;
    restarted = await reopen();
    assert.ok(restarted.getSession(used.id, ORIGIN), `day ${day}`);
  }
  clock.now = start + 90 * DAY;
  restarted = await reopen();
  assert.equal(restarted.getSession(used.id, ORIGIN), undefined);
});

test("last use is saved at most hourly, so a restart shortens a sign-in by under an hour and never lengthens it", async (t) => {
  const { auth, clock, reopen, db } = await clockedAuth(t);
  const hour = 60 * 60 * 1_000;
  const start = clock.now;
  const session = await signIn(auth);
  const writes = () => db().prepare("SELECT total_changes() AS n").get()!.n;
  const before = writes();
  clock.now = start + hour - 1;
  assert.ok(auth.getSession(session.id, ORIGIN));
  assert.equal(writes(), before);
  clock.now = start + hour;
  assert.ok(auth.getSession(session.id, ORIGIN));
  assert.notEqual(writes(), before);
  clock.now = start + hour + 30 * DAY;
  const restarted = await reopen();
  assert.equal(restarted.getSession(session.id, ORIGIN), undefined);
});

test("a changed password ends earlier sign-ins at the next restart", async (t) => {
  const { auth, authFile, reopen, db } = await clockedAuth(t);
  const session = await signIn(auth);
  await PasswordAuth.initialize(authFile, "pa55word", { replace: true });
  assert.ok(auth.getSession(session.id, ORIGIN));
  const restarted = await reopen();
  assert.equal(restarted.getSession(session.id, ORIGIN), undefined);
  assert.deepEqual(db().prepare("SELECT * FROM sessions").all(), []);
});

test("Sign out everywhere keeps the caller and ends sign-ins on every origin, over a restart too", async (t) => {
  const { auth, reopen } = await clockedAuth(t);
  const caller = await signIn(auth);
  const same = await signIn(auth);
  const elsewhere = await signIn(auth, OTHER);
  auth.logoutOthers(caller.id, ORIGIN);
  const check = (held: PasswordAuth) => {
    assert.ok(held.getSession(caller.id, ORIGIN));
    assert.equal(held.getSession(same.id, ORIGIN), undefined);
    assert.equal(held.getSession(elsewhere.id, OTHER), undefined);
  };
  check(auth);
  check(await reopen());
});

test("a browser's cookie and CSRF token still work after the service restarts", async (t) => {
  const fixture = await createFixture(t);
  const web = await fixture.startWeb();
  const client = await sessionClient(web);
  await fixture.reopen();
  // The same port, so the same origin the sign-in was made through.
  await fixture.startWeb(Number(new URL(web.origin).port));
  assert.equal((await client.get("/api/assistant/v1/inbox")).status, 200);
  assert.equal((await client.post("/api/logout", {})).status, 200);
});

test("POST /api/logout-others needs a signed-in browser session and its CSRF token", async (t) => {
  const fixture = await createFixture(t);
  const web = await fixture.startWeb();
  const caller = await sessionClient(web);
  const other = await sessionClient(web);
  const { token } = fixture.service.credentials.issue({
    name: "agent",
    scope: "read-write",
  });
  const bearer = await fetch(`${web.origin}/api/logout-others`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: "{}",
  });
  assert.equal(bearer.status, 403);
  const forged = await caller.post(
    "/api/logout-others",
    {},
    { "x-csrf-token": other.csrf },
  );
  assert.equal(forged.status, 403);
  const missing = await fetch(`${web.origin}/api/logout-others`, {
    method: "POST",
    headers: {
      cookie: caller.cookie,
      origin: web.origin,
      "content-type": "application/json",
    },
    body: "{}",
  });
  assert.equal(missing.status, 403);
  assert.equal(await authenticated(await other.get("/api/session")), true);
  const ended = await caller.post("/api/logout-others", {});
  assert.equal(ended.status, 200);
  assert.equal(await authenticated(await other.get("/api/session")), false);
  assert.equal(await authenticated(await caller.get("/api/session")), true);
});

test("the session cookie lasts as long as the sign-in and stays HttpOnly and SameSite=Strict", async (t) => {
  const fixture = await createFixture(t);
  const web = await fixture.startWeb();
  const attributes = (response: Response) =>
    response.headers.get("set-cookie")?.split("; ").slice(1);
  const expected = ["Path=/", "Max-Age=7776000", "HttpOnly", "SameSite=Strict"];
  assert.deepEqual(
    attributes(await fetch(`${web.origin}/api/session`)),
    expected,
  );
  const anonymous = await fetch(`${web.origin}/api/session`);
  const login = await fetch(`${web.origin}/api/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: web.origin,
      cookie: setCookie(anonymous)!,
      "x-csrf-token": ((await anonymous.json()) as { csrfToken: string })
        .csrfToken,
    },
    body: JSON.stringify({ password: web.password }),
  });
  assert.equal(login.status, 200);
  assert.deepEqual(attributes(login), expected);
});

test("a refused password setup names no path or cause", async (t) => {
  const { authFile } = await clockedAuth(t);
  await assert.rejects(
    PasswordAuth.initialize(authFile, "other"),
    (error: Error) =>
      error.message === "Could not initialize assistant authentication" &&
      error.cause === undefined,
  );
});
