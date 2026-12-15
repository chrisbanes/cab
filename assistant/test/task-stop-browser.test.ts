import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { signedInPage, browserTest as test, until } from "./fixtures.js";

test("a running task shows how long it has run, and its Stop asks first, stops only when confirmed, and reads Stopping until its agent stopped", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  f.runtime.holdInterrupts = true;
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
      "Stop this task? cab ends its agent's turn and any command it is running, and records no reply.",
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
  await task.getByRole("status").getByText("Stopping.").waitFor();
  await task
    .locator(".task-meta")
    .getByText("Stopping", { exact: true })
    .waitFor();
  assert.equal(await stop.count(), 0);
  assert.equal(f.runtime.turn(1).interrupted, true);
  assert.equal(stopsSent, 1);

  // The page keeps reading until the runtime confirms the agent stopped.
  f.runtime.halted(1, "ended");
  f.runtime.complete(1, "failed");
  await task.getByRole("status").getByText("Stopped.").waitFor();
  await task
    .locator(".task-meta")
    .getByText("Stopped", { exact: true })
    .waitFor();
});

test("a stop cab can't confirm reads Stop not confirmed and tells the operator how to end the agent", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  f.runtime.holdInterrupts = true;
  const { thread } = (
    await f.service.assistant.start(
      { commandId: randomUUID(), text: "Compress the archive" },
      f.service.access(),
    )
  ).response;
  await until(() => f.runtime.turns === 1);
  await page.goto(`${new URL(page.url()).origin}/threads/${thread.id}`);
  const task = page.locator(`#task-${thread.tasks[0]!.id}`);

  await task.getByRole("button", { name: "Stop Task 1" }).click();
  await task.getByRole("button", { name: "Stop task", exact: true }).click();
  await task.getByRole("status").getByText("Stopping.").waitFor();
  f.runtime.halted(1, "unconfirmed");
  f.runtime.complete(1, "failed");

  await task.getByRole("status").getByText("Stop not confirmed.").waitFor();
  await task
    .locator(".task-meta")
    .getByText("Stop not confirmed", { exact: true })
    .waitFor();
  await task
    .getByText(
      "cab couldn't confirm this task's agent stopped. It may still be acting: stop the cab service, and if a command it started is still running, end it yourself.",
    )
    .waitFor();
});

test("a stop whose response says it wasn't confirmed shows how to end the agent while the next read hangs", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  f.runtime.holdInterrupts = true;
  const { thread } = (
    await f.service.assistant.start(
      { commandId: randomUUID(), text: "Rebuild the index" },
      f.service.access(),
    )
  ).response;
  await until(() => f.runtime.turns === 1);
  await page.goto(`${new URL(page.url()).origin}/threads/${thread.id}`);
  const task = page.locator(`#task-${thread.tasks[0]!.id}`);
  await task.getByRole("button", { name: "Stop Task 1" }).waitFor();

  // The stop's first response is lost; the runtime then can't confirm the stop, and the
  // replayed command's response says so. Every read after it hangs.
  let stopped = false;
  await page.route(/\/threads\/[^/]+$/, async (route) => {
    if (stopped && route.request().method() === "GET") return;
    await route.continue();
  });
  await page.route(/\/stop$/, async (route) => {
    await route.fetch();
    f.runtime.halted(1, "unconfirmed");
    f.runtime.complete(1, "failed");
    stopped = true;
    await route.fulfill({ response: await route.fetch() });
  });
  await task.getByRole("button", { name: "Stop Task 1" }).click();
  await task.getByRole("button", { name: "Stop task", exact: true }).click();

  await task.getByRole("status").getByText("Stop not confirmed.").waitFor();
  await task
    .getByText(
      "cab couldn't confirm this task's agent stopped. It may still be acting: stop the cab service, and if a command it started is still running, end it yourself.",
    )
    .waitFor();
});
