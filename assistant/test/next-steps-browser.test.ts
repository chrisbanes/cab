import assert from "node:assert/strict";
import type { Page } from "playwright";
import {
  browserTest as test,
  type Fixture,
  signedInPage,
  until,
  untilTaskWorkSettles,
} from "./fixtures.js";

const steps = [
  {
    label: "Open a pull request",
    prompt: "Open a pull request for the branch.",
  },
  { label: "Write the tests", prompt: "Write tests for what you changed." },
];

const group = (page: Page) => page.getByRole("group", { name: "Next steps" });

/** A thread whose first run offered `steps` and replied; returns its ids. */
async function offering(f: Fixture, page: Page, text = "Add the export") {
  const turn = f.runtime.turns + 1;
  await page.getByRole("link", { name: "New thread" }).click();
  await page.getByLabel("Message").fill(text);
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByRole("heading", { name: text }).waitFor();
  await until(() => f.runtime.turns === turn);
  assert.equal(f.runtime.offerNextSteps(turn, { steps }).success, true);
  f.runtime.reply(turn, "Done.");
  const { id: taskId, threadId } = f.db
    .prepare("SELECT id, threadId FROM tasks ORDER BY rowid DESC")
    .get() as { id: string; threadId: string };
  await untilTaskWorkSettles(f, taskId);
  await group(page).waitFor();
  return { taskId, threadId, turn };
}

/** The choose requests the page sends, in order. */
function chosen(page: Page) {
  const sent: { stepId: string; commandId: string }[] = [];
  page.on("request", (r) => {
    const match = /\/next-steps\/([^/]+)\/choose$/.exec(
      new URL(r.url()).pathname,
    );
    if (r.method() === "POST" && match)
      sent.push({
        stepId: match[1]!,
        commandId: (r.postDataJSON() as { commandId: string }).commandId,
      });
  });
  return sent;
}

const recordedChoices = (f: Fixture) =>
  (
    f.db
      .prepare(
        "SELECT COUNT(*) AS n FROM next_steps WHERE messageId IS NOT NULL",
      )
      .get() as { n: number }
  ).n;

const focusedText = (page: Page) =>
  page.evaluate(() => document.activeElement?.textContent ?? "");

test("tapping a next step sends it after the undo window, then the thread shows what the agent wrote", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const run = await offering(f, page);
  const sent = chosen(page);

  const step = group(page).getByRole("button", { name: steps[0]!.label });
  await step.click();
  await group(page)
    .getByRole("status")
    .getByText("Sending “Open a pull request”…")
    .waitFor();
  assert.equal(await step.isDisabled(), true);
  assert.equal(
    await group(page)
      .getByRole("button", { name: "Write the tests" })
      .isDisabled(),
    true,
  );
  assert.equal(
    await group(page).evaluate((el) => el === document.activeElement),
    true,
  );
  assert.deepEqual(sent, []);

  await until(() => sent.length === 1, 8000);
  await page.getByText("You chose a next step").waitFor();
  await group(page).waitFor({ state: "detached" });
  assert.equal(sent.length, 1);
  await until(() => f.runtime.turns === run.turn + 1);
  assert.equal(recordedChoices(f), 1);

  const message = page.locator(".thread-message[data-author=operator]").last();
  await message.getByText(steps[0]!.label, { exact: true }).waitFor();
  await message.getByText("The agent wrote this prompt").click();
  await message.getByText(steps[0]!.prompt).waitFor();
});

test("Undo or Escape in the window sends nothing and returns focus to the step", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  await offering(f, page);
  const sent = chosen(page);
  const notice = group(page).getByText("Sending “Open a pull request”…");
  const step = group(page).getByRole("button", { name: steps[0]!.label });

  for (const cancel of ["Undo", "Escape"]) {
    await step.click();
    await notice.waitFor();
    if (cancel === "Undo")
      await group(page).getByRole("button", { name: "Undo" }).click();
    else await page.keyboard.press("Escape");
    await notice.waitFor({ state: "detached" });
    assert.equal(await focusedText(page), steps[0]!.label);
    assert.equal(await step.isEnabled(), true);
  }
  await page.waitForTimeout(5500);
  assert.deepEqual(sent, []);
  assert.equal(recordedChoices(f), 0);
  assert.equal(await group(page).getByRole("button").count(), 2);
});

