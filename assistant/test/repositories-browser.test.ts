import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { Browser, Page } from "playwright";
import {
  browserTest as test,
  fakeRepositoryTools,
  signedInPage,
  until,
} from "./fixtures.js";

/** Today with two repositories, tasks at three stages, a question about one and one about none. */
async function twoRepositories(t: TestContext, browser: Browser) {
  const tools = await fakeRepositoryTools(t);
  await tools.pullRequest("alpha", 12, "MERGED");
  await tools.thread("worker", "running", Date.now());
  const signedIn = await signedInPage(t, browser, "/today", {
    agent: { runtime: "claude" },
    sources: tools.sources,
  });
  const { service } = signedIn.f;
  const { credential } = service.credentials.issue({
    name: "Lead bot",
    scope: "read-write",
  });
  const access = service.access();
  for (const name of ["octo/alpha", "octo/beta"])
    service.repositories.add({ name, leadThread: "lead-thread" }, () => {});
  const add = async (repository: string, title: string, more: object = {}) =>
    (
      await service.repositories.addTask(
        credential.id,
        { commandId: randomUUID(), repository, title, ...more },
        access,
        () => {},
      )
    ).response.task;
  const ask = async (question: string, more: object = {}) =>
    (
      await service.assistant.askFromOutside(
        credential.id,
        { commandId: randomUUID(), question, ...more },
        access,
        () => {},
      )
    ).response.decision;
  const working = await add("octo/alpha", "Fix the sign", {
    stage: "working",
    thread: "worker",
    note: "Half way",
    issue: 7,
    files: ["src/sign.ts"],
  });
  await add("octo/alpha", "Ship the font", { stage: "done", pr: 12 });
  const queued = await add("octo/beta", "Paint the door");
  const merge = await ask("Merge the sign fix?", {
    repositoryTaskId: working.id,
  });
  const captain = await ask("Which captain?");
  await signedIn.page.reload();
  return { ...signedIn, add, credential, working, queued, merge, captain };
}

test("Today lists every repository's tasks in one Tasks panel after the questions, and the filter keeps to one", async (t, browser) => {
  const { page, queued, working } = await twoRepositories(t, browser);
  await page.getByRole("button", { name: "List", exact: true }).click();
  const section = (key: string) => page.locator(`[data-section="${key}"]`);
  const titles = (key: string) =>
    section(key).locator(".today-row-title").allTextContents();
  await section("tasks").waitFor();
  assert.deepEqual(await titles("needs"), [
    "Merge the sign fix?",
    "Which captain?",
  ]);
  assert.deepEqual(await titles("tasks"), [
    "Fix the sign",
    "Paint the door",
    "Ship the font",
  ]);
  assert.deepEqual(
    await page.locator(".today-section-heading").allTextContents(),
    ["Needs you 2", "Tasks 3"],
  );
  // The bar is only decoration: a row reads its stage once, and leaves the agent's note to its page.
  const row = page.locator(`#today-row-${working.id}`);
  assert.equal(await row.locator(".task-bar[aria-hidden=true]").count(), 1);
  assert.equal(await row.locator("[data-reached]").count(), 2);
  assert.match(
    (await row.textContent())!,
    /^Needs you Fix the sign Working octo\/alpha · [^·]+$/,
  );
  // Only a task with an open question says it needs the operator.
  assert.equal(await page.locator(".task-needs").count(), 1);
  assert.equal(
    await page.locator(`#today-row-${queued.id} .task-bar`).count(),
    0,
  );
  // GitHub's answer arrives after the first read, so the next poll has it.
  await section("tasks")
    .getByText("PR #12 merged")
    .waitFor({ timeout: 10_000 });

  const filter = page.getByLabel("Repository", { exact: true });
  await filter.selectOption("octo/beta");
  await section("needs").waitFor({ state: "detached" });
  assert.deepEqual(await page.locator(".today-row-title").allTextContents(), [
    "Paint the door",
  ]);
  await page.getByRole("heading", { name: "Tasks 1" }).waitFor();
  // Questions the filter leaves out are never silently hidden.
  await page
    .getByRole("button", { name: "2 questions outside this repository" })
    .click();
  assert.equal(await filter.inputValue(), "");
  await section("needs").waitFor();

  // Another repository's address opens its item and shows every repository again.
  await filter.selectOption("octo/alpha");
  await page.locator(`#today-row-${queued.id}`).waitFor({ state: "detached" });
  await page.locator(`#today-row-${working.id}`).click();
  await page.goBack();
  await page.evaluate((id) => {
    history.pushState(null, "", `/today/${id}`);
    dispatchEvent(new PopStateEvent("popstate"));
  }, queued.id);
  await page.getByRole("heading", { name: "Paint the door" }).waitFor();
  assert.equal(await filter.inputValue(), "");
});

