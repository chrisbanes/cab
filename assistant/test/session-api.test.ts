import assert from "node:assert/strict";
import { test } from "node:test";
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
