import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import {
  browserTest as test,
  signedInPage,
  signIn,
  until,
} from "./fixtures.js";

const focused = (page: Page) =>
  page.evaluate(() => ({
    id: document.activeElement?.id ?? "",
    text: document.activeElement?.textContent ?? "",
  }));

/** From `task`'s Move to… button, picks `thread` and moves it, all by keyboard. */
async function moveByKeyboard(
  page: Page,
  task: { id: string; name: string },
  thread: string,
) {
  const taskId = task.id;
  await page.getByRole("button", { name: `Move ${task.name} to…` }).focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  assert.equal((await focused(page)).id, `task-move-${taskId}`);
  await page.locator(`#task-move-${taskId}`).selectOption({ label: thread });
  await page.keyboard.press("Tab");
  assert.equal((await focused(page)).text, "Move");
  await page.keyboard.press("Enter");
}

test("a task moves by keyboard, the link left behind leads to it, and moving it back shows in a fresh page", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const start = async (text: string, threadId?: string) => {
    const turn = f.runtime.turns + 1;
    const input = { commandId: randomUUID(), text };
    const { response } = threadId
      ? await f.service.assistant.followUp(threadId, input, f.service.access())
      : await f.service.assistant.start(input, f.service.access());
    await until(() => f.runtime.turns === turn);
    f.runtime.reply(turn, `Done: ${text}`);
    return response.thread;
  };
  const garden = await start("Plan the garden");
  const dentist = (await start("Book the dentist", garden.id)).tasks[1]!.id;
  const health = await start("Health");
  await until(
    () =>
      !f.db
        .prepare("SELECT 1 FROM runs WHERE state IN ('queued','running')")
        .get(),
  );

  // Only the misfiled task is moved; focus lands on the link it left behind.
  await page.goto(`${web.origin}/threads/${garden.id}`);
  await page.getByText("Done: Book the dentist").waitFor();
  assert.equal(
    await page.getByRole("button", { name: /^Move Task \d+ to…$/ }).count(),
    2,
  );
  await moveByKeyboard(page, { id: dentist, name: "Task 2" }, "Health");
  await until(
    async () =>
      (await focused(page)).text === "Moved “Book the dentist” to Health",
  );
  assert.equal(await page.getByText("Done: Book the dentist").count(), 0);

  // Following it opens the task in its new thread, which links back.
  await page.keyboard.press("Enter");
  await until(async () => (await focused(page)).id === `task-${dentist}`);
  assert.match(page.url(), new RegExp(`/threads/${health.id}\\?task=`));
  await page.getByText("Done: Book the dentist").waitFor();
  await page
    .getByRole("listitem")
    .filter({ has: page.locator(`#task-${dentist}-name`) })
    .getByRole("link", { name: "Moved from Plan the garden" })
    .waitFor();

  // Moving it back is another move.
  await moveByKeyboard(
    page,
    { id: dentist, name: "Task 2" },
    "Plan the garden",
  );
  await until(
    async () =>
      (await focused(page)).text ===
      "Moved “Book the dentist” to Plan the garden",
  );

  // A fresh page shows it home again, with both moves kept as history.
  const fresh = await browser.newPage();
  fresh.setDefaultTimeout(5000);
  await signIn(fresh, web, `/threads/${garden.id}`);
  await fresh.getByText("Done: Book the dentist").waitFor();
  await fresh
    .getByRole("link", { name: "Moved “Book the dentist” to Health" })
    .waitFor();
  await fresh
    .getByRole("link", { name: "Moved from Health" })
    .first()
    .waitFor();
});

/** Starts a thread, or follows one up, and lets its run reply. */
async function settled(
  f: Awaited<ReturnType<typeof signedInPage>>["f"],
  text: string,
  threadId?: string,
) {
  const turn = f.runtime.turns + 1;
  const input = { commandId: randomUUID(), text };
  const { response } = threadId
    ? await f.service.assistant.followUp(threadId, input, f.service.access())
    : await f.service.assistant.start(input, f.service.access());
  await until(() => f.runtime.turns === turn);
  f.runtime.reply(turn, `Done: ${text}`);
  await until(
    () =>
      !f.db
        .prepare("SELECT 1 FROM runs WHERE state IN ('queued','running')")
        .get(),
  );
  return response.thread;
}

