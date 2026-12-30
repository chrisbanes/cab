import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import {
  browserTest as test,
  createFixture,
  signedInPage,
  signIn,
  until,
} from "./fixtures.js";

/** A promise and the function that settles it, so a route can hold until the test says so. */
function latch() {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, released };
}

test("concurrent 401s during a sign-out cause one session read, and a later sign-in is not undone by it", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser, "/threads");
  // An open thread polls the list and itself, so several assistant calls are in flight at once.
  const { thread } = (
    await f.service.assistant.start(
      { commandId: randomUUID(), text: "Plan the move" },
      f.service.access(),
    )
  ).response;
  await page.goto(`${web.origin}/threads/${thread.id}`);
  await page
    .getByRole("heading", { level: 1, name: "Plan the move" })
    .waitFor();
  const unauthorised = latch();
  const logoutDone = latch();
  const logoutAnswer = latch();
  const expiryRead = latch();
  const expiryAnswer = latch();
  const probed = latch();
  const sessionReads: string[] = [];
  const callsWaiting: string[] = [];
  let callsAnswered = false;
  // Assistant calls wait, then all meet the ended session together; later calls pass.
  await page.route("**/api/assistant/v1/**", async (route) => {
    if (callsAnswered) return route.continue();
    callsWaiting.push(route.request().url());
    await unauthorised.released;
    await route.fulfill({ status: 401, json: {} });
  });
  // The sign-out reaches the server, but its answer is held back from the app.
  await page.route("**/api/logout", async (route) => {
    const response = await route.fetch();
    logoutDone.release();
    await logoutAnswer.released;
    await route.fulfill({ response });
  });
  // The expiry's read is made before the sign-in, with the ended session's cookie, and held.
  await page.route("**/api/session", async (route) => {
    sessionReads.push(route.request().url());
    if (sessionReads.length > 1) return route.continue();
    const response = await route.fetch();
    expiryRead.release();
    await expiryAnswer.released;
    await route.fulfill({ response });
  });
  // Calls reach routes in the order the page made them, so this one marks a point after them.
  await page.route("**/api/probe", async (route) => {
    probed.release();
    await route.fulfill({ status: 204 });
  });
  await until(() => callsWaiting.length >= 2, 15_000);
  await page.getByRole("button", { name: "Sign out" }).click();
  await logoutDone.released;
  callsAnswered = true;
  unauthorised.release();
  await expiryRead.released;
  // The sign-out finishes while the expiry's read is still out; it removes the thread under the
  // form, and its own read of the session must wait for the one in flight.
  logoutAnswer.release();
  await page
    .getByRole("heading", { level: 1, name: "Plan the move" })
    .waitFor({ state: "detached" });
  await page.evaluate(() => fetch("/api/probe"));
  await probed.released;
  assert.equal(sessionReads.length, 1);
  expiryAnswer.release();
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByLabel("Password").waitFor({ state: "detached" });
  // A call after the sign-in succeeds, so the session the sign-in set is still the browser's.
  await page.waitForResponse(
    (r) => r.url().includes("/api/assistant/v1/") && r.ok(),
  );
  assert.equal(await page.getByLabel("Password").count(), 0);
  assert.equal(sessionReads.length, 2);
});

/** Two tabs of one browser, both showing the sign-in form; the second tab then signs in. */
async function twoTabsOneSignedIn(
  t: Parameters<typeof createFixture>[0],
  browser: Parameters<typeof signedInPage>[1],
) {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const context = await browser.newContext();
  const a = await context.newPage();
  const b = await context.newPage();
  a.setDefaultTimeout(5000);
  b.setDefaultTimeout(5000);
  await a.goto(`${web.origin}/login`);
  await a.getByLabel("Password").waitFor();
  await signIn(b, web, "/login");
  const logins = { count: 0 };
  a.on("request", (r) => {
    if (r.url().endsWith("/api/login")) logins.count++;
  });
  await a.evaluate(() => {
    (window as unknown as { sameDocument: boolean }).sameDocument = true;
  });
  return { web, a, logins };
}

