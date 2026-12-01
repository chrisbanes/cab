import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium, type Browser, type Page } from "playwright";
import { browserSuite } from "../fixtures/browser-diagnostics.js";
import { createOperatorFixture } from "../fixtures/operator-web.js";
import { exhaustibleRuntime } from "../fixtures/runtime-exhaustion.js";
import {
  seedInteractionRejection,
  seedOwnQuestion,
} from "../fixtures/questions.js";
const test = browserSuite("operator-inbox-tabs-browser");

/** The id of the focused element, to check where keyboard focus is. */
const focusedId = (page: Page) =>
  page.evaluate(() => document.activeElement?.id ?? null);

test("the Inbox is home: old addresses land on it, its tabs list items by state, and the keyboard moves between tabs keeping focus", async (_t, j) => {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const question = await seedOwnQuestion(f, undefined, "Pick a colour"),
    d = f.service.domain(),
    draft = randomUUID(),
    done = randomUUID();
  for (const [taskId, title] of [
    [draft, "Draft the brief"],
    [done, "Ship the release"],
  ] as const)
    d.execute({
      type: "task.create",
      key: randomUUID(),
      actor: "operator",
      projectId: question.projectId,
      taskId,
      title,
      outcome: "Work",
      ready: false,
    });
  d.execute({
    type: "task.configure",
    actor: "operator",
    key: randomUUID(),
    projectId: question.projectId,
    taskId: done,
    expectedVersion: 1,
    state: "done",
  });
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  j.observe(page);
  page.setDefaultTimeout(5000);
  await page.goto(`${web.origin}/`);
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();

  // The former home lands on the Inbox, at Needs you, with the question's request queued.
  await page.waitForURL(`${web.origin}/inbox`);
  const tabs = page.getByRole("tablist", { name: "Inbox" }),
    tab = (name: string) => tabs.getByRole("tab", { name: new RegExp(name) });
  await tab("Needs you").waitFor();
  assert.equal(await tab("Needs you").getAttribute("aria-selected"), "true");
  assert.equal(
    await tab("Needs you").textContent(),
    "Needs you1, 1 item",
    "the count is shown and read as items",
  );
  await page
    .locator(`.inbox-row[data-record-id="${question.interactionId}"]`)
    .waitFor();
  // Every tab's rows name the item's agent.
  const agents = () =>
    page.locator("#inbox-tab-panel .agent-chip-name").allTextContents();
  assert.deepEqual(await agents(), ["Task lead"]);
  const nav = page.getByRole("navigation", { name: "Operator navigation" });
  assert.equal(await nav.getByRole("link", { name: "Overview" }).count(), 0);
  assert.equal(
    await nav.getByRole("link", { name: "Tasks", exact: true }).count(),
    0,
  );
  assert.equal(
    await page.getByRole("link", { name: "New item" }).first().isVisible(),
    true,
  );

  // A click opens In progress at its own address, focused, listing only open items without requests.
  await tab("In progress").click();
  await page.waitForURL(`${web.origin}/inbox?tab=in-progress`);
  const panel = page.getByRole("tabpanel");
  await panel.getByRole("link", { name: "Draft the brief" }).waitFor();
  assert.equal(await focusedId(page), "inbox-tab-in-progress");
  assert.deepEqual(await panel.locator(".task-title").allTextContents(), [
    "Draft the brief",
  ]);
  assert.deepEqual(await agents(), ["Task lead"]);

  // Arrow keys move and wrap, Home and End jump; each lands at its address with focus on its tab.
  await page.keyboard.press("ArrowRight");
  await page.waitForURL(`${web.origin}/inbox?tab=closed`);
  await panel.getByRole("link", { name: "Ship the release" }).waitFor();
  assert.equal(await focusedId(page), "inbox-tab-closed");
  assert.deepEqual(await agents(), ["Task lead"]);
  // Snoozed sits beside the tabs, in the same keyboard order.
  await page.keyboard.press("ArrowRight");
  await page.waitForURL(`${web.origin}/inbox?tab=snoozed`);
  await panel.getByText("No snoozed items.").waitFor();
  assert.equal(await focusedId(page), "inbox-tab-snoozed");
  await page.keyboard.press("ArrowRight");
  await page.waitForURL(`${web.origin}/inbox`);
  await page
    .locator(`.inbox-row[data-record-id="${question.interactionId}"]`)
    .waitFor();
  assert.equal(await focusedId(page), "inbox-tab-needs-you");
  await page.keyboard.press("End");
  await page.waitForURL(`${web.origin}/inbox?tab=snoozed`);
  assert.equal(await focusedId(page), "inbox-tab-snoozed");
  await page.keyboard.press("Home");
  await page.waitForURL(`${web.origin}/inbox`);
  assert.equal(await focusedId(page), "inbox-tab-needs-you");
  // Only the selected tab is in the Tab order.
  assert.deepEqual(
    await tabs
      .getByRole("tab")
      .evaluateAll((els) => els.map((e) => e.getAttribute("tabindex"))),
    ["0", "-1", "-1", "-1"],
  );

  // Back returns to the previous tab.
  await page.goBack();
  await page.waitForURL(`${web.origin}/inbox?tab=snoozed`);
  await panel.getByText("No snoozed items.").waitFor();
  await tab("Closed").click();
  await page.waitForURL(`${web.origin}/inbox?tab=closed`);
  await panel.getByRole("link", { name: "Ship the release" }).waitFor();

  // An item opens its page, whose Back leads to the Inbox.
  await panel.getByRole("link", { name: "Ship the release" }).click();
  await page.waitForURL(`${web.origin}/tasks/${done}`);
  const back = page
    .getByRole("link", { name: "Back to originating view" })
    .first();
  assert.equal((await back.textContent())?.trim(), "Inbox");

  // Old task list links land on the tab that holds what they listed.
  await page.goto(`${web.origin}/tasks?state=Done`);
  await page.waitForURL(`${web.origin}/inbox?tab=closed`);
  await panel.getByRole("link", { name: "Ship the release" }).waitFor();
  await page.goto(`${web.origin}/tasks`);
  await page.waitForURL(`${web.origin}/inbox?tab=in-progress`);
  await panel.getByRole("link", { name: "Draft the brief" }).waitFor();
});

