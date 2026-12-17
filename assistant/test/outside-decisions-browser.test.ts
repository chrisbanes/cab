import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { browserTest as test, signedInPage } from "./fixtures.js";

test("an outside decision's thread names who asked and offers no move", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const { credential } = f.service.credentials.issue({
    name: "Build bot",
    scope: "read-write",
  });
  const { response } = await f.service.assistant.askFromOutside(
    credential.id,
    { commandId: randomUUID(), question: "Ship the release tonight?" },
    f.service.access(),
    () => {},
  );

  await page.goto(`${web.origin}/threads/${response.decision.threadId}`);
  const task = page.locator(`#task-${response.decision.taskId}`);
  await task
    .locator(".task-request", {
      hasText: "Asked from outside cab by Build bot",
    })
    .waitFor();
  assert.equal(
    await task
      .getByText("Withheld: cab can't show this message safely.")
      .count(),
    0,
  );
  assert.equal(
    await page.getByRole("button", { name: /^Move .* to…$/ }).count(),
    0,
  );
  // The decision card names who asked too.
  await page
    .locator(`#decision-${response.decision.id}`)
    .getByText("Asked from outside cab by Build bot")
    .waitFor();
});

test("an outside decision's card opens the source it was asked from", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const { credential } = f.service.credentials.issue({
    name: "Fantasy bot",
    scope: "read-write",
    apps: ["web"],
  });
  const url = `${web.origin}/today?from=fantasy-bot`;
  const { response } = await f.service.assistant.askFromOutside(
    credential.id,
    {
      commandId: randomUUID(),
      question: "Pick this week's captain?",
      source: { app: "web", url },
    },
    f.service.access(),
    () => {},
  );

  await page.reload();
  const card = page.locator(`#decision-${response.decision.id}`);
  await card.locator(".decision-source", { hasText: "Web" }).waitFor();
  const [opened] = await Promise.all([
    page.context().waitForEvent("page"),
    card.getByRole("link", { name: "Open in Web" }).click(),
  ]);
  await opened.waitForLoadState();
  assert.equal(opened.url(), url);
});
