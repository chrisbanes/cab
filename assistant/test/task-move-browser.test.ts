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
