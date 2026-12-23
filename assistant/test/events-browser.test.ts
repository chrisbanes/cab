import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { browserTest as test, type Fixture, signedInPage } from "./fixtures.js";

/** Asks an outside decision, as an agent outside cab does; the page learns of it only by reading. */
async function askFromOutside(f: Fixture, question: string): Promise<string> {
  const { credential } = f.service.credentials.issue({
    name: "Build bot",
    scope: "read-write",
  });
  const { response } = await f.service.assistant.askFromOutside(
    credential.id,
    { commandId: randomUUID(), question },
    f.service.access(),
    () => {},
  );
  return response.decision.id;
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
  await page.getByText("Nothing needs you.").waitFor();

  const id = await askFromOutside(f, "Ship the release tonight?");
  await page
    .locator(`#decision-${id}`)
    .getByText("Ship the release tonight?")
    .waitFor({ timeout: 2000 });
});

test("without the change stream, Today still shows a change at the next poll and keeps a draft", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  await page.route("**/api/assistant/v1/events", (route) => route.abort());
  const first = await askFromOutside(f, "Which train?");
  await frozenToday(page, web.origin);
  const card = page.locator(`#decision-${first}`);
  await card.getByLabel("Answer").fill("The 9:15");

  const second = await askFromOutside(f, "Which hotel?");
  await page.clock.runFor(5000);
  // The poll brings it in, held behind the button while another question is open.
  const arrived = page.getByRole("button", { name: "1 new", exact: true });
  await arrived.waitFor();
  await arrived.click();
  await page
    .locator(`#today-row-${second}`)
    .getByText("Which hotel?")
    .waitFor();
  assert.equal(await card.getByLabel("Answer").inputValue(), "The 9:15");
  assert.equal(await page.getByRole("alert").count(), 0);
});
