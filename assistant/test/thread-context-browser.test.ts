import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import {
  browserTest as test,
  type Fixture,
  signedInPage,
  until,
} from "./fixtures.js";

async function start(f: Fixture, text: string) {
  return (
    await f.service.assistant.start(
      { commandId: randomUUID(), text },
      f.service.access(),
    )
  ).response.thread.id;
}

test("a thread added as context lasts for this request by default, and Remove takes it away for good", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  await start(f, "Household budget");
  const trip = await start(f, "Plan the holiday");
  await page.goto(`${web.origin}/threads/${trip}`);
  const context = page.getByRole("region", { name: "Context" });
  await context.getByText("The agent uses only this thread.").waitFor();
  await context.getByText("No wiki is configured.").waitFor();

  await context.getByLabel("Add a thread").selectOption("Household budget");
  assert.equal(
    await context.getByLabel("Keep for this thread").isChecked(),
    false,
  );
  await context.getByRole("button", { name: "Add" }).click();
  const linked = context.getByRole("list", { name: "Linked threads" });
  await linked.getByRole("link", { name: "Household budget" }).waitFor();
  await linked.getByText("This request only").waitFor();
  const [row] = f.db
    .prepare("SELECT id, lifetime, revokedAt FROM context_links")
    .all() as { id: string; lifetime: string; revokedAt: number | null }[];
  assert.equal(row?.lifetime, "request");

  // Every reread of the thread fails: the removal still shows, from the revoke's own answer,
  // and the failed reread says so with a way to try again.
  const threadPath = `**/api/assistant/v1/threads/${trip}`;
  await page.route(threadPath, (route) =>
    route.request().method() === "GET"
      ? route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "unavailable", message: "Service unavailable." },
          }),
        })
      : route.fallback(),
  );
  await linked
    .getByRole("button", { name: "Remove Household budget, This request only" })
    .click();
  await linked.waitFor({ state: "detached" });
  await context.getByText("The agent uses only this thread.").waitFor();
  const failed = page.getByRole("alert");
  await failed.getByText("Refresh failed.", { exact: false }).waitFor();
  assert.equal(
    await page.getByRole("list", { name: "Linked threads" }).count(),
    0,
  );
  await page.unroute(threadPath);
  await failed.getByRole("button", { name: "Try again" }).click();
  await failed.waitFor({ state: "detached" });
  assert.equal(
    await page.getByRole("list", { name: "Linked threads" }).count(),
    0,
  );
  await page.reload();
  await page
    .getByRole("region", { name: "Context" })
    .getByText("The agent uses only this thread.")
    .waitFor();
  assert.equal(
    await page.getByRole("list", { name: "Linked threads" }).count(),
    0,
  );
  assert.notEqual(
    (
      f.db
        .prepare("SELECT revokedAt FROM context_links WHERE id = ?")
        .get(row!.id) as { revokedAt: number | null }
    ).revokedAt,
    null,
  );
});

/** A signed-in page and two threads, the budget and the trip, each with its turn started. */
async function linkedTrip(
  t: Parameters<Parameters<typeof test>[1]>[0],
  browser: Parameters<Parameters<typeof test>[1]>[1],
) {
  const { f, web, page } = await signedInPage(t, browser);
  const budget = await start(f, "Household budget");
  const trip = await start(f, "Plan the holiday");
  await until(() => f.runtime.turns === 2);
  return { f, web, page, budget, trip };
}

const link = (f: Fixture, from: string, to: string, lifetime: string) =>
  f.service.assistant.link(
    from,
    { commandId: randomUUID(), threadId: to, lifetime },
    f.service.access(),
    () => {},
  );

/**
 * Holds the revoke's response once the service has answered it, until `release`; `captured`
 * resolves when it is held.
 */
async function holdRevoke(page: Page) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held!: () => void;
  const captured = new Promise<void>((resolve) => {
    held = resolve;
  });
  await page.route("**/context-links/*/revoke", async (route) => {
    const response = await route.fetch();
    held();
    await gate;
    await route.fulfill({ response });
  });
  return { captured, release };
}

const threadRead = (trip: string) => `**/api/assistant/v1/threads/${trip}`;

