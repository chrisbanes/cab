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
  ).response.thread;
}

const focusedId = (page: Page) =>
  page.evaluate(() => document.activeElement?.id ?? "");

test("a follow-up sent from the thread page appears as its own task, and task links focus their task", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const hotel = await start(f, "Find a hotel in Lisbon");
  const hotelTask = hotel.tasks[0]!.id;
  await until(() => f.runtime.turns === 1);
  f.runtime.ask(1, { question: "What's your nightly budget?" });
  f.runtime.reply(1, "I need your budget first.");

  await page.goto(`${web.origin}/threads/${hotel.id}`);
  const tasks = page
    .getByRole("region", { name: "Tasks" })
    .getByRole("listitem");
  await tasks.first().getByText("Waiting").waitFor();
  const followUp = page.getByRole("region", { name: "Follow up" });
  await followUp.getByLabel("Message").fill("Research flights from London");
  await followUp.getByRole("button", { name: "Send" }).click();

  // The new task runs while the hotel task keeps waiting.
  await until(() => f.runtime.turns === 2);
  const second = tasks.nth(1);
  await second.getByText("Research flights from London").waitFor();
  await second.getByText("Running").waitFor();
  await tasks.first().getByText("Waiting").waitFor();
  assert.equal(await followUp.getByLabel("Message").inputValue(), "");
  f.runtime.reply(2, "BA500 at 9am is cheapest.");
  await second.getByText("Done").waitFor();
  await second.getByText("1 run").waitFor();
  await tasks.first().getByText("Waiting").waitFor();
  const flightsTask = (
    await f.service.assistant.read(hotel.id, f.service.access())
  ).thread.tasks[1]!.id;

  // Each message names its task; following the link focuses that task.
  const messages = page
    .getByRole("list", { name: "Messages" })
    .getByRole("listitem");
  await messages.nth(3).getByText("BA500 at 9am is cheapest.").waitFor();
  await messages.nth(3).getByRole("link", { name: "Task 2" }).click();
  await until(async () => (await focusedId(page)) === `task-${flightsTask}`);
  assert.match(page.url(), new RegExp(`\\?task=${flightsTask}$`));
  // Following the same link again focuses the task again.
  await messages.nth(3).getByRole("link", { name: "Task 2" }).click();
  await until(async () => (await focusedId(page)) === `task-${flightsTask}`);
  // So does a decision's.
  await page
    .getByRole("region", { name: "Decisions" })
    .getByRole("link", { name: "Task 1" })
    .click();
  await until(async () => (await focusedId(page)) === `task-${hotelTask}`);

  // A deep link focuses its task once the thread loads.
  await page.goto(`${web.origin}/threads/${hotel.id}?task=${flightsTask}`);
  await until(async () => (await focusedId(page)) === `task-${flightsTask}`);
});

test("each thread keeps its own follow-up draft across navigation, apart from New thread", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const hotel = await start(f, "Find a hotel");
  const dentist = await start(f, "Book the dentist");
  await page.goto(`${web.origin}/threads/${hotel.id}`);
  const message = page
    .getByRole("region", { name: "Follow up" })
    .getByLabel("Message");
  await message.fill("Near the station, please");

  await page.getByRole("link", { name: "Threads", exact: true }).click();
  await page.getByRole("link", { name: "Book the dentist" }).click();
  await page.getByRole("heading", { name: "Book the dentist" }).waitFor();
  assert.match(page.url(), new RegExp(`/threads/${dentist.id}$`));
  assert.equal(await message.inputValue(), "");
  await page.getByRole("link", { name: "New thread" }).click();
  await page.getByRole("heading", { name: "New thread" }).waitFor();
  assert.equal(await page.getByLabel("Message").inputValue(), "");

  await page.getByRole("link", { name: "Threads", exact: true }).click();
  await page.getByRole("link", { name: "Find a hotel" }).click();
  await page.getByRole("heading", { name: "Find a hotel" }).waitFor();
  assert.equal(await message.inputValue(), "Near the station, please");
});

