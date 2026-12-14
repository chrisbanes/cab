import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import {
  browserTest as test,
  sessionClient,
  signedInPage,
  until,
} from "./fixtures.js";

const focused = (page: Page) =>
  page.evaluate(() => ({
    id: document.activeElement?.id ?? "",
    text: document.activeElement?.textContent ?? "",
  }));

test("a created thread's first message is attributed to the run it came from, and Came from and Started links reach each other by keyboard", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const source = (
    await f.service.assistant.start(
      { commandId: randomUUID(), text: "Plan the Tokyo trip" },
      f.service.access(),
    )
  ).response.thread;
  await until(() => f.runtime.turns === 1);
  const result = f.runtime.createTask(1, {
    key: "visa",
    title: "Check the visa rules for Japan",
    brief: "Find whether a UK passport holder needs a visa.",
  });
  assert.equal(result.success, true);
  await until(() => f.runtime.turns === 2);
  f.runtime.reply(1, "Started a task for the visa.");
  const created = f.db
    .prepare(
      "SELECT o.taskId, t.threadId FROM task_origins o JOIN tasks t ON t.id = o.taskId",
    )
    .get() as { taskId: string; threadId: string };

  // The first message is the agent's, never shown as the operator's own words.
  await page.goto(`${web.origin}/threads/${created.threadId}`);
  const first = page
    .getByRole("list", { name: "Messages" })
    .getByRole("listitem")
    .first();
  await first.getByText("Find whether a UK passport holder").waitFor();
  assert.equal(await first.getAttribute("data-author"), "agent");
  await first.getByText("An agent", { exact: true }).waitFor();
  assert.equal(await first.getByText("You", { exact: true }).count(), 0);
  const cameFrom = first.getByRole("link", {
    name: "Came from Plan the Tokyo trip",
  });
  await cameFrom.waitFor();

  // Tab reaches it from the task link before it, and Enter opens the originating task.
  await first.getByRole("link", { name: "Task 1" }).focus();
  await page.keyboard.press("Tab");
  assert.equal((await focused(page)).text, "Came from Plan the Tokyo trip");
  await page.keyboard.press("Enter");
  await until(
    async () => (await focused(page)).id === `task-${source.tasks[0]!.id}`,
  );
  assert.match(page.url(), new RegExp(`/threads/${source.id}\\?task=`));

  // The originating task lists what its run started; Tab and Enter lead back.
  await page.keyboard.press("Tab");
  assert.equal(
    (await focused(page)).text,
    "Started Check the visa rules for Japan",
  );
  await page.keyboard.press("Enter");
  await until(
    async () => (await focused(page)).id === `task-${created.taskId}`,
  );
  assert.match(page.url(), new RegExp(`/threads/${created.threadId}`));
});

test("a watch's run history lists the tasks each run started", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const client = await sessionClient(web);
  const home = (
    await f.service.assistant.start(
      { commandId: randomUUID(), text: "Track the release" },
      f.service.access(),
    )
  ).response.thread;
  await until(() => f.runtime.turns === 1);
  f.runtime.reply(1, "Tracking.");
  const response = await client.post("/api/assistant/v1/watches", {
    commandId: randomUUID(),
    homeThreadId: home.id,
    instruction: "Check the release status",
    intervalMinutes: 60,
  });
  assert.equal(response.status, 201);
  const { watch } = (await response.json()) as { watch: { id: string } };
  // Due now, as if its interval had passed.
  f.db.prepare("UPDATE watches SET nextDueAt = 0").run();
  f.service.watches.tick();
  await until(() => f.runtime.turns === 2);
  assert.equal(
    f.runtime.createTask(2, {
      key: "notes",
      title: "Write the release notes",
      brief: "Draft them from the changelog.",
    }).success,
    true,
  );
  await until(() => f.runtime.turns === 3);

  await page.goto(`${web.origin}/automations/${watch.id}`);
  const started = page
    .getByRole("region", { name: "Runs" })
    .getByRole("link", { name: "Started Write the release notes" });
  await started.waitFor();
  await started.click();
  await page
    .getByRole("link", { name: /^Came from Track the release/ })
    .waitFor();
  await page.getByRole("link", { name: "Watch", exact: true }).waitFor();
});