test("moved-to entries before the same message show in their tasks' order, and a move doesn't take focus the operator moved elsewhere", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const home = await settled(f, "one");
  for (const text of ["two", "three", "four"]) await settled(f, text, home.id);
  const away = await settled(f, "Elsewhere");
  const tasks = (await f.service.assistant.read(home.id, f.service.access()))
    .thread.tasks;
  for (const task of [tasks[2]!, tasks[1]!])
    await f.service.assistant.moveTask(
      home.id,
      task.id,
      {
        commandId: randomUUID(),
        revision: (await f.service.assistant.read(home.id, f.service.access()))
          .thread.context.revision,
        to: { threadId: away.id },
      },
      f.service.access(),
      () => {},
    );

  await page.goto(`${web.origin}/threads/${home.id}`);
  const moved = page.getByRole("link", { name: /^Moved “/ });
  await moved.first().waitFor();
  assert.deepEqual(await moved.allTextContents(), [
    "Moved “two” to Elsewhere",
    "Moved “three” to Elsewhere",
  ]);

  // The read that shows the move is held while the operator goes to the composer.
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let holding = false;
  await page.route(`**/api/assistant/v1/threads/${home.id}`, async (route) => {
    if (holding) await held;
    await route.continue();
  });
  const four = tasks[3]!.id;
  await page.getByRole("button", { name: "Move Task 2 to…" }).click();
  await page.locator(`#task-move-${four}`).selectOption({ label: "Elsewhere" });
  holding = true;
  const sent = page.waitForResponse((response) =>
    response.url().endsWith(`/tasks/${four}/move`),
  );
  await page.getByRole("button", { name: "Move", exact: true }).click();
  await sent;
  await page.locator("#thread-message").focus();
  release();
  await page.getByRole("link", { name: "Moved “four” to Elsewhere" }).waitFor();
  assert.equal(
    await page.evaluate(() => document.activeElement?.id),
    "thread-message",
  );
});

test("an alert link from before its decision's task moved, twice, opens the decision in its current thread; an unknown decision stays put", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const turn = f.runtime.turns + 1;
  const { response } = await f.service.assistant.start(
    { commandId: randomUUID(), text: "Plan the trip" },
    f.service.access(),
  );
  const source = response.thread.id;
  await until(() => f.runtime.turns === turn);
  const asked = f.runtime.ask(turn, { question: "Which train?" });
  assert.equal(asked.success, true);
  const decisionId = /decision ([0-9a-f-]{36})/.exec(asked.text)?.[1] ?? "";
  f.runtime.reply(turn, "One choice first.");
  const taskId = response.thread.tasks[0]!.id;
  await until(
    () =>
      !f.db
        .prepare("SELECT 1 FROM runs WHERE state IN ('queued','running')")
        .get(),
  );
  const via = await settled(f, "Travel");
  const home = await settled(f, "Holidays");
  for (const [from, to] of [
    [source, via.id],
    [via.id, home.id],
  ] as const)
    await f.service.assistant.moveTask(
      from,
      taskId,
      {
        commandId: randomUUID(),
        revision: (await f.service.assistant.read(from, f.service.access()))
          .thread.context.revision,
        to: { threadId: to },
      },
      f.service.access(),
      () => {},
    );
  // Looks merge in the database, so the alert looks are counted as the page sends them.
  let alertLooks = 0;
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().endsWith("/looks") &&
      request.postDataJSON()?.alert === true
    )
      alertLooks++;
  });

  await page.goto(
    `${web.origin}/threads/${source}?decision=${decisionId}&from=alert`,
  );
  await until(
    () =>
      page.url() === `${web.origin}/threads/${home.id}?decision=${decisionId}`,
  );
  const card = page.locator(`#decision-${decisionId}`);
  await card.waitFor();
  assert.equal(await card.getAttribute("data-highlighted"), "true");
  await until(
    async () => (await focused(page)).id === `decision-${decisionId}`,
  );
  // The redirect's look would be sent as it remounts, before the read that lets focus land.
  assert.equal(alertLooks, 1);

  // A decision no thread along the moves has leaves the source thread shown, with no error.
  const unknown = randomUUID();
  await page.goto("about:blank");
  // The search reads the thread its task moved to, then the next, and finds it in neither.
  const searched = page.waitForResponse((response) =>
    response.url().endsWith(`/threads/${home.id}`),
  );
  await page.goto(`${web.origin}/threads/${source}?decision=${unknown}`);
  await searched;
  await page
    .getByRole("link", { name: "Moved “Plan the trip” to Travel" })
    .waitFor();
  assert.equal(
    page.url(),
    `${web.origin}/threads/${source}?decision=${unknown}`,
  );
  assert.equal(await page.getByRole("alert").count(), 0);
});