test("each request in a thread can link the same thread for itself, and each Remove names its task", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const budget = await start(f, "Household budget");
  const trip = (
    await f.service.assistant.start(
      {
        commandId: randomUUID(),
        text: "Plan the holiday",
        context: [{ threadId: budget.id, lifetime: "request" }],
      },
      f.service.access(),
    )
  ).response.thread;
  await f.service.assistant.followUp(
    trip.id,
    { commandId: randomUUID(), text: "Book the flights" },
    f.service.access(),
  );
  await page.goto(`${web.origin}/threads/${trip.id}`);
  const context = page.getByRole("region", { name: "Context" });
  const linked = context.getByRole("list", { name: "Linked threads" });
  await linked
    .getByRole("button", {
      name: "Remove Household budget, This request only (Task 1)",
    })
    .waitFor();

  // Task 1's link does not apply to Task 2, so the budget is still offered for it.
  await context.getByLabel("Add a thread").selectOption("Household budget");
  await context.getByRole("button", { name: "Add" }).click();
  await linked
    .getByRole("button", {
      name: "Remove Household budget, This request only (Task 2)",
    })
    .waitFor();
  assert.equal(await linked.getByRole("listitem").count(), 2);
  // Now it applies to the next request, so it is no longer offered.
  assert.equal(
    await context
      .getByLabel("Add a thread")
      .getByRole("option", { name: "Household budget" })
      .count(),
    0,
  );
});

const linkCount = (f: Fixture) =>
  Number(
    (
      f.db.prepare("SELECT count(*) AS n FROM context_links").get() as {
        n: number;
      }
    ).n,
  );

test("a thread picked for a request is dropped once a new request starts, and nothing is added", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  await start(f, "Household budget");
  await until(() => f.runtime.turns === 1);
  const trip = await start(f, "Plan the holiday");
  await until(() => f.runtime.turns === 2);
  // An open question keeps the thread page polling.
  f.runtime.ask(2, { question: "Which month?" });
  f.runtime.reply(2, "Which month suits you?");
  await page.goto(`${web.origin}/threads/${trip.id}`);
  const context = page.getByRole("region", { name: "Context" });
  const add = context.getByRole("button", { name: "Add", exact: true });
  await context.getByText("For Task 1 only.").waitFor();
  await context.getByLabel("Add a thread").selectOption("Household budget");
  assert.equal(await add.isEnabled(), true);

  await f.service.assistant.followUp(
    trip.id,
    { commandId: randomUUID(), text: "Book the flights" },
    f.service.access(),
  );
  await context.getByText("A new request started. Choose again.").waitFor();
  await context.getByText("For Task 2 only.").waitFor();
  assert.equal(await context.getByLabel("Add a thread").inputValue(), "");
  assert.equal(await add.isDisabled(), true);
  assert.equal(linkCount(f), 0);
});

test("adding context for a request that has since changed is refused, then shows the new request to add for", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  await start(f, "Household budget");
  await until(() => f.runtime.turns === 1);
  const trip = await start(f, "Plan the holiday");
  await until(() => f.runtime.turns === 2);
  f.runtime.reply(2, "Planned.");
  await page.goto(`${web.origin}/threads/${trip.id}`);
  const tasks = page
    .getByRole("region", { name: "Tasks" })
    .getByRole("listitem");
  await tasks.first().getByText("Done").waitFor();

  // Reads wait, so the page does not see the follow-up until they go on.
  let reads!: () => void;
  const readGate = new Promise<void>((resolve) => {
    reads = resolve;
  });
  let held!: () => void;
  const readHeld = new Promise<void>((resolve) => {
    held = resolve;
  });
  const threadRead = `**/api/assistant/v1/threads/${trip.id}`;
  await page.route(threadRead, async (route) => {
    if (route.request().method() === "GET") {
      held();
      await readGate;
    }
    await route.fallback();
  });
  // A poll is held, so none in flight before the gate can read the follow-up.
  await readHeld;
  await f.service.assistant.followUp(
    trip.id,
    { commandId: randomUUID(), text: "Book the flights" },
    f.service.access(),
  );
  const context = page.getByRole("region", { name: "Context" });
  await context.getByLabel("Add a thread").selectOption("Household budget");
  await context.getByRole("button", { name: "Add", exact: true }).click();
  await context
    .getByText("This thread's current request has changed, or none is open.")
    .waitFor();
  reads();
  await page.unroute(threadRead);
  await tasks.nth(1).getByText("Book the flights").waitFor();
  await context.getByText("For Task 2 only.").waitFor();
  assert.equal(await context.getByLabel("Add a thread").inputValue(), "");
  assert.equal(linkCount(f), 0);

  // Task 2 runs, so the page polls: a pick for it, with Add focused, is dropped once Task 3
  // starts, the new status replaces the refusal and focus returns to the picker.
  const add = context.getByRole("button", { name: "Add", exact: true });
  await context.getByLabel("Add a thread").selectOption("Household budget");
  await add.focus();
  await f.service.assistant.followUp(
    trip.id,
    { commandId: randomUUID(), text: "Book the hotel" },
    f.service.access(),
  );
  const status = context.getByRole("status");
  await status.getByText("A new request started. Choose again.").waitFor();
  assert.equal(
    await status.getByText("This thread's current request has changed").count(),
    0,
  );
  await context.getByText("For Task 3 only.").waitFor();
  assert.equal(await add.isDisabled(), true);
  await until(async () => (await focusedId(page)) === "context-thread");
  assert.equal(linkCount(f), 0);

  await context.getByLabel("Add a thread").selectOption("Household budget");
  await add.click();
  await context
    .getByRole("button", { name: "This request only (Task 3)" })
    .waitFor();
  assert.equal(linkCount(f), 1);
});

