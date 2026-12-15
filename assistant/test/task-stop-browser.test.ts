import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { signedInPage, browserTest as test, until } from "./fixtures.js";

test("a running task shows how long it has run, and its Stop asks first and stops only when confirmed", async (t, browser) => {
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
  const confirm = task.getByRole("button", { name: "Stop task", exact: true });
  const keep = task.getByRole("button", { name: "Keep running" });
  let stopsSent = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith("/stop")) stopsSent++;
  });
  const focused = (locator: typeof stop) =>
    locator.evaluate((element) => element === document.activeElement);

  // Stop asks first; Keep running and Escape close the prompt, send nothing and refocus Stop.
  await stop.click();
  await task
    .getByText(
      "Stop this task? Its agent's turn ends and no reply is recorded.",
    )
    .waitFor();
  assert.equal(await focused(confirm), true);
  await keep.click();
  assert.equal(await confirm.count(), 0);
  assert.equal(await focused(stop), true);
  await stop.click();
  await page.keyboard.press("Escape");
  assert.equal(await confirm.count(), 0);
  assert.equal(await focused(stop), true);
  assert.equal(stopsSent, 0);
  assert.equal(f.runtime.turn(1).interrupted, false);

  // Only Stop task sends the stop.
  await stop.click();
  await confirm.click();
  await task.getByRole("status").getByText("Stopped.").waitFor();
  await task
    .locator(".task-meta")
    .getByText("Stopped", { exact: true })
    .waitFor();
  assert.equal(await stop.count(), 0);
  assert.equal(f.runtime.turn(1).interrupted, true);
  assert.equal(stopsSent, 1);
});
