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