test("opening a task shows its progress, details, questions and what happened, and follows its changes", async (t, browser) => {
  const { credential, f, page, working } = await twoRepositories(t, browser);
  await page.locator(`#today-row-${working.id}`).click();
  const task = page.locator(`#task-${working.id}`);
  await task.getByRole("heading", { name: "Fix the sign" }).waitFor();
  assert.ok(await task.evaluate((e) => e === document.activeElement));
  const step = task.locator("[aria-current=step]");
  assert.equal(await step.textContent(), "Working");
  await task.getByText("Agent running").waitFor();
  assert.equal(
    await task.getByRole("link", { name: "#7" }).getAttribute("href"),
    "https://github.com/octo/alpha/issues/7",
  );
  await task.getByText("src/sign.ts").waitFor();
  await f.service.repositories.updateTask(
    working.id,
    credential.id,
    { stage: "reviewing", note: "Checks run" },
    f.service.access(),
    () => {},
  );
  // It moves in the list and stays open.
  await task.getByText("Moved to Reviewing · Checks run").waitFor();
  assert.equal(await step.textContent(), "Reviewing");
  // Its question, and from there back to the task.
  await task.getByRole("link", { name: "Merge the sign fix?" }).click();
  await page.getByRole("heading", { name: "Merge the sign fix?" }).waitFor();
  await page
    .getByRole("link", { name: "About: Fix the sign", exact: true })
    .click();
  await task.getByRole("heading", { name: "Fix the sign" }).waitFor();
  // Stopped, it is at no step and still gives the agent's note.
  await f.service.repositories.updateTask(
    working.id,
    credential.id,
    { stage: "stopped", note: "Out of paint" },
    f.service.access(),
    () => {},
  );
  await task.getByRole("row", { name: "Stage Stopped" }).waitFor();
  await task.getByRole("row", { name: "Note Out of paint" }).waitFor();
  assert.equal(await step.count(), 0);
});

test("a question's link opens its task though the task finished before today", async (t, browser) => {
  const { credential, f, merge, page, working } = await twoRepositories(
    t,
    browser,
  );
  await f.service.repositories.updateTask(
    working.id,
    credential.id,
    { stage: "done" },
    f.service.access(),
    () => {},
  );
  f.db
    .prepare("UPDATE repository_tasks SET finishedAt = ? WHERE id = ?")
    .run(Date.now() - 25 * 60 * 60_000, working.id);
  await page.reload();
  await page.locator(`#today-row-${merge.id}`).click();
  await page
    .getByRole("link", { name: "About: Fix the sign", exact: true })
    .click();
  await page
    .locator(`#task-${working.id}`)
    .getByRole("heading", { name: "Fix the sign" })
    .waitFor();
  // It stays open over a poll, and no section lists it.
  await page.waitForResponse((r) => r.url().endsWith("/today"));
  assert.ok(await page.locator(`#task-${working.id}`).isVisible());
  assert.equal(await page.locator(`#today-row-${working.id}`).count(), 0);
});