for (const [name, wrong] of [
  [
    "a correct password in a tab left open before another tab signed in succeeds on one attempt",
    false,
  ],
  [
    "a wrong password in a tab left open before another tab signed in still ends signed in, as the session is already authenticated",
    true,
  ],
] as const) {
  test(name, async (t, browser) => {
    const { web, a, logins } = await twoTabsOneSignedIn(t, browser);
    // Hold the re-read after the refusal: the form is pending, with no failure shown yet.
    const reread = latch();
    const rereadStarted = latch();
    await a.route("**/api/session", async (route) => {
      const response = await route.fetch();
      rereadStarted.release();
      await reread.released;
      await route.fulfill({ response });
    });
    await a
      .getByLabel("Password")
      .fill(wrong ? "not-the-password" : web.password);
    await a.getByRole("button", { name: "Sign in", exact: true }).click();
    await rereadStarted.released;
    assert.equal(await a.getByRole("alert").count(), 0);
    reread.release();
    await a.locator("main.page h1").waitFor();
    await a.waitForURL("**/today");
    assert.equal(logins.count, 1);
    assert.equal(
      await a.evaluate(
        () => (window as unknown as { sameDocument?: boolean }).sameDocument,
      ),
      true,
    );
    assert.equal(await a.getByRole("alert").count(), 0);
  });
}

test("a refused sign-in shows one generic error, and the correct password then succeeds", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(`${web.origin}/login`);
  await page.getByLabel("Password").fill("not-the-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page
    .getByRole("alert")
    .getByText("Sign-in failed. Check the password and try again.")
    .waitFor();
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator("main.page h1").waitFor();
});

// Mirrors `sessionRequestTimeoutMs` in assistant/web/src/app.tsx.
const sessionRequestTimeoutMs = 10_000;

/**
 * Holds the page's next request to `url` and never answers it; with `reachServer`, the server
 * handles it first. The returned promise settles once the request is held.
 */
async function holdForever(page: Page, url: string, reachServer = false) {
  const held = latch();
  await page.route(
    url,
    async (route) => {
      if (reachServer) await route.fetch();
      held.release();
      await new Promise(() => {});
    },
    { times: 1 },
  );
  return held.released;
}

test("a session read that never settles gives up as unavailable, and Try again reaches the sign-in form", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.clock.install();
  const held = holdForever(page, "**/api/session");
  await page.goto(`${web.origin}/login`);
  await held;
  await page.getByRole("status").getByText("Loading sign-in…").waitFor();
  await page.clock.fastForward(sessionRequestTimeoutMs);
  await page
    .getByRole("alert")
    .getByText("Sign-in service unavailable.")
    .waitFor();
  await page.getByRole("button", { name: "Try again" }).click();
  await page.getByLabel("Password").waitFor();
});

test("a sign-in that never settles gives up as refused, with the form usable again", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.clock.install();
  await page.goto(`${web.origin}/login`);
  const held = holdForever(page, "**/api/login");
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await held;
  await page.clock.fastForward(sessionRequestTimeoutMs);
  await page
    .getByRole("alert")
    .getByText("Sign-in failed. Check the password and try again.")
    .waitFor();
  assert.equal(await page.getByLabel("Password").isEnabled(), true);
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator("main.page h1").waitFor();
});

test("a sign-out whose reply never arrives gives up and shows the sign-in form", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.clock.install();
  await signIn(page, web, "/today");
  // Assistant calls get no answer, so no 401 from the ended session reaches the form first.
  await page.route("**/api/assistant/v1/**", () => new Promise(() => {}));
  const held = holdForever(page, "**/api/logout", true);
  await page.getByRole("button", { name: "Sign out" }).click();
  await held;
  await page.clock.fastForward(sessionRequestTimeoutMs);
  await page.getByLabel("Password").waitFor();
});

const signOutIncomplete =
  "Couldn't sign out. You're still signed in. Try again.";

for (const how of ["fails", "never arrives"] as const)
  test(`a sign-out whose reply ${how} while the server keeps the session says so and stays signed in`, async (t, browser) => {
    const f = await createFixture(t);
    const web = await f.startWeb();
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.clock.install();
    await signIn(page, web, "/today");
    // The request never reaches the server, so the session stays.
    if (how === "fails")
      await page.route("**/api/logout", (route) => route.abort(), { times: 1 });
    const held =
      how === "never arrives" ? holdForever(page, "**/api/logout") : undefined;
    await page.getByRole("button", { name: "Sign out" }).click();
    if (held) {
      await held;
      await page.clock.fastForward(sessionRequestTimeoutMs);
    }
    await page.getByRole("alert").getByText(signOutIncomplete).waitFor();
    assert.equal(
      await page.getByRole("button", { name: "Sign out" }).isEnabled(),
      true,
    );
    assert.equal(await page.getByLabel("Password").count(), 0);
    await page.locator("main.page h1").waitFor();
    // The next attempt clears the message while it is in flight.
    const reached = latch();
    const answer = latch();
    await page.route("**/api/logout", async (route) => {
      reached.release();
      await answer.released;
      await route.continue();
    });
    await page.getByRole("button", { name: "Sign out" }).click();
    await reached.released;
    assert.equal(await page.getByText(signOutIncomplete).count(), 0);
    answer.release();
    await page.getByLabel("Password").waitFor();
  });

