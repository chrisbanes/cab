import assert from "node:assert/strict";
import type { Page } from "playwright";
import { browserTest as test, createFixture } from "./fixtures.js";

/** Adds a field the app does not know to the service's reply for `url`. */
async function addFutureField(page: Page, url: string) {
  await page.route(url, async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), futureField: 1 },
    });
  });
}

test("the sign-in form appears when the session read carries a field the app does not know", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await addFutureField(page, "**/api/session");
  await page.goto(`${web.origin}/login`);
  await page.getByLabel("Password").waitFor();
});

// A refused-looking sign-in reply makes the app re-read the session, which would hide the refusal.
test("a sign-in is accepted without a session re-read when its reply carries a field the app does not know", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await addFutureField(page, "**/api/login");
  let sessionReads = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/session") sessionReads++;
  });
  await page.goto(`${web.origin}/login`);
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator("main.page h1").waitFor();
  assert.equal(sessionReads, 1);
});