test("a question names its task while it waits and once answered, and one about no task does not", async (t, browser) => {
  const { captain, f, merge, page } = await twoRepositories(t, browser);
  const about = (id: string) =>
    page.locator(`#today-row-${id}`).getByText("About: Fix the sign");
  await about(merge.id).waitFor();
  assert.equal(
    await page
      .locator(`#today-row-${captain.id}`)
      .getByText(/^About/)
      .count(),
    0,
  );
  await f.service.assistant.answer(
    merge.id,
    {
      commandId: randomUUID(),
      expectedRevision: merge.revision,
      answers: {
        answer: {
          optionIds: [],
          text: "Merge it\nthen tell the crew\n".repeat(10),
        },
      },
    },
    f.service.access(),
    () => {},
  );
  const row = page.locator(`[data-section="sent"] #today-row-${merge.id}`);
  await page
    .getByRole("button", { name: "Answered 1" })
    .click({ timeout: 10_000 });
  await row.waitFor();
  await about(merge.id).waitFor();
  // Its answer keeps to one line, cut before its time, however many lines were typed.
  const answer = row.locator(".today-row-answer");
  assert.equal(await answer.locator("svg").count(), 1);
  assert.deepEqual(
    await answer.evaluate((line) => ({
      height: line.getBoundingClientRect().height,
      timeCut:
        line.querySelector("time")!.getBoundingClientRect().right >
        line.getBoundingClientRect().right,
    })),
    { height: 20, timeCut: false },
  );
});

test("on a phone a task opens from the list, goes back to it, and nothing runs off the side", async (t, browser) => {
  const { add, page } = await twoRepositories(t, browser);
  await page.getByRole("button", { name: "List", exact: true }).click();
  const long = await add("octo/beta", "a".repeat(200), {
    note: "b".repeat(300),
    files: [`src/${"c".repeat(150)}.ts`],
  });
  await page.setViewportSize({ width: 375, height: 740 });
  const fits = () =>
    page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    );
  const row = page.locator(`#today-row-${long.id}`);
  await row.waitFor();
  assert.ok(await fits());
  await row.click();
  await page.locator(`#task-${long.id}`).waitFor();
  assert.ok(await fits());
  await page.getByRole("link", { name: "Today", exact: true }).last().click();
  await row.waitFor();
});

test("an opened task or answered question takes focus without an outline on a phone only, and its controls keep theirs", async (t, browser) => {
  const { captain, f, page, working } = await twoRepositories(t, browser);
  await page.setViewportSize({ width: 375, height: 740 });
  const focused = () =>
    page.evaluate(() => {
      const element = document.activeElement!;
      return {
        id: element.id,
        inPane: element.closest(".today-detail > .decision") !== null,
        outline: getComputedStyle(element).outlineStyle,
      };
    });
  await page.locator(`#today-row-${working.id}`).press("Enter");
  await page.locator(`#task-${working.id}:focus`).waitFor();
  assert.equal((await focused()).outline, "none");
  await page.keyboard.press("Tab");
  const control = await focused();
  assert.notEqual(control.id, `task-${working.id}`);
  assert.ok(control.inPane);
  assert.notEqual(control.outline, "none");
  // The two-column layout keeps the pane's outline.
  await page.setViewportSize({ width: 1200, height: 740 });
  await page.locator(`#task-${working.id}`).focus();
  assert.deepEqual(await focused(), {
    id: `task-${working.id}`,
    inPane: true,
    outline: "solid",
  });

  // An answered question's card sits one wrapper deeper in the pane.
  await f.service.assistant.answer(
    captain.id,
    {
      commandId: randomUUID(),
      expectedRevision: captain.revision,
      answers: { answer: { optionIds: [], text: "Ada" } },
    },
    f.service.access(),
    () => {},
  );
  await page.setViewportSize({ width: 375, height: 740 });
  await page.getByRole("link", { name: "Today", exact: true }).last().click();
  const row = page.locator(`[data-section="sent"] #today-row-${captain.id}`);
  await page
    .getByRole("button", { name: "Answered 1" })
    .click({ timeout: 10_000 });
  await row.waitFor();
  await row.press("Enter");
  const answered = page.locator(".decision-sent > .decision:focus");
  await answered.waitFor();
  assert.equal((await focused()).outline, "none");
});

/** Each board column's task titles, by the column's heading. */
const board = (page: Page) =>
  page
    .locator(".today-column")
    .evaluateAll((columns) =>
      Object.fromEntries(
        columns.map((column) => [
          column.querySelector("h3")!.textContent!,
          [...column.querySelectorAll(".today-row-title, p")].map(
            (line) => line.textContent!,
          ),
        ]),
      ),
    );