test("a problem without an item is pinned above the tabs and leads to its fix from every tab", async (_t, j) => {
  const exhaustion = exhaustibleRuntime();
  const f = await j.start(
    "fixture.create",
    () =>
      createOperatorFixture(
        undefined,
        undefined,
        j.fixtureOptions,
        exhaustion.factory,
        exhaustion.serviceOptions,
      ) as unknown as ReturnType<typeof createOperatorFixture>,
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const question = await seedOwnQuestion(f, undefined, "Pick a colour");
  await exhaustion.exhaust(f.runtime as never);
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  j.observe(page);
  page.setDefaultTimeout(5000);
  await page.goto(`${web.origin}/inbox?tab=closed`);
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();

  const pinned = page.getByRole("list", { name: "Problems without an item" });
  const link = pinned.getByRole("link", { name: /Codex runtime unavailable/ });
  await link.waitFor();
  // Pinned rows precede the tabs.
  assert.equal(
    await pinned.evaluate((list) =>
      Boolean(
        list.compareDocumentPosition(
          document.querySelector('[role="tablist"]')!,
        ) & Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ),
    true,
  );
  await link.click();
  await page.waitForURL(/\/inbox\?request=runtime%3Acodex/);
  const detail = page.getByRole("region", { name: "Selected request" });
  await detail.getByRole("link", { name: "Open runtime settings" }).waitFor();
  // On Needs you the pinned row selects in place, and the queue lists only item requests.
  const row = pinned.getByRole("button", { name: /Codex runtime unavailable/ });
  assert.equal(await row.getAttribute("aria-pressed"), "true");
  assert.deepEqual(
    await page
      .locator(".inbox-rows .inbox-row")
      .evaluateAll((els) => els.map((e) => e.getAttribute("data-record-id"))),
    [question.interactionId],
  );
});

test("Needs you is one row per item: its other requests are in the pane, and J steps to the next item", async (_t, j) => {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  // One item with a question and its completion intervention, and a second item.
  const first = await seedOwnQuestion(f, undefined, "Two requests"),
    second = await seedOwnQuestion(f, undefined, "One request", "Second");
  seedInteractionRejection(f, first);
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  j.observe(page);
  page.setDefaultTimeout(5000);
  await page.goto(
    `${web.origin}/inbox?task=${first.taskId}&request=${first.interactionId}`,
  );
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();

  const rows = page.locator(".inbox-rows .inbox-row");
  await rows.nth(1).waitFor();
  assert.equal(await rows.count(), 2);
  assert.match(
    (await page.getByRole("tab", { name: /^Needs you/ }).textContent()) ?? "",
    /2 items/,
  );
  const firstRow = rows.filter({ hasText: "1 more request" });
  assert.equal(await firstRow.getAttribute("aria-pressed"), "true");
  // The pane lists both of the item's requests; choosing the other keeps the item's row.
  const requests = page.getByRole("navigation", {
    name: "Requests on this item",
  });
  const buttons = requests.getByRole("button");
  assert.equal(await buttons.count(), 2);
  await buttons.filter({ hasNotText: /^Question/ }).click();
  await page.waitForURL(
    (u) => u.searchParams.get("request") !== first.interactionId,
  );
  assert.equal(await firstRow.getAttribute("aria-pressed"), "true");
  assert.equal(await requests.locator('[aria-current="true"]').count(), 1);
  // J moves to the next item, not to the item's other request.
  await page.locator("main").click({ position: { x: 1, y: 1 } });
  await page.keyboard.press("j");
  await page.waitForURL((u) => u.searchParams.get("task") === second.taskId);
  assert.equal(await firstRow.getAttribute("aria-pressed"), "false");
});

test("Dismiss takes an item's requests out of Needs you, and Restore brings them all back", async (_t, j) => {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  // An item with a question and its completion intervention, and a second item.
  const first = await seedOwnQuestion(f, undefined, "Two requests"),
    second = await seedOwnQuestion(f, undefined, "One request", "Second");
  seedInteractionRejection(f, first);
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  j.observe(page);
  page.setDefaultTimeout(5000);
  await page.goto(
    `${web.origin}/inbox?task=${first.taskId}&request=${first.interactionId}`,
  );
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const row = page.locator(`.inbox-row[data-row-key="item:${first.taskId}"]`),
    needsYou = page.getByRole("tab", { name: /^Needs you/ });
  await row.waitFor();
  await page.getByRole("button", { name: "Dismiss", exact: true }).click();
  await page
    .getByRole("button", { name: "Dismiss 2 requests", exact: true })
    .click();
  await page
    .getByText(
      "Dismissed 2 requests. No answer, decision or agent input was sent.",
      { exact: true },
    )
    .waitFor();
  // The item leaves Needs you, and the tab count follows without a reload.
  await page.goto(`${web.origin}/inbox`);
  await page
    .locator(`.inbox-row[data-row-key="item:${second.taskId}"]`)
    .waitFor();
  assert.equal(await row.count(), 0);
  await page.waitForFunction(() =>
    document
      .querySelector('[role="tab"][aria-selected="true"]')
      ?.textContent?.includes("1 item"),
  );
  // From Dismissed, one Restore brings back both of the item's requests.
  await page.goto(
    `${web.origin}/inbox?task=${first.taskId}&request=${first.interactionId}&status=dismissed`,
  );
  await row.waitFor();
  await page
    .getByRole("button", { name: "Restore 2 requests", exact: true })
    .click();
  await page
    .getByText("Restored 2 requests. No work was started.", { exact: true })
    .waitFor();
  await page.goto(`${web.origin}/inbox`);
  await row.getByText("1 more request", { exact: true }).waitFor();
  assert.match((await needsYou.textContent()) ?? "", /2 items/);
});

test("Snooze moves an item from Needs you to Snoozed until a chosen time, End snooze brings it back, and priority leads Needs you", async (_t, j) => {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const first = await seedOwnQuestion(f, undefined, "Snooze me"),
    second = await seedOwnQuestion(f, undefined, "Stay put", "Second");
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  j.observe(page);
  page.setDefaultTimeout(5000);
  await page.goto(
    `${web.origin}/inbox?task=${first.taskId}&request=${first.interactionId}`,
  );
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const row = (taskId: string) =>
    page.locator(`.inbox-row[data-row-key="item:${taskId}"]`);
  await row(first.taskId).waitFor();

  // Priority: chosen, then set; Urgent shows on the row and puts it first. Focus stays put.
  await page.getByLabel("Priority").selectOption("urgent");
  const setPriority = page.getByRole("button", { name: "Set priority" });
  await setPriority.click();
  await row(first.taskId).getByText("Urgent priority").waitFor();
  assert.equal(
    await setPriority.evaluate((el) => el === document.activeElement),
    true,
  );
  assert.equal(
    await page.locator(".inbox-row").first().getAttribute("data-row-key"),
    `item:${first.taskId}`,
  );

  // A time in the past can't be sent; the default (09:00 tomorrow) can.
  const until = page.getByLabel("Snooze until"),
    snooze = page.getByRole("button", { name: "Snooze", exact: true });
  const chosen = await until.inputValue();
  await until.fill("2020-01-01T09:00");
  await snooze.click();
  await page.getByText(/^That time has passed/).waitFor();
  await until.fill(chosen);
  await snooze.click();
  await page.getByText(/^Snoozed\. Nothing was answered/).waitFor();
  await page.goto(`${web.origin}/inbox`);
  await row(second.taskId).waitFor();
  assert.equal(await row(first.taskId).count(), 0);
  const snoozedTab = page.getByRole("tab", { name: /^Snoozed/ });
  assert.match((await snoozedTab.textContent()) ?? "", /1 item/);

  // Snoozed lists it with when it returns; End snooze returns it to Needs you.
  await snoozedTab.click();
  await page.waitForURL(`${web.origin}/inbox?tab=snoozed`);
  assert.equal(await focusedId(page), "inbox-tab-snoozed");
  const panel = page.getByRole("tabpanel");
  await panel.getByRole("link", { name: "Snooze me" }).waitFor();
  await panel.getByText(/^Snoozed until /).waitFor();
  await panel.getByRole("button", { name: "End snooze" }).click();
  await panel.getByText("No snoozed items.").waitFor();
  await page.getByRole("tab", { name: /^Needs you/ }).click();
  await row(first.taskId).waitFor();
});

test("a message item's row names its sender beside its agent, and its page shows the quoted message as text with its link", async (_t, j) => {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const question = await seedOwnQuestion(f, undefined, "Pick a colour"),
    taskId = randomUUID(),
    quoted = '<img src=x onerror="window.injected=1"> **Pay** the invoice';
  // The question's item carries a message too, so its Needs you row and pane name the sender.
  f.seedPersistedState((db) =>
    db
      .prepare("UPDATE domain_tasks SET message = ? WHERE id = ?")
      .run(
        JSON.stringify({ sender: "Bo Chen", source: "Slack #ops", text: "Hi" }),
        question.taskId,
      ),
  );
  f.service.domain().execute({
    type: "task.create",
    key: randomUUID(),
    actor: "operator",
    projectId: question.projectId,
    taskId,
    title: "Reply to Ann",
    outcome: "Draft a reply",
    message: {
      sender: "Ann Lee",
      source: "Gmail",
      link: "https://mail.example.com/m/1",
      text: quoted,
    },
  });
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  j.observe(page);
  page.setDefaultTimeout(5000);
  await page.goto(`${web.origin}/`);
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL(`${web.origin}/inbox`);
  const needsYou = page.locator(
    `.inbox-row[data-record-id="${question.interactionId}"]`,
  );
  await needsYou.waitFor();
  assert.equal(
    await needsYou.locator(".inbox-row-people .agent-chip-name").textContent(),
    "Task lead",
  );
  assert.equal(
    await needsYou.locator(".inbox-row-sender").textContent(),
    "From Bo Chen · Slack #ops",
  );
  await needsYou.click();
  const context = page.getByRole("complementary", { name: "Item context" });
  await context.getByText("Bo Chen · Slack #ops", { exact: true }).waitFor();
  await page.getByRole("tab", { name: /^In progress/ }).click();
  const row = page.locator(`.task-row[data-task-id="${taskId}"]`);
  await row.waitFor();
  const lead = row.locator(".task-lead");
  assert.equal(
    await lead.locator(".agent-chip-name").textContent(),
    "Task lead",
  );
  assert.equal(
    await lead.locator(".task-sender").textContent(),
    "From Ann Lee · Gmail",
  );

  await row.getByRole("link", { name: "Reply to Ann" }).click();
  // A message item's details start open: the message is its main content.
  const message = page.getByRole("region", { name: "Message" });
  await message.waitFor();
  assert.equal(await message.locator("blockquote").textContent(), quoted);
  assert.equal(await message.locator("img, strong").count(), 0);
  assert.equal(
    await page.evaluate(() => "injected" in window),
    false,
    "the quoted text runs nothing",
  );
  const link = message.getByRole("link", {
    name: /Open message \(mail\.example\.com\)/,
  });
  assert.equal(await link.getAttribute("href"), "https://mail.example.com/m/1");
  assert.equal(await link.getAttribute("target"), "_blank");
  assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
});
