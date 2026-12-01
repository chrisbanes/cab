import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";
import {
  browserSuite,
  captureBrowserEvidence,
} from "../fixtures/browser-diagnostics.js";
import { createOperatorFixture } from "../fixtures/operator-web.js";
import { seedOwnQuestion } from "../fixtures/questions.js";
import { seedReviewTask } from "../fixtures/task-review.js";
import { openTaskTab } from "../fixtures/task-tabs.js";
import {
  openSearchFromSidebar,
  searchRecords,
} from "../fixtures/shell-search.js";

const test = browserSuite("operator-inspection-navigation-browser");

test("inspection sections are reached from task origins and exact direct links without substitution", async (_t, j) => {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const task = await seedReviewTask(f, "Navigation", "Navigable inspection");
  const result = task.result("Navigable inspection result", {
    sourceId: task.source.sourceId,
  });
  const workspace = await f.service.taskWorkspace(task.taskId);
  assert.ok(workspace);
  await writeFile(join(workspace.path, "notes.md"), "navigation notes\n");

  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  j.observe(page);
  page.setDefaultTimeout(10_000);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const files = page.locator("#files");

  // Board origin → task → Files → back restores the board and its filter.
  await page.goto(
    `${web.origin}/projects/${task.projectId}?view=board&q=Navigable&ready=any`,
  );
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page
    .getByRole("heading", { name: "Navigation", exact: true })
    .waitFor();
  const boardURL = page.url();
  await page
    .getByRole("link", { name: /Navigable inspection/ })
    .first()
    .click();
  await openTaskTab(page, "Files");
  await files.getByRole("button", { name: /notes\.md/ }).click();
  await files.getByText("navigation notes", { exact: true }).waitFor();
  await page
    .getByRole("link", { name: "Back to originating view", exact: true })
    .click();
  await page
    .getByRole("heading", { name: "Navigation", exact: true })
    .waitFor();
  assert.equal(page.url(), boardURL);

  // Search origin → exact historical result → Files → back keeps the query.
  await openSearchFromSidebar(page);
  await searchRecords(page, "Navigable inspection result", {
    historical: true,
  });
  await page.locator(`[data-search-record="${result.resultId}"]`).waitFor();
  const searchURL = page.url();
  await page.locator(`[data-search-record="${result.resultId}"] a`).click();
  await page
    .locator("#review")
    .getByText("Navigable inspection result", { exact: true })
    .waitFor();
  assert.ok(page.url().includes(`result=${result.resultId}`));
  await openTaskTab(page, "Files");
  await files.getByRole("button", { name: /notes\.md/ }).click();
  await files.getByText("navigation notes", { exact: true }).waitFor();
  await page
    .getByRole("link", { name: "Back to originating view", exact: true })
    .click();
  await page.locator(`[data-search-record="${result.resultId}"]`).waitFor();
  assert.equal(page.url(), searchURL);
  await captureBrowserEvidence(page, "1366-search-return-after-files");

  // Exact direct links resolve their context; missing material is explained.
  const base = `${web.origin}/tasks/${task.taskId}`;
  await page.goto(`${base}?section=files&path=notes.md`);
  await files.getByText("navigation notes", { exact: true }).waitFor();
  await page.goto(`${base}?section=files&path=/notes.md`);
  await files
    .getByText("The linked file path is not valid, so no file was opened.")
    .waitFor();
  assert.equal(await files.getByText("navigation notes").count(), 0);
  await page.goto(`${base}?section=files&path=missing.md`);
  await files.getByText(/Preview is (missing|unavailable)/).waitFor();
  assert.equal(await files.getByText("navigation notes").count(), 0);
  await page.goto(`${base}?section=changes&target=last-turn`);
  await page.waitForFunction(
    () =>
      document.querySelector<HTMLSelectElement>(
        'select[aria-label="Comparison target"]',
      )?.value === "last-turn",
  );
  await page.goto(`${base}?section=local-review&review=${randomUUID()}`);
  await page
    .locator("#local-review")
    .getByText(/This sent review is unavailable or not authorised/)
    .waitFor();

  // Phone entry keeps the same task-scoped inspection.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}?section=files&path=notes.md`);
  await files.getByText("navigation notes", { exact: true }).waitFor();
  assert.ok(
    (await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    )) <= 1,
  );
  await captureBrowserEvidence(page, "390-direct-file-link", {
    fullPage: false,
  });

  assert.equal(f.service.taskHold(task.taskId), undefined);
  assert.deepEqual(pageErrors, []);
});

test("Inbox tab, project list and Inbox request origins return correctly from Files", async (_t, j) => {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const task = await seedReviewTask(f, "Origin project", "Origin inspection");
  const question = await seedOwnQuestion(f);
  for (const taskId of [task.taskId, question.taskId]) {
    const workspace = await f.service.taskWorkspace(taskId);
    assert.ok(workspace);
    await writeFile(join(workspace.path, "notes.md"), "origin notes\n");
  }

  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  j.observe(page);
  page.setDefaultTimeout(10_000);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const files = page.locator("#files");
  const inspectAndReturn = async () => {
    // Task evidence opens the conversation on Overview, so Files is reached through its tab.
    await openTaskTab(page, "Files");
    await files.getByRole("button", { name: /notes\.md/ }).click();
    await files.getByText("origin notes", { exact: true }).waitFor();
    await page
      .getByRole("link", { name: "Back to originating view", exact: true })
      .click();
  };

  // The Inbox's In progress tab → task → Files → back.
  await page.goto(`${web.origin}/inbox?tab=in-progress`);
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();
  const inProgressURL = page.url();
  await page
    .getByRole("link", { name: /Origin inspection/ })
    .first()
    .click();
  await inspectAndReturn();
  await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();
  assert.equal(page.url(), inProgressURL);

  // Project list → task → Files → back.
  const projectURL = `${web.origin}/projects/${task.projectId}?ready=any`;
  await page.goto(projectURL);
  await page
    .getByRole("link", { name: /Origin inspection/ })
    .first()
    .click();
  await inspectAndReturn();
  await page
    .getByRole("link", { name: /Origin inspection/ })
    .first()
    .waitFor();
  assert.equal(page.url(), projectURL);

  // Inbox request → task evidence → Files → back to that request, not a task list.
  const interactionId = f.service.coordinationView().readTask(question.taskId)
    .questions[0]?.interactionId;
  assert.ok(interactionId);
  await page.goto(`${web.origin}/inbox`);
  // The first request opens by itself on a wide layout, so address the queue row.
  await page.locator(`.inbox-row[data-record-id="${interactionId}"]`).click();
  await page.getByRole("link", { name: "Item evidence", exact: true }).click();
  await inspectAndReturn();
  await page.getByRole("region", { name: "Selected request" }).waitFor();
  assert.ok(page.url().includes("/inbox"));
  assert.ok(page.url().includes(interactionId));

  assert.equal(f.service.taskHold(task.taskId), undefined);
  assert.deepEqual(pageErrors, []);
});