const layoutButton = (page: Page, name: "List" | "Board") =>
  page
    .getByRole("group", { name: "Layout" })
    .getByRole("button", { name, exact: true });
const pressed = async (page: Page, name: "List" | "Board") =>
  (await layoutButton(page, name).getAttribute("aria-pressed")) === "true";

test("with no layout chosen a desktop opens on the board and a phone on the list, and a choice survives a reload", async (t, browser) => {
  const { page } = await twoRepositories(t, browser);
  await page.locator(".today-board").waitFor();
  assert.ok(await pressed(page, "Board"));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.locator('[data-section="tasks"] .today-rows').waitFor();
  assert.ok(await pressed(page, "List"));
  assert.equal(await page.locator(".today-board").count(), 0);

  await layoutButton(page, "Board").click();
  await page.reload();
  await page.locator(".today-board").waitFor();
  await page.setViewportSize({ width: 1366, height: 900 });
  await layoutButton(page, "List").click();
  await page.reload();
  await page.locator('[data-section="tasks"] .today-rows').waitFor();
  assert.ok(await pressed(page, "List"));
  assert.equal(await page.locator(".today-board").count(), 0);
});

test("a task moves across the board's columns as its agents update it, beside the stopped and held ones", async (t, browser) => {
  const { add, credential, f, page, queued } = await twoRepositories(
    t,
    browser,
  );
  const update = (id: string, stage: string) =>
    f.service.repositories.updateTask(
      id,
      credential.id,
      { stage: stage as "working" },
      f.service.access(),
      () => {},
    );
  await add("octo/alpha", "Wait for paint", { stage: "held" });
  const stopped = await add("octo/alpha", "Hang the lamp", {
    stage: "reviewing",
  });
  await update(stopped.id, "stopped");
  await add("octo/beta", "Oil the hinge");
  await page.locator(".today-column", { hasText: "Wait for paint" }).waitFor();
  // Both repositories' tasks on one board; held is last in Up next.
  assert.deepEqual(await board(page), {
    "Up next 3": ["Paint the door", "Oil the hinge", "Wait for paint"],
    "Building 1": ["Fix the sign"],
    "In review 1": ["Hang the lamp"],
    "Ready 0": ["Nothing ready"],
    "Finished today 1": ["Ship the font"],
  });
  assert.equal(
    await page.locator(`#today-row-${stopped.id} .task-stage`).textContent(),
    "Stopped",
  );
  // The questions, one about no task among them, stay above the columns.
  assert.deepEqual(
    await page
      .locator('[data-section="needs"] .today-row-title')
      .allTextContents(),
    ["Merge the sign fix?", "Which captain?"],
  );
  assert.ok(
    await page.evaluate(
      () =>
        document
          .querySelector('[data-section="needs"]')!
          .getBoundingClientRect().bottom <=
        document.querySelector(".today-board")!.getBoundingClientRect().top,
    ),
  );
  for (const [stage, column] of [
    ["planning", "building"],
    ["working", "building"],
    ["reviewing", "review"],
    ["merging", "ready"],
    ["done", "finished"],
  ]) {
    await update(queued.id, stage!);
    await page
      .locator(`[data-column="${column}"] #today-row-${queued.id}`)
      .getByText(stage![0]!.toUpperCase() + stage!.slice(1))
      .waitFor({ timeout: 10_000 });
  }

  // One repository's tasks alone, in either layout.
  await page
    .getByLabel("Repository", { exact: true })
    .selectOption("octo/beta");
  assert.deepEqual(await board(page), {
    "Up next 1": ["Oil the hinge"],
    "Building 0": ["Nothing building"],
    "In review 0": ["Nothing in review"],
    "Ready 0": ["Nothing ready"],
    "Finished today 1": ["Paint the door"],
  });
  await layoutButton(page, "List").click();
  assert.deepEqual(
    await page
      .locator('[data-section="tasks"] .today-row-title')
      .allTextContents(),
    ["Oil the hinge", "Paint the door"],
  );
});