test("a sign-out that did not complete, then ended by a revocation, discards the kept workspace", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const { thread } = (
    await f.service.assistant.start(
      { commandId: randomUUID(), text: "Plan the move" },
      f.service.access(),
    )
  ).response;
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await signIn(page, web, `/threads/${thread.id}`);
  const message = page
    .getByRole("region", { name: "Follow up" })
    .getByLabel("Message");
  await message.fill("Ask about the van");
  await page.route("**/api/logout", (route) => route.abort(), { times: 1 });
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByRole("alert").getByText(signOutIncomplete).waitFor();
  assert.equal(await message.inputValue(), "Ask about the van");
  // The abandoned sign-out's effect arrives later: the session ends elsewhere.
  const other = await context.newPage();
  other.setDefaultTimeout(5000);
  await other.goto(`${web.origin}/today`);
  await other.getByRole("button", { name: "Sign out" }).click();
  await other.getByLabel("Password").waitFor();
  await page.getByLabel("Password").waitFor({ timeout: 15_000 });
  // Not as an expiry: no notice, and the thread no longer shows under the form.
  assert.equal(await page.getByText("Your session ended.").count(), 0);
  // By its text, not its role: under the form the kept workspace is inert, so a role query
  // misses it either way.
  await page
    .locator("h1", { hasText: "Plan the move" })
    .waitFor({ state: "detached" });
  assert.equal(await message.count(), 0);
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await message.waitFor();
  assert.equal(await page.getByText(signOutIncomplete).count(), 0);
});

test("an incomplete sign-out whose re-read shows the session ended discards the workspace", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const { thread } = (
    await f.service.assistant.start(
      { commandId: randomUUID(), text: "Plan the move" },
      f.service.access(),
    )
  ).response;
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await pauseTimers(page);
  await signIn(page, web, `/threads/${thread.id}`);
  const planMove = page.locator("h1", { hasText: "Plan the move" });
  await planMove.waitFor();
  // The sign-out reaches the server, but its reply fails.
  await page.route(
    "**/api/logout",
    async (route) => {
      await route.fetch();
      await route.abort();
    },
    { times: 1 },
  );
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByLabel("Password").waitFor();
  // By its text, not its role: under the form the kept workspace is inert.
  await planMove.waitFor({ state: "detached" });
  assert.equal(await page.getByText(signOutIncomplete).count(), 0);
});

test("a 401 during an incomplete sign-out's re-read queues no second read under the form", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await pauseTimers(page);
  await signIn(page, web, "/today");
  const reread = latch();
  const rereadSent = latch();
  const probed = latch();
  let reads = 0;
  await page.route("**/api/logout", (route) => route.abort(), { times: 1 });
  // The first read is held before it reaches the server, so it finds the session ended.
  await page.route("**/api/session", async (route) => {
    if (reads++ === 0) {
      rereadSent.release();
      await reread.released;
    }
    await route.continue();
  });
  await page.route("**/api/probe", async (route) => {
    probed.release();
    await route.fulfill({ status: 204 });
  });
  await page.getByRole("button", { name: "Sign out" }).click();
  await rereadSent.released;
  const other = await context.newPage();
  other.setDefaultTimeout(5000);
  await other.goto(`${web.origin}/today`);
  await other.getByRole("button", { name: "Sign out" }).click();
  await other.getByLabel("Password").waitFor();
  // The re-read is out when a call is refused.
  const refused = page.waitForResponse(
    (r) => r.url().includes("/api/assistant/v1/") && r.status() === 401,
  );
  await page.getByRole("link", { name: "Threads" }).click();
  await refused;
  reread.release();
  await page.getByLabel("Password").waitFor();
  // A read queued behind the first would reach its route before this call's.
  await page.evaluate(() => fetch("/api/probe"));
  await probed.released;
  assert.equal(reads, 1);
  assert.equal(await page.getByText("Your session ended.").count(), 0);
});

