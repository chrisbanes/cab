import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Request } from "playwright";
import { browserTest as test, signedInPage, until } from "./fixtures.js";

/** A promise and the function that settles it, for holding a route until the test says so. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

test("a session read from before a sign-out cannot replace the sign-in that followed it", async (t, browser) => {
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
  const answer401 = gate();
  const logoutAnswered = gate();
  const logoutHeld = gate();
  const staleHeld = gate();
  const staleFetched = gate();
  const sessionReads: string[] = [];
  const held: string[] = [];
  let answered = false;
  let staleRequest: Request | undefined;
  // Assistant calls wait, then all meet the ended session together.
  await page.route("**/api/assistant/v1/**", async (route) => {
    if (answered) return route.continue();
    held.push(route.request().url());
    await answer401.opened;
    await route.fulfill({ status: 401, json: {} });
  });
  // The sign-out reaches the server, but its answer is held back from the app.
  await page.route("**/api/logout", async (route) => {
    const response = await route.fetch();
    logoutAnswered.open();
    await logoutHeld.opened;
    await route.fulfill({ response });
  });
  // The first read (the expiry's) is fetched before the sign-in, then held until after it.
  await page.route("**/api/session", async (route) => {
    sessionReads.push(route.request().url());
    if (sessionReads.length > 1) return route.continue();
    staleRequest = route.request();
    const response = await route.fetch();
    staleFetched.open();
    await staleHeld.opened;
    await route.fulfill({ response });
  });
  await until(() => held.length >= 2, 15_000);
  await page.getByRole("button", { name: "Sign out" }).click();
  await logoutAnswered.opened;
  answered = true;
  answer401.open();
  await staleFetched.opened;
  logoutHeld.open();
  // The sign-out's own read passes, so the form shows; sign in through it.
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByLabel("Password").waitFor({ state: "detached" });
  const delivered = page.waitForEvent(
    "requestfinished",
    (request) => request === staleRequest,
  );
  staleHeld.open();
  await delivered;
  // Let the app apply the stale answer, then check it did not sign the page out.
  await page.evaluate(
    () =>
      new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
  assert.equal(await page.getByLabel("Password").count(), 0);
  await page.getByRole("button", { name: "Sign out" }).waitFor();
  assert.equal(sessionReads.length, 2);
});
