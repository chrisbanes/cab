import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { browserTest as test, signedInPage, until } from "./fixtures.js";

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