test("an Add whose answer was lost keeps its explanation when a new request starts, and Retry links it for its own task", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  await start(f, "Household budget");
  await until(() => f.runtime.turns === 1);
  const trip = await start(f, "Plan the holiday");
  const task1 = trip.tasks[0]!.id;
  await until(() => f.runtime.turns === 2);
  // An open question keeps the thread page polling.
  f.runtime.ask(2, { question: "Which month?" });
  f.runtime.reply(2, "Which month suits you?");
  await page.goto(`${web.origin}/threads/${trip.id}`);
  const context = page.getByRole("region", { name: "Context" });
  await context.getByText("For Task 1 only.").waitFor();

  // The service records the link, but its answer never arrives.
  const linksPath = `**/api/assistant/v1/threads/${trip.id}/context-links`;
  const sent: unknown[] = [];
  await page.route(linksPath, async (route) => {
    sent.push(route.request().postDataJSON());
    await route.fetch();
    await route.abort();
  });
  await context.getByLabel("Add a thread").selectOption("Household budget");
  await context.getByRole("button", { name: "Add", exact: true }).click();
  const unknown = context.getByText("We couldn't confirm this change.", {
    exact: false,
  });
  await unknown.waitFor();
  assert.equal(linkCount(f), 1);

  await f.service.assistant.followUp(
    trip.id,
    { commandId: randomUUID(), text: "Book the flights" },
    f.service.access(),
  );
  await context.getByText("For Task 2 only.").waitFor();
  await unknown.waitFor();
  assert.equal(
    await context.getByText("A new request started. Choose again.").count(),
    0,
  );
  const retry = context.getByRole("button", { name: "Retry" });
  await retry.waitFor();
  await context.getByRole("button", { name: "Discard" }).waitFor();

  await page.unroute(linksPath);
  const replay = page.waitForRequest(
    (request) =>
      request.method() === "POST" && request.url().endsWith("/context-links"),
  );
  await retry.click();
  // The replay resends the original change: its key and the task it was meant for.
  const { commandId, taskId } = (await replay).postDataJSON() as {
    commandId: string;
    taskId: string;
  };
  const [original] = sent as { commandId: string; taskId: string }[];
  assert.equal(original!.taskId, task1);
  assert.deepEqual(
    { commandId, taskId },
    { commandId: original!.commandId, taskId: original!.taskId },
  );
  await retry.waitFor({ state: "detached" });
  await unknown.waitFor({ state: "detached" });
  await context
    .getByRole("button", { name: "This request only (Task 1)" })
    .waitFor();
  assert.deepEqual(
    f.db
      .prepare("SELECT taskId FROM context_links")
      .all()
      .map((row) => (row as { taskId: string }).taskId),
    [task1],
  );
});
