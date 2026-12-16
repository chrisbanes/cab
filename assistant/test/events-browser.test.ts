import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { browserTest as test, type Fixture, signedInPage } from "./fixtures.js";

/** Asks an outside decision through the API, as an agent outside cab does. */
async function askFromOutside(
  f: Fixture,
  origin: string,
  question: string,
): Promise<string> {
  const { token } = f.service.credentials.issue({
    name: `Bot ${randomUUID().slice(0, 8)}`,
    scope: "read-write",
  });
  const response = await fetch(`${origin}/api/assistant/v1/decisions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ commandId: randomUUID(), question }),
  });
  assert.equal(response.status, 201);
  return ((await response.json()) as { decision: { id: string } }).decision.id;
}

/** Opens Today with the page's clock paused, so no poll timer fires unless the test runs it. */
async function frozenToday(page: Page, origin: string) {
  await page.clock.install();
  await page.goto(`${origin}/today`);
  await page.locator("main.page h1").waitFor();
  // A second ahead: never in the past, and well before the first 5 s poll.
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
}

test("an outside decision appears on an open Today without waiting for a poll", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const opened = page.waitForRequest("**/api/assistant/v1/events");
  await frozenToday(page, web.origin);
  await opened;
  await page.getByText("Nothing to decide.").waitFor();

  const id = await askFromOutside(f, web.origin, "Ship the release tonight?");
  await page
    .locator(`#decision-${id}`)
    .getByText("Ship the release tonight?")
    .waitFor({ timeout: 2000 });
});

test("without the change stream, Today still shows a change at the next poll and keeps a draft", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  await page.route("**/api/assistant/v1/events", (route) => route.abort());
  const first = await askFromOutside(f, web.origin, "Which train?");
  await frozenToday(page, web.origin);
  const card = page.locator(`#decision-${first}`);
  await card.getByLabel("Answer").fill("The 9:15");

  const second = await askFromOutside(f, web.origin, "Which hotel?");
  await page.clock.runFor(5000);
  await page.locator(`#decision-${second}`).getByText("Which hotel?").waitFor();
  assert.equal(await card.getByLabel("Answer").inputValue(), "The 9:15");
  assert.equal(await page.getByRole("alert").count(), 0);
});