test("an incomplete sign-out keeps Sign out disabled while it re-reads the session", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await pauseTimers(page);
  await signIn(page, web, "/today");
  const reread = latch();
  const rereadStarted = latch();
  await page.route("**/api/logout", (route) => route.abort(), { times: 1 });
  await page.route("**/api/session", async (route) => {
    const response = await route.fetch();
    rereadStarted.release();
    await reread.released;
    await route.fulfill({ response });
  });
  const signOut = page.getByRole("button", { name: "Sign out" });
  await signOut.click();
  await rereadStarted.released;
  assert.equal(await signOut.isDisabled(), true);
  reread.release();
  await page.getByRole("alert").getByText(signOutIncomplete).waitFor();
  assert.equal(await signOut.isEnabled(), true);
});

test("an incomplete sign-out that fails after the session ended hides the sign-in form before it reads again", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await pauseTimers(page);
  await signIn(page, web, "/today");
  const logoutSent = latch();
  const logoutFails = latch();
  await page.route("**/api/logout", async (route) => {
    logoutSent.release();
    await logoutFails.released;
    await route.abort();
  });
  let reread: ReturnType<typeof latch> | undefined;
  const rereadStarted = latch();
  await page.route("**/api/session", async (route) => {
    if (!reread) return route.continue();
    const response = await route.fetch();
    rereadStarted.release();
    await reread.released;
    await route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Sign out" }).click();
  await logoutSent.released;
  // The session ends elsewhere, and the next call shows the sign-in form.
  const other = await context.newPage();
  other.setDefaultTimeout(5000);
  await other.goto(`${web.origin}/today`);
  await other.getByRole("button", { name: "Sign out" }).click();
  await other.getByLabel("Password").waitFor();
  await page.getByRole("link", { name: "Threads" }).click();
  await page.getByLabel("Password").waitFor();
  // The sign-out's failure must not leave a usable form under a read that could replace the
  // cookie of a sign-in made there.
  reread = latch();
  logoutFails.release();
  await rereadStarted.released;
  assert.equal(await page.getByLabel("Password").count(), 0);
  reread.release();
  await page.getByLabel("Password").waitFor();
});

test("an incomplete sign-out whose re-read fails discards the workspace and shows the unavailable gate", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser, "/threads");
  const { thread } = (
    await f.service.assistant.start(
      { commandId: randomUUID(), text: "Plan the move" },
      f.service.access(),
    )
  ).response;
  await page.goto(`${web.origin}/threads/${thread.id}`);
  await page
    .getByRole("heading", { level: 1, name: "Plan the move" })
    .waitFor();
  await page.route("**/api/logout", (route) => route.abort(), { times: 1 });
  await page.route("**/api/session", (route) =>
    route.fulfill({ status: 503, json: {} }),
  );
  await page.getByRole("button", { name: "Sign out" }).click();
  await page
    .getByRole("alert")
    .getByText("Sign-in service unavailable.")
    .waitFor();
  // By its text, not its role: under the form the kept workspace is inert, so a role query
  // misses it either way.
  await page
    .locator("h1", { hasText: "Plan the move" })
    .waitFor({ state: "detached" });
  await page.unroute("**/api/session");
  // The aborted sign-out left the server's session, which Try again reads and signs in with.
  await page.getByRole("button", { name: "Try again" }).click();
  await page
    .getByRole("heading", { level: 1, name: "Plan the move" })
    .waitFor();
});

/** Pauses the page's timers before it loads, so polls never run and only the test makes calls. */
async function pauseTimers(page: Page) {
  const now = Date.now();
  await page.clock.install({ time: now - 1000 });
  await page.clock.pauseAt(now);
  // The change stream would make calls too.
  await page.route("**/api/assistant/v1/events", (route) => route.abort());
}

test("a sign-in made while a sign-out's reply is held stays signed in once that reply arrives", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await pauseTimers(page);
  await signIn(page, web, "/today");
  const logoutDone = latch();
  const logoutAnswer = latch();
  // The sign-out reaches the server, but its answer is held back from the app.
  await page.route("**/api/logout", async (route) => {
    const response = await route.fetch();
    logoutDone.release();
    await logoutAnswer.released;
    await route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Sign out" }).click();
  await logoutDone.released;
  // The ended session's next call is refused, which shows the sign-in form.
  await page.getByRole("link", { name: "Threads" }).click();
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator("main.page h1").waitFor();
  let sessionReads = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/session")) sessionReads++;
  });
  const replied = page.waitForResponse("**/api/logout");
  logoutAnswer.release();
  await replied;
  // A later call succeeds with the newer sign-in, and the sign-out's reply read nothing again.
  const called = page.waitForResponse(
    (r) => r.url().includes("/api/assistant/v1/") && r.ok(),
  );
  await page.getByRole("link", { name: "Today" }).click();
  await called;
  assert.equal(sessionReads, 0);
  assert.equal(await page.getByLabel("Password").count(), 0);
});