test("the filter and the open task carry over between the layouts", async (t, browser) => {
  const { page, working } = await twoRepositories(t, browser);
  const filter = page.getByLabel("Repository", { exact: true });
  const card = page.locator(`#today-row-${working.id}`);
  const task = page.locator(`#task-${working.id}`);
  await filter.selectOption("octo/alpha");
  await card.click();
  await task.waitFor();
  for (const layout of ["List", "Board"] as const) {
    await layoutButton(page, layout).click();
    assert.ok(await task.isVisible());
    assert.equal(await filter.inputValue(), "octo/alpha");
    assert.equal(await card.getAttribute("aria-current"), "true");
    assert.ok(page.url().endsWith(`/today/${working.id}`));
  }
  // The open task sits beside the board, its card still in view.
  const [pane, open] = await Promise.all([
    task.boundingBox(),
    card.boundingBox(),
  ]);
  assert.ok(open!.x + open!.width <= pane!.x);
});

test("a card opens by keyboard, and closing its task returns focus to it", async (t, browser) => {
  const { page, working } = await twoRepositories(t, browser);
  const card = page.locator(`#today-row-${working.id}`);
  const task = page.locator(`#task-${working.id}`);
  const tabToCard = async () => {
    for (let presses = 0; presses < 40; presses++) {
      await page.keyboard.press("Tab");
      if (await card.evaluate((e) => e === document.activeElement)) return;
    }
    assert.fail("Tab never reached the card");
  };
  for (const [width, height] of [
    [1366, 900],
    [390, 844],
  ]) {
    await page.setViewportSize({ width: width!, height: height! });
    await page.locator("#today-heading").focus();
    await tabToCard();
    await page.keyboard.press("Enter");
    await page.locator(`#task-${working.id}:focus`).waitFor();
    await page.goBack();
    await page.locator(`#today-row-${working.id}:focus`).waitFor();
  }
  // A phone's columns scroll inside the board, never the page.
  const fits = () =>
    page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    );
  assert.ok(await fits());
  assert.ok(
    await page
      .locator(".today-board")
      .evaluate((e) => e.scrollWidth > e.clientWidth),
  );
  await card.click();
  await task.waitFor();
  const size = await task.boundingBox();
  assert.ok(size!.width > 340);
  assert.ok(await fits());
  await page.getByRole("link", { name: "Today", exact: true }).last().click();
  await page.locator(`#today-row-${working.id}:focus`).waitFor();
});

test("J and K go down the filtered board's columns in turn", async (t, browser) => {
  const { add, credential, f, page } = await twoRepositories(t, browser);
  await add("octo/alpha", "Wait for paint", { stage: "held" });
  const stopped = await add("octo/alpha", "Hang the lamp", {
    stage: "reviewing",
  });
  await f.service.repositories.updateTask(
    stopped.id,
    credential.id,
    { stage: "stopped" },
    f.service.access(),
    () => {},
  );
  await add("octo/alpha", "Tune the bell");
  await page.locator(`#today-row-${stopped.id}`).getByText("Stopped").waitFor();
  await page.locator(".today-column", { hasText: "Tune the bell" }).waitFor();
  await page
    .getByLabel("Repository", { exact: true })
    .selectOption("octo/alpha");
  // The keys are ignored while the filter itself has focus.
  await page.locator("#today-heading").focus();
  const cards = await page
    .locator(".today-board .today-row-title")
    .allTextContents();
  // The other repository's task is filtered out, and the held one is last in Up next.
  assert.deepEqual(cards, [
    "Tune the bell",
    "Wait for paint",
    "Fix the sign",
    "Hang the lamp",
    "Ship the font",
  ]);
  const open = (title: string) =>
    page.locator('[aria-current="true"]', { hasText: title }).waitFor();
  // From the question about this repository, then down each column.
  await open("Merge the sign fix?");
  for (const title of cards) {
    await page.keyboard.press("j");
    await open(title);
  }
  for (const title of cards.slice(0, -1).reverse()) {
    await page.keyboard.press("k");
    await open(title);
  }
});

