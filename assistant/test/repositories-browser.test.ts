import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { Browser } from "playwright";
import {
  browserTest as test,
  fakeRepositoryTools,
  signedInPage,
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
    /^Fix the sign Working octo\/alpha · [^·]+$/,
  );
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

test("Settings adds, changes, removes and restores a repository, and Today without one looks as before", async (t, browser) => {
  const { page, web } = await signedInPage(t, browser, "/settings");
  const section = page.getByRole("region", { name: "Repositories" });
  const add = section.getByRole("form", { name: "Add a repository" });
  await section.getByText("No repositories yet.").waitFor();
  const addAlpha = async () => {
    await add.getByLabel("GitHub repository").fill("octo/alpha");
    await add
      .getByLabel("Lead's T3 thread")
      .fill("t3-thread://v2/env-1/lead-thread");
    await add.getByRole("button", { name: "Add repository" }).click();
  };
  assert.equal(await add.getByLabel("Slots").inputValue(), "3");
  assert.equal(await add.getByLabel("Merge without asking").isChecked(), false);
  await addAlpha();
  const alpha = section.getByRole("form", { name: "octo/alpha" });
  assert.equal(
    await alpha.getByLabel("Lead's T3 thread").inputValue(),
    "lead-thread",
  );
  await alpha.getByLabel("Slots").fill("5");
  await alpha.getByLabel("Merge without asking").check();
  await alpha.getByRole("button", { name: "Save octo/alpha" }).click();
  await alpha
    .getByRole("button", { name: "Save octo/alpha" })
    .waitFor({ state: "detached" });
  await page.reload();
  assert.equal(await alpha.getByLabel("Slots").inputValue(), "5");
  assert.ok(await alpha.getByLabel("Merge without asking").isChecked());
  // A name already there is refused, and what was typed stays.
  await addAlpha();
  await section.getByText("That repository is already in cab.").waitFor();
  assert.equal(
    await add.getByLabel("GitHub repository").inputValue(),
    "octo/alpha",
  );

  // A removal whose answer was lost still leaves the list as the service has it.
  const removal = /\/repositories\/[^/]+\/remove$/;
  await page.route(removal, async (route) => {
    await route.fetch();
    await route.abort();
  });
  await alpha.getByRole("button", { name: "Remove octo/alpha" }).click();
  await alpha.waitFor({ state: "detached" });
  await page.unroute(removal);
  await addAlpha();

  await alpha.getByRole("button", { name: "Remove octo/alpha" }).click();
  await section
    .getByText("octo/alpha removed. Add it again to bring its tasks back.")
    .waitFor();
  await page.goto(`${web.origin}/today`);
  await page.getByRole("heading", { name: "Today" }).waitFor();
  assert.equal(await page.getByLabel("Repository", { exact: true }).count(), 0);
  await page.goto(`${web.origin}/settings`);
  await addAlpha();
  await alpha.waitFor();
});

test("a repository added with a display name goes by it in Settings and on Today, and by owner/repo once it is cleared", async (t, browser) => {
  const { page, web } = await signedInPage(t, browser, "/settings");
  const section = page.getByRole("region", { name: "Repositories" });
  const add = section.getByRole("form", { name: "Add a repository" });
  await section.getByText("No repositories yet.").waitFor();
  await add.getByLabel("GitHub repository").fill("acme/garden");
  const name = add.getByLabel("Display name");
  assert.equal(await name.getAttribute("placeholder"), "acme/garden");
  await name.fill("Garden app");
  await add.getByLabel("Lead's T3 thread").fill("lead-thread");
  await add.getByRole("button", { name: "Add repository" }).click();
  const garden = section.getByRole("form", { name: "Garden app" });
  await garden.getByRole("heading", { name: "Garden app" }).waitFor();
  await garden.getByText("acme/garden", { exact: true }).waitFor();

  const filtered = async () => {
    await page.goto(`${web.origin}/today`);
    const filter = page.getByLabel("Repository", { exact: true });
    await filter.waitFor();
    return filter.locator("option").allTextContents();
  };
  assert.deepEqual(await filtered(), ["All", "Garden app"]);

  await page.goto(`${web.origin}/settings`);
  await garden.getByLabel("Display name").fill("");
  await garden.getByRole("button", { name: "Save Garden app" }).click();
  await section
    .getByRole("form", { name: "acme/garden" })
    .getByRole("heading", { name: "acme/garden" })
    .waitFor();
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
  const add = section.getByRole("form", { name: "Add a repository" });
  const folder = add.getByLabel("T3 project folder");
  const lead = add.getByLabel("Lead's T3 thread");
  const pasted = add.getByLabel("Thread ID or link", { exact: true });
  await section.getByText("No repositories yet.").waitFor();
  // Enter in the folder lists its threads rather than adding the repository.
  await folder.fill("/work/garden");
  await folder.press("Enter");
  await lead
    .locator("option", { hasText: "Garden planner lead" })
    .waitFor({ state: "attached" });
  assert.equal(await section.getByRole("form").count(), 1);
  // Emptied, or holding an id the list has, the pasted field stays while it is typed in.
  await lead.selectOption({ label: "Paste a thread ID or link" });
  await pasted.fill("");
  await pasted.fill("garden-lead");
  assert.equal(await pasted.inputValue(), "garden-lead");
  await add.getByLabel("GitHub repository").fill("octo/alpha");
  await lead.selectOption({ label: "Garden planner lead" });
  await add.getByRole("button", { name: "Add repository" }).click();

  // Its own form lists the saved folder's threads as it opens, the lead chosen.
  const alpha = section.getByRole("form", { name: "octo/alpha" });
  const alphaLead = alpha.getByLabel("Lead's T3 thread");
  await alphaLead
    .locator("option", { hasText: "Weather widget lead" })
    .waitFor({ state: "attached" });
  assert.equal(await alphaLead.inputValue(), "garden-lead");
  assert.equal(
    await alpha.getByLabel("T3 project folder").inputValue(),
    "/work/garden",
  );
  // Add starts again, without the folder or its list.
  assert.equal(await folder.inputValue(), "");

  // A folder no project holds says so, and a pasted link still adds.
  await add.getByLabel("GitHub repository").fill("octo/beta");
  await folder.fill("/elsewhere");
  await add.getByRole("button", { name: "List threads" }).click();
  await add.getByText("No T3 project contains that folder.").waitFor();
  await lead.fill("t3-thread://v2/env-1/other-lead");
  await add.getByRole("button", { name: "Add repository" }).click();
  const beta = section.getByRole("form", { name: "octo/beta" });
  await beta.getByText("No T3 project contains that folder.").waitFor();
  assert.equal(
    await beta.getByLabel("Lead's T3 thread").inputValue(),
    "other-lead",
  );
});