test("leaving the page during the window sends nothing", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const run = await offering(f, page);
  const sent = chosen(page);
  const step = group(page).getByRole("button", { name: steps[0]!.label });

  // Navigating within the app, then a reload, each inside the window.
  await step.click();
  await group(page).getByText("Sending “Open a pull request”…").waitFor();
  await page.getByRole("link", { name: "Today" }).click();
  await page.locator("#today-heading").waitFor();
  await page.goBack();
  await step.waitFor();
  await step.click();
  await group(page).getByText("Sending “Open a pull request”…").waitFor();
  await page.reload();
  await group(page).waitFor();
  await page.waitForTimeout(5500);

  assert.deepEqual(sent, []);
  assert.equal(recordedChoices(f), 0);
  assert.equal(f.runtime.turns, run.turn);
  assert.equal(await group(page).getByRole("button").count(), 2);
});

test("a step's prompt is readable by keyboard before choosing, even during the window", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  await offering(f, page);
  const sent = chosen(page);
  const first = group(page).getByRole("button", { name: steps[0]!.label });
  const name = `Prompt: ${steps[0]!.label}`;
  const prompt = group(page).getByLabel(name);

  // What a screen reader gets: the disclosure's name and expanded state, from the browser's accessibility tree.
  const cdp = await page.context().newCDPSession(page);
  const expanded = async () => {
    const { nodes } = (await cdp.send("Accessibility.getFullAXTree")) as {
      nodes: {
        name?: { value: string };
        properties?: { name: string; value: { value: unknown } }[];
      }[];
    };
    const node = nodes.find((n) => n.name?.value === name);
    assert.ok(node, "the disclosure is in the accessibility tree");
    return node.properties?.find((p) => p.name === "expanded")?.value.value;
  };

  assert.equal(await expanded(), false);
  await first.focus();
  await page.keyboard.press("Tab");
  assert.equal(
    await prompt.evaluate((el) => el === document.activeElement),
    true,
  );
  await page.keyboard.press("Enter");
  assert.equal(await expanded(), true);
  await group(page).getByText("The agent wrote this prompt.").first().waitFor();
  await group(page).getByText(steps[0]!.prompt).waitFor();

  // The disclosure stays usable while a send waits.
  await first.click();
  await group(page).getByText("Sending “Open a pull request”…").waitFor();
  await prompt.focus();
  await page.keyboard.press("Enter");
  assert.equal(await expanded(), false);
  await page.keyboard.press("Space");
  assert.equal(await expanded(), true);
  assert.deepEqual(sent, []);
});