test("a focused card keeps focus when its task changes column, unless the operator has left it", async (t, browser) => {
  const { credential, f, page, working } = await twoRepositories(t, browser);
  const move = (stage: "reviewing" | "merging") =>
    f.service.repositories.updateTask(
      working.id,
      credential.id,
      { stage },
      f.service.access(),
      () => {},
    );
  const card = page.locator(`#today-row-${working.id}`);
  await card.focus();
  await move("reviewing");
  await page
    .locator(`[data-column="review"] #today-row-${working.id}:focus`)
    .waitFor({ timeout: 10_000 });
  await card.blur();
  await move("merging");
  await page
    .locator(`[data-column="ready"] #today-row-${working.id}`)
    .waitFor({ timeout: 10_000 });
  assert.equal(
    await page.evaluate(() => document.activeElement === document.body),
    true,
  );
});

test("Settings adds, changes, removes and restores a repository, and Today without one looks as before", async (t, browser) => {
  const { f, page, web } = await signedInPage(t, browser, "/settings");
  const section = page.getByRole("region", { name: "Repositories" });
  const add = page.getByRole("dialog", { name: "Add a repository" });
  const openAdd = section.getByRole("button", { name: "Add repository" });
  await section.getByText("No repositories yet.").waitFor();
  const addAlpha = async () => {
    await openAdd.click();
    assert.equal(await add.getByLabel("Slots").inputValue(), "3");
    assert.equal(
      await add.getByLabel("Merge without asking").isChecked(),
      false,
    );
    await add.getByLabel("GitHub repository").fill("octo/alpha");
    await add
      .getByLabel("Lead's T3 thread")
      .fill("t3-thread://v2/env-1/lead-thread");
    await add.getByRole("button", { name: "Add repository" }).click();
  };
  await addAlpha();
  await add.waitFor({ state: "detached" });
  const alpha = section
    .getByRole("listitem")
    .filter({ has: page.getByRole("heading", { name: "octo/alpha" }) });
  await alpha.getByText("Lead: lead-thread", { exact: true }).waitFor();
  const slots = alpha.getByLabel("Slots for octo/alpha");
  const merge = alpha.getByLabel("Merge without asking for octo/alpha");
  // Both save as they change, with no Save, even one changed while the other still saves.
  const saved = () => {
    const row = f.db
      .prepare("SELECT slots, mergeWithoutAsking FROM repositories")
      .get();
    return [row?.slots, row?.mergeWithoutAsking];
  };
  let updates = 0;
  await page.route(/\/repositories\/[^/]+$/, async (route) => {
    if (updates++ === 0) await page.waitForTimeout(300);
    await route.continue();
  });
  await slots.fill("5");
  await merge.click();
  await until(() => String(saved()) === "5,1");
  assert.equal(updates, 2);
  // Slots that can't be saved say why, and stay to be corrected.
  await slots.fill("50");
  await slots.press("Enter");
  await alpha
    .getByRole("alert")
    .getByText("Slots are a number from 1 to 20.")
    .waitFor();
  assert.equal(await slots.inputValue(), "50");
  // Saving the other leaves the refusal, as the slots shown still aren't saved.
  await merge.click();
  await until(() => String(saved()) === "5,0");
  assert.equal(await slots.inputValue(), "50");
  assert.ok(await alpha.getByRole("alert").isVisible());
  await merge.click();
  await until(() => String(saved()) === "5,1");
  await slots.fill("5");
  await slots.press("ArrowUp");
  await until(() => String(saved()) === "6,1");
  await page.reload();
  assert.equal(await slots.inputValue(), "6");
  assert.ok(await merge.isChecked());
  // A name already there is refused, and what was typed stays.
  await addAlpha();
  await add.getByText("That repository is already in cab.").waitFor();
  assert.equal(
    await add.getByLabel("GitHub repository").inputValue(),
    "octo/alpha",
  );
  await add.getByRole("button", { name: "Cancel" }).click();

  // A removal whose answer was lost still leaves the list as the service has it.
  const removal = /\/repositories\/[^/]+\/remove$/;
  await page.route(removal, async (route) => {
    await route.fetch();
    await route.abort();
  });
  const remove = async () => {
    await alpha.getByRole("button", { name: "Edit octo/alpha" }).click();
    await page
      .getByRole("dialog", { name: "octo/alpha's lead" })
      .getByRole("button", { name: "Remove repository" })
      .click();
  };
  await remove();
  await alpha.waitFor({ state: "detached" });
  await page.unroute(removal);
  await addAlpha();

  await remove();
  await section
    .getByText("octo/alpha removed. Add it again to bring its tasks back.")
    .waitFor();
  // Its row is gone, so focus is on the section's heading.
  await until(() =>
    section
      .getByRole("heading", { name: "Repositories" })
      .evaluate((el) => el === document.activeElement),
  );
  await page.goto(`${web.origin}/today`);
  await page.getByRole("heading", { name: "Today" }).waitFor();
  assert.equal(await page.getByLabel("Repository", { exact: true }).count(), 0);
  assert.equal(await page.getByRole("group", { name: "Layout" }).count(), 0);
  await page.goto(`${web.origin}/settings`);
  await addAlpha();
  await alpha.waitFor();
});

