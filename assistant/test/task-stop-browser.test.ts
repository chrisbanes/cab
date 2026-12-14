import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { signedInPage, browserTest as test, until } from "./fixtures.js";

test("a running task shows how long it has run and stops from its Stop button", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const { thread } = (
    await f.service.assistant.start(
      { commandId: randomUUID(), text: "Summarise the long report" },
      f.service.access(),
    )
  ).response;
  await until(() => f.runtime.turns === 1);
  await page.goto(`${new URL(page.url()).origin}/threads/${thread.id}`);

  const task = page.locator(`#task-${thread.tasks[0]!.id}`);
  const badge = task.locator(".task-meta").getByText(/^Running · /);
  await badge.waitFor();
  const first = await badge.textContent();
  assert.match(first ?? "", /^Running · \d+s$/);
  // It ticks on its own, between reads.
  await until(async () => (await badge.textContent()) !== first);

  const stop = task.getByRole("button", { name: "Stop Task 1" });
  await stop.click();
  await task.getByRole("status").getByText("Stopped.").waitFor();
  await task
    .locator(".task-meta")
    .getByText("Stopped", { exact: true })
    .waitFor();
  assert.equal(await stop.count(), 0);
  assert.equal(f.runtime.turn(1).interrupted, true);
});