test("a refused sign-in whose re-read fails shows the generic error, the password then signs in, and a later expiry shows the sign-in form", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await pauseTimers(page);
  await page.goto(`${web.origin}/login`);
  await page.getByLabel("Password").waitFor();
  let failNext = false;
  let hold: ReturnType<typeof latch> | undefined;
  const held = latch();
  await page.route("**/api/session", async (route) => {
    if (failNext) {
      failNext = false;
      return route.fulfill({ status: 503, json: {} });
    }
    if (!hold) return route.continue();
    const response = await route.fetch();
    held.release();
    await hold.released;
    await route.fulfill({ response });
  });
  failNext = true;
  await page.getByLabel("Password").fill("not-the-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page
    .getByRole("alert")
    .getByText("Sign-in failed. Check the password and try again.")
    .waitFor();
  assert.equal(failNext, false);
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator("main.page h1").waitFor();
  // Another tab signs out, so this tab's next call is refused and its re-read is held.
  hold = latch();
  const other = await context.newPage();
  other.setDefaultTimeout(5000);
  await other.goto(`${web.origin}/today`);
  await other.getByRole("button", { name: "Sign out" }).click();
  await other.getByLabel("Password").waitFor();
  await page.getByRole("link", { name: "Threads" }).click();
  await held.released;
  // The earlier failed re-read no longer counts: the gate waits for this one.
  await page.getByRole("status").getByText("Loading sign-in…").waitFor();
  assert.equal(await page.getByText("Sign-in service unavailable.").count(), 0);
  hold.release();
  await page.getByText("Your session ended. Sign in to continue.").waitFor();
  await page.getByLabel("Password").waitFor();
});

test("a wrong password sent with a replaced session is sent once more, then refused, and the next submit signs in", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const context = await browser.newContext();
  const a = await context.newPage();
  const b = await context.newPage();
  a.setDefaultTimeout(5000);
  b.setDefaultTimeout(5000);
  await a.goto(`${web.origin}/login`);
  await a.getByLabel("Password").waitFor();
  // Another tab signs in and out, so the session this tab's form holds is gone.
  await signIn(b, web, "/login");
  await b.getByRole("button", { name: "Sign out" }).click();
  await b.getByLabel("Password").waitFor();
  let logins = 0;
  a.on("request", (r) => {
    if (r.url().endsWith("/api/login")) logins++;
  });
  await a.getByLabel("Password").fill("not-the-password");
  await a.getByRole("button", { name: "Sign in", exact: true }).click();
  await a
    .getByRole("alert")
    .getByText("Sign-in failed. Check the password and try again.")
    .waitFor();
  // Refused for its session, then for the password, which is never sent again by itself.
  assert.equal(logins, 2);
  await a.getByLabel("Password").fill(web.password);
  await a.getByRole("button", { name: "Sign in", exact: true }).click();
  await a.locator("main.page h1").waitFor();
  assert.equal(logins, 3);
});

/** Shows the sign-in form at /threads, then moves to /login within the page, so Back returns. */
async function loginAfterThreads(page: Page, web: { origin: string }) {
  await page.goto(`${web.origin}/threads`);
  await page.getByLabel("Password").waitFor();
  // The form has no links, so the move to /login is made as an in-app link would make it.
  await page.evaluate(() => {
    window.history.pushState(null, "", "/login");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
}

test("a refused sign-in whose re-read settles after the operator went back stays at that address", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const context = await browser.newContext();
  const a = await context.newPage();
  a.setDefaultTimeout(5000);
  await loginAfterThreads(a, web);
  // Another tab signs in, so this tab's sign-in is refused and its re-read finds the session.
  await signIn(await context.newPage(), web, "/login");
  const reread = latch();
  const rereadStarted = latch();
  await a.route("**/api/session", async (route) => {
    const response = await route.fetch();
    rereadStarted.release();
    await reread.released;
    await route.fulfill({ response });
  });
  await a.getByLabel("Password").fill(web.password);
  await a.getByRole("button", { name: "Sign in", exact: true }).click();
  await rereadStarted.released;
  await a.goBack();
  assert.equal(new URL(a.url()).pathname, "/threads");
  reread.release();
  await a.locator("main.page h1").waitFor();
  assert.equal(new URL(a.url()).pathname, "/threads");
});

test("a sign-in whose reply arrives after the operator went back stays at that address", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await loginAfterThreads(page, web);
  const reply = latch();
  const replied = latch();
  await page.route("**/api/login", async (route) => {
    const response = await route.fetch();
    replied.release();
    await reply.released;
    await route.fulfill({ response });
  });
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await replied.released;
  await page.goBack();
  assert.equal(new URL(page.url()).pathname, "/threads");
  reply.release();
  await page.locator("main.page h1").waitFor();
  assert.equal(new URL(page.url()).pathname, "/threads");
});