test("a repository's next save keeps one whose answer was lost, and removing it waits for a save under way", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  f.service.repositories.add(
    { name: "octo/alpha", leadThread: "lead-thread" },
    () => {},
  );
  await page.getByRole("link", { name: "Settings" }).click();
  const alpha = page
    .getByRole("region", { name: "Repositories" })
    .getByRole("listitem");
  const slots = alpha.getByLabel("Slots for octo/alpha");
  const merge = alpha.getByLabel("Merge without asking for octo/alpha");
  const saved = () => {
    const row = f.db
      .prepare("SELECT slots, mergeWithoutAsking FROM repositories")
      .get();
    return [row?.slots, row?.mergeWithoutAsking];
  };
  await slots.waitFor();

  // Saved, but neither its answer nor the list read after it arrives.
  const update = /\/repositories\/[^/]+$/;
  const list = /\/repositories$/;
  await page.route(update, async (route) => {
    await page.route(list, (read) => read.abort());
    await route.fetch();
    await route.abort();
  });
  await slots.fill("5");
  await slots.press("Enter");
  await alpha.getByRole("alert").waitFor();
  assert.deepEqual(saved(), [5, 0]);
  // With no way to read what cab holds, the next save sends nothing.
  await merge.click();
  await until(async () => (await alpha.getByRole("alert").count()) === 2);
  assert.deepEqual(saved(), [5, 0]);
  await page.unroute(update);
  await page.unroute(list);
  await merge.click();
  await until(() => String(saved()) === "5,1");

  const sent: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/remove")) sent.push("remove");
  });
  await page.route(update, async (route) => {
    await page.waitForTimeout(300);
    sent.push("saved");
    await route.continue();
  });
  await slots.fill("7");
  await alpha.getByRole("button", { name: "Edit octo/alpha" }).click();
  await page
    .getByRole("dialog", { name: "octo/alpha's lead" })
    .getByRole("button", { name: "Remove repository" })
    .click();
  await alpha.waitFor({ state: "detached" });
  assert.deepEqual(sent, ["saved", "remove"]);
});

test("a repository added with a display name goes by it in Settings and on Today, and by owner/repo once it is cleared", async (t, browser) => {
  const { page, web } = await signedInPage(t, browser, "/settings");
  const section = page.getByRole("region", { name: "Repositories" });
  const add = page.getByRole("dialog", { name: "Add a repository" });
  await section.getByRole("button", { name: "Add repository" }).click();
  await add.getByLabel("GitHub repository").fill("acme/garden");
  const name = add.getByLabel("Display name");
  assert.equal(await name.getAttribute("placeholder"), "acme/garden");
  await name.fill("Garden app");
  await add.getByLabel("Lead's T3 thread").fill("lead-thread");
  await add.getByRole("button", { name: "Add repository" }).click();
  await section.getByRole("heading", { name: "Garden app" }).waitFor();
  await section.getByText("acme/garden", { exact: true }).waitFor();

  const filtered = async () => {
    await page.goto(`${web.origin}/today`);
    const filter = page.getByLabel("Repository", { exact: true });
    await filter.waitFor();
    return filter.locator("option").allTextContents();
  };
  assert.deepEqual(await filtered(), ["All", "Garden app"]);

  await page.goto(`${web.origin}/settings`);
  await section.getByRole("button", { name: "Edit Garden app" }).click();
  const garden = page.getByRole("dialog", { name: "Garden app's lead" });
  await garden.getByLabel("Display name").fill("");
  await garden.getByRole("button", { name: "Save" }).click();
  await section.getByRole("heading", { name: "acme/garden" }).waitFor();
  assert.deepEqual(await filtered(), ["All", "acme/garden"]);
});