test("a removal answered late changes only the context, and keeps a draft typed meanwhile", async (t, browser) => {
  const { f, web, page, budget, trip } = await linkedTrip(t, browser);
  await link(f, trip, budget, "request");
  await page.goto(`${web.origin}/threads/${trip}`);
  const context = page.getByRole("region", { name: "Context" });
  const linked = context.getByRole("list", { name: "Linked threads" });
  await linked.getByRole("link", { name: "Household budget" }).waitFor();

  const revoke = await holdRevoke(page);
  await linked
    .getByRole("button", { name: "Remove Household budget, This request only" })
    .click();
  await revoke.captured;
  // The trip's turn, by its prompt: the two threads' turns start in no fixed order.
  const turn =
    f.runtime.prompts.findIndex((p) => p.endsWith("\n\nPlan the holiday")) + 1;
  assert.equal(
    f.runtime.ask(turn, { question: "Which train should I take?" }).success,
    true,
  );
  const answer = page.getByLabel("Answer");
  await answer.fill("The 9:15");

  // Rereads wait while the late response applies.
  let reads!: () => void;
  const readGate = new Promise<void>((resolve) => {
    reads = resolve;
  });
  await page.route(threadRead(trip), async (route) => {
    if (route.request().method() === "GET") await readGate;
    await route.fallback();
  });
  revoke.release();
  await linked.waitFor({ state: "detached" });
  await until(
    async () => await context.getByLabel("Keep for this thread").isEnabled(),
  );
  assert.equal(await answer.inputValue(), "The 9:15");
  const reread = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      response.url().endsWith(`/api/assistant/v1/threads/${trip}`),
  );
  reads();
  await reread;
  assert.equal(await answer.inputValue(), "The 9:15");
  assert.equal(await linked.count(), 0);
});

test("a removal answered late leaves a link added meanwhile elsewhere, even when the reread fails", async (t, browser) => {
  const { f, web, page, budget, trip } = await linkedTrip(t, browser);
  const renovation = await start(f, "Kitchen renovation");
  await link(f, trip, renovation, "request");
  await page.goto(`${web.origin}/threads/${trip}`);
  const context = page.getByRole("region", { name: "Context" });
  const linked = context.getByRole("list", { name: "Linked threads" });
  await linked.getByRole("link", { name: "Kitchen renovation" }).waitFor();
  await context.getByLabel("Add a thread").selectOption("Household budget");

  const revoke = await holdRevoke(page);
  await linked
    .getByRole("button", {
      name: "Remove Kitchen renovation, This request only",
    })
    .click();
  await revoke.captured;
  // Another client links the budget thread; a poll shows it.
  await link(f, trip, budget, "request");
  await linked.getByRole("link", { name: "Household budget" }).waitFor();
  // Every reread from here fails.
  await page.route(threadRead(trip), (route) =>
    route.request().method() === "GET"
      ? route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "unavailable", message: "Service unavailable." },
          }),
        })
      : route.fallback(),
  );
  revoke.release();
  await page
    .getByRole("alert")
    .getByText("Refresh failed.", { exact: false })
    .waitFor();
  await linked.getByRole("link", { name: "Kitchen renovation" }).waitFor({
    state: "detached",
  });
  assert.equal(
    await linked.getByRole("link", { name: "Household budget" }).count(),
    1,
  );
  await until(
    async () => await context.getByLabel("Keep for this thread").isEnabled(),
  );
  assert.equal(await context.getByLabel("Add a thread").inputValue(), "");
  assert.equal(
    await context.getByRole("button", { name: "Add" }).isDisabled(),
    true,
  );
});

test("a thread linked elsewhere while picked is no longer selected, so Add sends nothing", async (t, browser) => {
  const { f, web, page, budget, trip } = await linkedTrip(t, browser);
  await page.goto(`${web.origin}/threads/${trip}`);
  const context = page.getByRole("region", { name: "Context" });
  await context.getByLabel("Add a thread").selectOption("Household budget");
  await context.getByLabel("Keep for this thread").check();
  await link(f, trip, budget, "request");
  await context
    .getByRole("list", { name: "Linked threads" })
    .getByText("This request only")
    .waitFor();
  assert.equal(await context.getByLabel("Add a thread").inputValue(), "");
  assert.equal(
    await context.getByRole("button", { name: "Add" }).isDisabled(),
    true,
  );
  assert.equal(
    f.db.prepare("SELECT 1 FROM context_links WHERE lifetime = 'thread'").get(),
    undefined,
  );
});