test("Today shows next steps under the reading item, never among decisions, and a tap there sends it", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  await offering(f, page);
  // Another thread leaves a decision open.
  const turn = f.runtime.turns + 1;
  await page.getByRole("link", { name: "New thread" }).click();
  await page.getByLabel("Message").fill("Plan the trip");
  await page.getByRole("button", { name: "Send" }).click();
  await until(() => f.runtime.turns === turn);
  assert.equal(
    (await f.runtime.ask(turn, { question: "Which train?" })).success,
    true,
  );
  f.runtime.reply(turn, "Waiting on you.");
  await page.getByRole("link", { name: "Today" }).click();

  // The decision opens first; the reading item opens from its row under Reading.
  const decision = page.locator('.today-detail > article[id^="decision-"]');
  await decision.getByText("Which train?").waitFor();
  assert.equal(
    await decision.getByRole("group", { name: "Next steps" }).count(),
    0,
  );
  assert.equal(await page.getByText("1 decision", { exact: true }).count(), 1);
  await page
    .getByRole("region", { name: "Reading" })
    .locator(".today-row", { hasText: "Add the export" })
    .click();
  const reading = page.locator('.today-detail > article[id^="reading-"]');
  await reading.getByRole("link", { name: "Add the export" }).waitFor();
  assert.equal(
    await reading.getByRole("group", { name: "Next steps" }).count(),
    1,
  );

  const sent = chosen(page);
  await reading.getByRole("button", { name: steps[1]!.label }).click();
  await reading.getByText("Sending “Write the tests”…").waitFor();
  await until(() => sent.length === 1, 8000);
  await reading
    .getByRole("group", { name: "Next steps" })
    .waitFor({ state: "detached" });
  await until(() => f.runtime.turns === turn + 1);
  assert.equal(recordedChoices(f), 1);
  assert.equal(
    (
      f.db
        .prepare("SELECT label FROM next_steps WHERE messageId IS NOT NULL")
        .get() as { label: string }
    ).label,
    steps[1]!.label,
  );
});

test("a next step chosen in Today is still sent when another row opens during its Undo window", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  await offering(f, page);
  const turn = f.runtime.turns + 1;
  await page.getByRole("link", { name: "New thread" }).click();
  await page.getByLabel("Message").fill("Plan the trip");
  await page.getByRole("button", { name: "Send" }).click();
  await until(() => f.runtime.turns === turn);
  assert.equal(
    (await f.runtime.ask(turn, { question: "Which train?" })).success,
    true,
  );
  f.runtime.reply(turn, "Waiting on you.");
  await page.getByRole("link", { name: "Today" }).click();
  const readingRow = page
    .getByRole("region", { name: "Reading" })
    .locator(".today-row", { hasText: "Add the export" });
  await readingRow.click();
  const reading = page.locator('.today-detail > article[id^="reading-"]');
  const sent = chosen(page);
  await reading.getByRole("button", { name: steps[0]!.label }).click();
  await reading.getByText("Sending “Open a pull request”…").waitFor();
  // Another row opens mid-window; the step waits hidden, then is sent.
  await page.locator(".today-row", { hasText: "Which train?" }).click();
  await page
    .locator('.today-detail > article[id^="decision-"]')
    .getByText("Which train?")
    .waitFor();
  await until(() => sent.length === 1, 8000);
  await until(() => recordedChoices(f) === 1);
});

test("a typed follow-up hides the next steps", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  await offering(f, page);
  await page
    .getByRole("region", { name: "Follow up" })
    .getByLabel("Message")
    .fill("And one more thing");
  await page
    .getByRole("region", { name: "Follow up" })
    .getByRole("button", { name: "Send" })
    .click();
  await group(page).waitFor({ state: "detached" });
  assert.equal(recordedChoices(f), 0);
});

test("Retry after an unconfirmed send resends the same command", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const run = await offering(f, page);
  const sent = chosen(page);
  let first = true;
  await page.route("**/next-steps/*/choose", (route) => {
    if (!first) return route.continue();
    first = false;
    return route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "command-outcome-unknown", message: "Unavailable" },
      }),
    });
  });

  await group(page).getByRole("button", { name: steps[0]!.label }).click();
  const retry = group(page).getByRole("button", { name: "Retry" });
  await retry.waitFor({ timeout: 8000 });
  // Held while the outcome is unknown, so a second step cannot be chosen meanwhile.
  assert.equal(
    await group(page)
      .getByRole("button", { name: steps[1]!.label })
      .isDisabled(),
    true,
  );
  assert.equal(recordedChoices(f), 0);
  await retry.click();
  await group(page).waitFor({ state: "detached" });
  await until(() => f.runtime.turns === run.turn + 1);
  assert.equal(sent.length, 2);
  assert.equal(sent[0]!.commandId, sent[1]!.commandId);
  assert.equal(sent[0]!.stepId, sent[1]!.stepId);
  assert.equal(recordedChoices(f), 1);
});