test("Settings lists a folder's T3 threads to choose the lead from, again once saved, and takes a pasted link when no project holds the folder", async (t, browser) => {
  const tools = await fakeRepositoryTools(t);
  const thread = (threadId: string, title: string, minute: number) => ({
    threadId,
    title,
    projectId: "garden",
    updatedAt: new Date(Date.UTC(2026, 11, 1, 10, minute)).toISOString(),
    settled: false,
    parentThreadId: null,
  });
  await tools.threadList("/work/garden", [
    thread("weather-lead", "Weather widget lead", 2),
    thread("garden-lead", "Garden planner lead", 1),
  ]);
  const { page } = await signedInPage(t, browser, "/settings", {
    agent: { runtime: "claude" },
    sources: tools.sources,
  });
  const section = page.getByRole("region", { name: "Repositories" });
  const add = page.getByRole("dialog", { name: "Add a repository" });
  const openAdd = section.getByRole("button", { name: "Add repository" });
  const folder = add.getByLabel("T3 project folder");
  const lead = add.getByLabel("Lead's T3 thread");
  const pasted = add.getByLabel("Thread ID or link", { exact: true });
  await openAdd.click();
  // Enter in the folder lists its threads rather than adding the repository.
  await folder.fill("/work/garden");
  await folder.press("Enter");
  await lead
    .locator("option", { hasText: "Garden planner lead" })
    .waitFor({ state: "attached" });
  assert.ok(await add.isVisible());
  // Emptied, or holding an id the list has, the pasted field stays while it is typed in.
  await lead.selectOption({ label: "Paste a thread ID or link" });
  await pasted.fill("");
  await pasted.fill("garden-lead");
  assert.equal(await pasted.inputValue(), "garden-lead");
  await add.getByLabel("GitHub repository").fill("octo/alpha");
  await lead.selectOption({ label: "Garden planner lead" });
  await add.getByRole("button", { name: "Add repository" }).click();

  // Its row names the lead, and its dialog lists the saved folder's threads as it opens.
  await section
    .getByText("Lead: Garden planner lead · /work/garden", { exact: true })
    .waitFor();
  await section.getByRole("button", { name: "Edit octo/alpha" }).click();
  const alpha = page.getByRole("dialog", { name: "octo/alpha's lead" });
  const alphaLead = alpha.getByLabel("Lead's T3 thread");
  await alphaLead
    .locator("option", { hasText: "Weather widget lead" })
    .waitFor({ state: "attached" });
  assert.equal(await alphaLead.inputValue(), "garden-lead");
  assert.equal(
    await alpha.getByLabel("T3 project folder").inputValue(),
    "/work/garden",
  );
  await alphaLead.selectOption({ label: "Weather widget lead" });
  await alpha.getByRole("button", { name: "Save" }).click();
  await section
    .getByText("Lead: Weather widget lead · /work/garden", { exact: true })
    .waitFor();
  // Add starts again, without the folder or its list.
  await openAdd.click();
  assert.equal(await folder.inputValue(), "");

  // A folder no project holds says so, and a pasted link still adds.
  await add.getByLabel("GitHub repository").fill("octo/beta");
  await folder.fill("/elsewhere");
  await add.getByRole("button", { name: "List threads" }).click();
  await add.getByText("No T3 project contains that folder.").waitFor();
  await lead.fill("t3-thread://v2/env-1/other-lead");
  await add.getByRole("button", { name: "Add repository" }).click();
  await section
    .getByText("Lead: other-lead · /elsewhere", { exact: true })
    .waitFor();
  await section.getByRole("button", { name: "Edit octo/beta" }).click();
  const beta = page.getByRole("dialog", { name: "octo/beta's lead" });
  await beta.getByText("No T3 project contains that folder.").waitFor();
  assert.equal(
    await beta.getByLabel("Lead's T3 thread").inputValue(),
    "other-lead",
  );
});