test("Sign out cannot be pressed again while a sign-out is in flight", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  // No poll can meet the ended session and show the form before the button is checked.
  await pauseTimers(page);
  await signIn(page, web, "/today");
  const answer = latch();
  const reached = latch();
  await page.route("**/api/logout", async (route) => {
    const response = await route.fetch();
    reached.release();
    await answer.released;
    await route.fulfill({ response });
  });
  const signOut = page.getByRole("button", { name: "Sign out" });
  await signOut.click();
  await reached.released;
  assert.equal(await signOut.isDisabled(), true);
  answer.release();
  await page.getByLabel("Password").waitFor();
});

test("Sign out is enabled again after a sign-out and a new sign-in, and works a second time", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await pauseTimers(page);
  await signIn(page, web, "/today");
  for (const again of [false, true]) {
    if (again) {
      await page.getByLabel("Password").fill(web.password);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await page.locator("main.page h1").waitFor();
    }
    const signOut = page.getByRole("button", { name: "Sign out" });
    assert.equal(await signOut.isEnabled(), true);
    await signOut.click();
    await page.getByLabel("Password").waitFor();
  }
});

test("unsent drafts survive a session that ended elsewhere, and an explicit Sign out forgets them all", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const { thread } = (
    await f.service.assistant.start(
      { commandId: randomUUID(), text: "Watch supplier prices" },
      f.service.access(),
    )
  ).response;
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await pauseTimers(page);
  await signIn(page, web, "/threads/new");
  const newThread = page.getByLabel("Message");
  await newThread.fill("Book a table for Friday");
  await page.goto(`${web.origin}/threads/${thread.id}`);
  const followUp = page
    .getByRole("region", { name: "Follow up" })
    .getByLabel("Message");
  await followUp.fill("Ask about the van");
  await page.getByRole("link", { name: "Watch this thread" }).click();
  const instruction = page.getByLabel("Instruction");
  await instruction.fill("Check supplier prices");
  const watchUrl = page.url();
  // Each draft is read where it lives, from a fresh load of the tab.
  const drafts = async () => {
    await page.goto(`${web.origin}/threads/new`);
    const first = await newThread.inputValue();
    await page.goto(`${web.origin}/threads/${thread.id}`);
    const second = await followUp.inputValue();
    await page.goto(watchUrl);
    return [first, second, await instruction.inputValue()];
  };
  const stored = () =>
    page.evaluate(() =>
      Object.keys(sessionStorage).filter(
        (key) =>
          key.startsWith("cab.assistant.thread-composer.v1") ||
          key.startsWith("cab.assistant.watch-create.v1"),
      ),
    );
  const signInAgain = async () => {
    await page.getByLabel("Password").waitFor({ timeout: 15_000 });
    await page.getByLabel("Password").fill(web.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.locator("main.page h1").waitFor();
  };

  // The session ends in another tab: this tab takes it as an expiry and keeps its drafts.
  const other = await context.newPage();
  other.setDefaultTimeout(5000);
  await other.goto(`${web.origin}/today`);
  await other.getByRole("button", { name: "Sign out" }).click();
  await other.getByLabel("Password").waitFor();
  // This tab's next call is refused.
  await page.getByRole("link", { name: "Threads", exact: true }).click();
  await signInAgain();
  assert.deepEqual(await drafts(), [
    "Book a table for Friday",
    "Ask about the van",
    "Check supplier prices",
  ]);

  // An explicit Sign out in this tab forgets every one of them.
  await page.getByRole("button", { name: "Sign out" }).click();
  await signInAgain();
  assert.deepEqual(await drafts(), ["", "", ""]);
  assert.deepEqual(await stored(), []);
});
