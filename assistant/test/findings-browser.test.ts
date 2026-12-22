import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import {
  browserTest as test,
  sessionClient,
  signedInPage,
  until,
  untilTaskWorkSettles,
} from "./fixtures.js";

const focused = (page: Page) =>
  page.evaluate(() => ({
    id: document.activeElement?.id ?? "",
    text: document.activeElement?.textContent ?? "",
  }));

test("a filed finding shows where it came from, moves to another thread and back, and its replacement links to the withdrawn decision", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const client = await sessionClient(web);
  const start = async (text: string) => {
    const turn = f.runtime.turns + 1;
    const { response } = await f.service.assistant.start(
      { commandId: randomUUID(), text },
      f.service.access(),
    );
    await until(() => f.runtime.turns === turn);
    f.runtime.reply(turn, `Done: ${text}`);
    await untilTaskWorkSettles(f, response.thread.tasks[0]!.id);
    return response.thread;
  };
  const home = await start("Watch the mail for renewals");
  const insurance = await start("Insurance");
  const response = await client.post("/api/assistant/v1/watches", {
    commandId: randomUUID(),
    homeThreadId: home.id,
    instruction: "Check the mail for renewals",
    intervalMinutes: 60,
  });
  assert.equal(response.status, 201);
  const { watch } = (await response.json()) as { watch: { id: string } };
  // Due now, as if its interval had passed.
  f.db.prepare("UPDATE watches SET nextDueAt = 0").run();
  const occurrence = f.runtime.turns + 1;
  f.service.watches.tick();
  await until(() => f.runtime.turns === occurrence);

  /** The occurrence files a version of the renewal; its task asks and ends its turn. */
  const file = async (change: string, title: string, question: string) => {
    const turn = f.runtime.turns + 1;
    const result = f.runtime.fileFinding(occurrence, {
      subjects: ["https://insurer.example/policies/H-1001"],
      event: "renewal-2026",
      change,
      title,
      brief: "The home policy renews on 1 January.",
    });
    assert.equal(result.success, true, result.text);
    await until(() => f.runtime.turns === turn);
    const asked = f.runtime.ask(turn, { question });
    assert.equal(asked.success, true, asked.text);
    f.runtime.complete(turn);
    const { taskId, threadId } = f.db
      .prepare(
        "SELECT t.id AS taskId, t.threadId FROM runs r JOIN tasks t ON t.id = r.taskId WHERE r.turnId = ?",
      )
      .get(`fixture-turn-${turn}`) as { taskId: string; threadId: string };
    await untilTaskWorkSettles(f, taskId);
    return {
      taskId,
      threadId,
      decisionId: /decision ([0-9a-f-]{36})/.exec(asked.text)![1]!,
    };
  };
  const v1 = await file(
    "issued",
    "Renew the home insurance",
    "Should I renew with the same insurer?",
  );

  // Its thread says where it came from: the watch's run, and the watch.
  await page.goto(`${web.origin}/threads/${v1.threadId}`);
  const cameFrom = page.getByRole("link", {
    name: "Came from Watch the mail for renewals",
  });
  await cameFrom.waitFor();
  await page.getByRole("link", { name: "Watch", exact: true }).waitFor();
  assert.equal(
    await page
      .getByRole("link", { name: "Watch", exact: true })
      .getAttribute("href"),
    `/automations/${watch.id}`,
  );

  // Misfiled: the operator moves it to Insurance, which it reaches by the link left behind.
  const move = async (taskId: string, to: string) => {
    await page.getByRole("button", { name: "Move Task 1 to…" }).click();
    await page.locator(`#task-move-${taskId}`).selectOption({ label: to });
    await page.getByRole("button", { name: "Move", exact: true }).click();
  };
  await move(v1.taskId, "Insurance");
  const left = page.getByRole("link", {
    name: "Moved “Renew the home insurance” to Insurance",
  });
  await left.waitFor();
  await left.click();
  await until(async () => (await focused(page)).id === `task-${v1.taskId}`);
  assert.match(page.url(), new RegExp(`/threads/${insurance.id}\\?task=`));
  await page
    .getByRole("link", { name: "Moved from Renew the home insurance" })
    .first()
    .waitFor();
  // It keeps its origin wherever it is.
  await cameFrom.waitFor();

  // A changed version is filed where the event now is, and withdraws the earlier decision.
  const v2 = await file(
    "amended",
    "Renew at the amended price",
    "Should I accept the amended price?",
  );
  assert.equal(v2.threadId, insurance.id);
  await page.goto(`${web.origin}/threads/${insurance.id}`);
  const earlier = page.locator(`#decision-${v1.decisionId}`);
  await until(
    async () => (await earlier.getAttribute("data-status")) === "withdrawn",
  );
  const replaces = page
    .locator(`#decision-${v2.decisionId}`)
    .getByRole("link", { name: "Replaces an earlier decision" });
  await replaces.click();
  await until(
    async () => (await focused(page)).id === `decision-${v1.decisionId}`,
  );
  assert.match(page.url(), new RegExp(`\\?decision=${v1.decisionId}$`));

  // Today shows the replacement with the same link, and never the withdrawn decision.
  await page.goto(`${web.origin}/today`);
  await page.locator(`#decision-${v2.decisionId}`).waitFor();
  assert.equal(await page.locator(`#decision-${v1.decisionId}`).count(), 0);
  await page
    .locator(`#decision-${v2.decisionId}`)
    .getByRole("heading")
    .getByRole("button")
    .click();
  await page
    .locator(`#decision-${v2.decisionId}`)
    .getByRole("link", { name: "Replaces an earlier decision" })
    .waitFor();

  // Moving it back is another move; both are kept as history.
  await page.goto(`${web.origin}/threads/${insurance.id}?task=${v1.taskId}`);
  await until(async () => (await focused(page)).id === `task-${v1.taskId}`);
  await page.getByRole("button", { name: "Move Task 2 to…" }).click();
  await page
    .locator(`#task-move-${v1.taskId}`)
    .selectOption({ label: "Renew the home insurance" });
  await page.getByRole("button", { name: "Move", exact: true }).click();
  await page
    .getByRole("link", {
      name: "Moved “Renew the home insurance” to Renew the home insurance",
    })
    .waitFor();
});

test("an archived thread a finding's decision brought back to the Inbox offers Archive, which hides it again", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const start = async (text: string) => {
    const turn = f.runtime.turns + 1;
    const { response } = await f.service.assistant.start(
      { commandId: randomUUID(), text },
      f.service.access(),
    );
    await until(() => f.runtime.turns === turn);
    f.runtime.reply(turn, `Done: ${text}`);
    await untilTaskWorkSettles(f, response.thread.tasks[0]!.id);
    return response.thread;
  };
  const home = await start("Watch the mail for renewals");
  await start("Another subject");
  await f.service.watches.create(
    {
      commandId: randomUUID(),
      homeThreadId: home.id,
      instruction: "Check the mail for renewals",
      intervalMinutes: 60,
    },
    f.service.access(),
    () => {},
  );
  f.db.prepare("UPDATE watches SET nextDueAt = 0").run();
  const occurrence = f.runtime.turns + 1;
  f.service.watches.tick();
  await until(() => f.runtime.turns === occurrence);
  /** The occurrence files an event on the policy; its task asks if given a question. */
  const file = async (event: string, question?: string) => {
    const turn = f.runtime.turns + 1;
    const result = f.runtime.fileFinding(occurrence, {
      subjects: ["https://insurer.example/policies/H-1001"],
      event,
      change: "issued",
      title: "Renew the home insurance",
      brief: "The home policy renews on 1 January.",
    });
    assert.equal(result.success, true, result.text);
    await until(() => f.runtime.turns === turn);
    if (question) assert.equal(f.runtime.ask(turn, { question }).success, true);
    f.runtime.complete(turn);
    const { taskId, threadId } = f.db
      .prepare(
        "SELECT t.id AS taskId, t.threadId FROM runs r JOIN tasks t ON t.id = r.taskId WHERE r.turnId = ?",
      )
      .get(`fixture-turn-${turn}`) as { taskId: string; threadId: string };
    await untilTaskWorkSettles(f, taskId);
    return threadId;
  };
  const thread = await file("renewal-2026");
  await f.service.assistant.threadCommand(
    thread,
    "archive",
    { commandId: randomUUID() },
    f.service.access(),
    () => {},
  );
  const { archivedAt } = f.db
    .prepare("SELECT archivedAt FROM threads WHERE id = ?")
    .get(thread) as { archivedAt: number };
  await until(() => Date.now() > archivedAt);
  // A later finding on the same subject asks, which returns the thread to the Inbox.
  assert.equal(
    await file("price-rise", "Should I accept the higher renewal price?"),
    thread,
  );

  await page.goto(`${web.origin}/threads/${thread}`);
  const row = page
    .getByRole("list", { name: "Recent" })
    .getByRole("listitem")
    .filter({ hasText: "Renew the home insurance" });
  await row.waitFor();
  const attention = page.getByRole("region", { name: "Thread attention" });
  await attention.getByRole("button", { name: "Restore" }).waitFor();
  const archive = attention.getByRole("button", { name: "Archive" });
  await archive.click();
  await archive.waitFor({ state: "detached" });
  await attention.getByRole("button", { name: "Restore" }).waitFor();
  await page.getByRole("link", { name: "Threads" }).click();
  await page
    .getByRole("list", { name: "Recent" })
    .getByRole("listitem")
    .filter({ hasText: "Another subject" })
    .waitFor();
  await row.waitFor({ state: "detached" });
});
