import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { browserSuite } from "../fixtures/browser-diagnostics.js";
import { completedLead } from "../fixtures/completed-lead.js";
import { createOperatorFixture } from "../fixtures/operator-web.js";
import { openTaskDetails, openTaskTab } from "../fixtures/task-tabs.js";
import { seedReviewTask } from "../fixtures/task-review.js";
import { recordDeliveredHeads } from "../fixtures/workspace-removal.js";
import { WorkspaceLifecycleStore } from "../../src/core/workspace-lifecycle.js";

const test = browserSuite("ui-task-workspace-remove");

type Fixture = Awaited<ReturnType<typeof createOperatorFixture>>;

const finish = (f: Fixture, taskId: string) => {
  const domain = f.service.domain();
  const task = domain.task(taskId);
  domain.execute({
    type: "task.configure",
    actor: "operator",
    key: randomUUID(),
    projectId: String(task.projectId),
    taskId,
    expectedVersion: Number(task.version),
    state: "done",
  } as never);
};

const goes = [
  "Each repository's worktree, with its ignored files such as dependencies and build output",
  "The scratch directory",
  "Other files at the workspace root",
  "The workspace's Claude temporary directory",
];
const stays = [
  "The branches the agent pushed, and its change requests",
  "Results, readable from their commits",
  "Conversations and item records",
];

const dialog = (page: Page) => page.getByRole("alertdialog");
const trigger = (page: Page) =>
  page
    .locator(".page-header .task-header-actions")
    .getByRole("button", { name: "Remove workspace…" });
const focused = (page: Page) =>
  page.evaluate(() => document.activeElement?.textContent ?? "");

test("Remove workspace confirms what goes and stays, survives a lost reply and never removes a newer workspace", async (_t, j) => {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const { task: main } = await completedLead(f, "Removal project");
  const mainWorkspace = (await f.service.taskWorkspace(main.taskId))!;
  // Its agent pushed its work and registered the change request.
  await recordDeliveredHeads(f, main.taskId);
  finish(f, main.taskId);
  const stale = await seedReviewTask(f, "Stale project", "Stale task");
  finish(f, stale.taskId);
  const held = await seedReviewTask(f, "Held project", "Held task");
  // A task whose committed work no change request holds.
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        cwd,
        "-c",
        "user.name=U",
        "-c",
        "user.email=u@example.invalid",
        ...args,
      ],
      { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } },
    );
  // Enough repositories with long IDs that the refusal's 256-character message is truncated.
  const repositoryIds = Array.from({ length: 6 }, (_, index) =>
    `R_kgDOLongRepositoryIdentifier${index + 1}`.padEnd(48, "x"),
  );
  const sources = repositoryIds.map((repositoryId) => {
    const source = join(f.directory, `unpushed-${repositoryId}`);
    mkdirSync(source);
    git(source, "init", "--quiet", "--initial-branch=main");
    writeFileSync(join(source, "README.md"), "base\n");
    git(source, "add", ".");
    git(source, "commit", "--quiet", "-m", "base");
    return { repositoryId, path: source, ref: "main" };
  });
  const unpushed = await seedReviewTask(
    f,
    "Unpushed project",
    "Unpushed task",
    undefined,
    sources,
  );
  const unpushedWorkspace = (await f.service.taskWorkspace(unpushed.taskId))!;
  const heads = unpushedWorkspace.repositories.map((r) => {
    writeFileSync(join(r.workspacePath, "work.txt"), "work\n");
    git(r.workspacePath, "add", "work.txt");
    git(r.workspacePath, "commit", "--quiet", "-m", "work");
    return {
      repositoryId: r.repositoryId,
      head: git(r.workspacePath, "rev-parse", "HEAD").toString().trim(),
    };
  });
  const worktree = unpushedWorkspace.repositories[0]!.workspacePath;
  finish(f, unpushed.taskId);
  finish(f, held.taskId);
  f.seedPersistedState((db) =>
    db
      .prepare("INSERT INTO task_writer_holds (taskId, reason) VALUES (?, ?)")
      .run(held.taskId, "writer"),
  );
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  j.observe(page);
  page.setDefaultTimeout(5000);
  const commands: Array<Record<string, unknown>> = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().endsWith("/api/operator/commands")
    )
      commands.push(request.postDataJSON());
  });
  await page.goto(`${web.origin}/tasks/${main.taskId}`);
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator("main.page h1").waitFor();

  // Desktop: the action sits in the header; the confirmation opens on its safe choice.
  await trigger(page).click();
  await dialog(page)
    .getByRole("heading", {
      name: "Remove the workspace of Restore command focus?",
    })
    .waitFor();
  assert.equal(await focused(page), "Cancel");
  const text = await dialog(page).innerText();
  for (const line of [
    ...goes,
    ...stays,
    "Removal cannot be undone. cab checks again before deleting anything and refuses if work could be lost. A later turn gets a new workspace.",
  ])
    assert.ok(text.includes(line), line);
  assert.doesNotMatch(text, /archiv/i);
  // Tab stays in the dialog; Escape and Cancel both return focus to the action.
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("Tab");
    assert.equal(
      await dialog(page).evaluate((d) => d.contains(document.activeElement)),
      true,
    );
  }
  await page.keyboard.press("Escape");
  await dialog(page).waitFor({ state: "detached" });
  await page.waitForFunction(
    () => document.activeElement?.textContent === "Remove workspace…",
  );
  await trigger(page).click();
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await page.waitForFunction(
    () => document.activeElement?.textContent === "Remove workspace…",
  );
  assert.equal(commands.length, 0);

  // An unsent comment draft survives the removal and the reread it causes.
  const reply = page.getByLabel("Reply", { exact: true });
  await reply.fill("Keep this draft");
  // A reply lost after the removal: the dialog keeps the exact command, and the check replays it.
  let lose = true;
  await page.route("**/api/operator/commands", async (route) => {
    if (
      lose &&
      (route.request().postData() ?? "").includes("task.workspace.remove")
    ) {
      lose = false;
      await route.fetch();
      await route.abort();
    } else await route.fallback();
  });
  await trigger(page).click();
  await dialog(page).getByRole("button", { name: "Remove workspace" }).click();
  await dialog(page)
    .getByRole("button", { name: "Check whether it saved" })
    .click();
  await dialog(page)
    .getByText(
      "Workspace removed. The pushed branches, results and conversations remain.",
    )
    .waitFor();
  assert.equal(commands.length, 2);
  assert.deepEqual(commands[0], {
    type: "task.workspace.remove",
    key: commands[0]?.key,
    taskId: main.taskId,
    workspaceId: mainWorkspace.workspaceId,
  });
  assert.deepEqual(commands[1], commands[0]);
  assert.equal(existsSync(mainWorkspace.path), false);
  await dialog(page).getByRole("button", { name: "Close" }).click();
  await dialog(page).waitFor({ state: "detached" });
  // The action is gone with the workspace; focus lands on the header's remaining control.
  await trigger(page).waitFor({ state: "detached" });
  await page.waitForFunction(
    () => document.activeElement?.textContent === "Execution",
  );

  assert.equal(await reply.inputValue(), "Keep this draft");
  // The record shows in Task details; results and the conversation are still there.
  await openTaskDetails(page);
  await page
    .locator("[data-workspace-records]")
    .getByText(/^Workspace removed .+ \(manual\)$/)
    .waitFor();
  await openTaskTab(page, "Files");
  await page
    .getByText("The workspace was removed; file bytes are not available.")
    .first()
    .waitFor();
  // Results are read from their commits and the conversation from the store: both remain.
  await openTaskTab(page, "Overview");
  const overview = page.locator("#task-panel-overview");
  await overview
    .locator(".conv-text", { hasText: "Lead finished the first pass" })
    .first()
    .waitFor();
  const resultLink = page
    .locator(".task-inspector")
    .locator('a[href*="?result="]')
    .first();
  await resultLink.click();
  assert.equal(new URL(page.url()).pathname, `/tasks/${main.taskId}`);
  await overview.getByText("Lead finished the first pass").first().waitFor();

  // A confirmation left open while the task got a new workspace names the old one, and is refused.
  await page.goto(`${web.origin}/tasks/${stale.taskId}`);
  await trigger(page).click();
  const first = (await f.service.taskWorkspace(stale.taskId))!;
  assert.equal(
    (await f.service.removeTaskWorkspace(stale.taskId, "manual")).outcome,
    "cleaned",
  );
  const next = await f.service.provisionTask(stale.taskId, []);
  assert.notEqual(next.workspaceId, first.workspaceId);
  await dialog(page).getByRole("button", { name: "Remove workspace" }).click();
  await dialog(page)
    .getByText(
      "Workspace not removed: The task's workspace was replaced after this removal was confirmed.",
    )
    .waitFor();
  assert.equal(commands.at(-1)?.workspaceId, first.workspaceId);
  assert.equal(existsSync(next.path), true);
  assert.equal((await f.service.taskWorkspace(stale.taskId))?.state, "ready");

  // Unpushed work: the dialog lists every repository and full HEAD the discard would send, even
  // where the refusal message is truncated, and only an explicit choice sends it.
  await page.goto(`${web.origin}/tasks/${unpushed.taskId}`);
  const list = dialog(page).locator("[data-unpushed-list]");
  const refuseUnpushed = async () => {
    await trigger(page).click();
    await dialog(page)
      .getByRole("button", { name: "Remove workspace" })
      .click();
    await dialog(page)
      .getByText(/^Workspace not removed: Committed work no change request/)
      .waitFor();
    await list.waitFor();
  };
  await refuseUnpushed();
  assert.match(
    await dialog(page)
      .getByText(/^Workspace not removed: Committed work no change request/)
      .innerText(),
    /…$/,
  );
  assert.deepEqual(
    await list.locator("li").allInnerTexts(),
    heads.map((h) => `${h.repositoryId} at ${h.head}`),
  );
  const discard = dialog(page).getByRole("button", {
    name: "Discard unpushed work and remove",
  });
  // The list and its warning describe the discard button.
  assert.equal(
    await discard.evaluate(
      (b) =>
        document
          .getElementById(b.getAttribute("aria-describedby") ?? "")
          ?.hasAttribute("data-unpushed-list") ?? false,
    ),
    true,
  );
  await list
    .getByText(
      "Discarding deletes these commits with the workspace; they cannot be recovered. Cancel keeps the workspace and its work.",
    )
    .waitFor();
  assert.equal(commands.at(-1)?.discardUnpushed, undefined);
  // Cancel keeps the workspace and its work, and sends nothing more.
  const sentBeforeCancel = commands.length;
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await dialog(page).waitFor({ state: "detached" });
  assert.equal(commands.length, sentBeforeCancel);
  assert.equal(existsSync(worktree), true);
  assert.equal(
    (await f.service.taskWorkspace(unpushed.taskId))?.state,
    "ready",
  );
  await refuseUnpushed();
  await discard.click();
  // Six worktrees are removed and read back gone before the receipt.
  await dialog(page)
    .getByText(
      "Workspace removed. The pushed branches, results and conversations remain.",
    )
    .waitFor({ timeout: 30_000 });
  assert.deepEqual(commands.at(-1), {
    type: "task.workspace.remove",
    key: commands.at(-1)?.key,
    taskId: unpushed.taskId,
    workspaceId: unpushedWorkspace.workspaceId,
    discardUnpushed: heads,
  });
  assert.equal(existsSync(worktree), false);
  await dialog(page).getByRole("button", { name: "Close" }).click();

  // Phone: the action is in Task actions, and a live refusal keeps the dialog with its reason.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${web.origin}/tasks/${held.taskId}`);
  const overflow = page.locator(".page-header details.task-header-overflow");
  await overflow.locator("summary").click();
  const phoneTrigger = overflow.getByRole("button", {
    name: "Remove workspace…",
  });
  await phoneTrigger.click();
  await dialog(page).getByText("The scratch directory").waitFor();
  await page.keyboard.press("Escape");
  await dialog(page).waitFor({ state: "detached" });
  await page.waitForFunction(
    () => document.activeElement?.textContent === "Remove workspace…",
  );
  assert.equal(await phoneTrigger.isVisible(), true);
  await phoneTrigger.click();
  await dialog(page).getByRole("button", { name: "Remove workspace" }).click();
  await dialog(page)
    .getByText(
      "Workspace not removed: Task execution is not settled or its workspace is held.",
    )
    .waitFor();
  assert.equal(
    existsSync((await f.service.taskWorkspace(held.taskId))!.path),
    true,
  );
});

test("Reconcile workspace removal replaces Remove workspace while a removal is held, and finishes it", async (_t, j) => {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  // A repository-free workspace whose removal started deleting its root, then stopped.
  const held = await seedReviewTask(f, "Held removal project", "Held task");
  finish(f, held.taskId);
  const workspace = (await f.service.taskWorkspace(held.taskId))!;
  const operationId = randomUUID();
  const owner = { taskId: held.taskId, workspaceId: workspace.workspaceId };
  f.seedPersistedState((db) => {
    const lifecycle = new WorkspaceLifecycleStore(db as never);
    lifecycle.beginOperation(owner, {
      operationId,
      kind: "remove",
      trigger: "manual",
      startedAt: Date.now(),
    });
    lifecycle.recordRemovalPlan(owner, operationId, []);
    lifecycle.startEffect(owner, operationId, {
      effectId: randomUUID(),
      target: { kind: "root" },
      startedAt: Date.now(),
    });
    lifecycle.holdOperation(owner, operationId, "Workspace removal stopped");
    db.prepare(
      "UPDATE task_workspace_bindings SET state='held', reason='Workspace removal stopped' WHERE taskId=?",
    ).run(held.taskId);
    db.prepare(
      "INSERT INTO task_archival_holds (taskId, reason, ownerToken) VALUES (?, 'Workspace maintenance in progress', ?)",
    ).run(held.taskId, operationId);
  });
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  j.observe(page);
  page.setDefaultTimeout(5000);
  const commands: Array<Record<string, unknown>> = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().endsWith("/api/operator/commands")
    )
      commands.push(request.postDataJSON());
  });
  await page.goto(`${web.origin}/tasks/${held.taskId}`);
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator("main.page h1").waitFor();

  const actions = page.locator(".page-header .task-header-actions");
  const reconcile = actions.getByRole("button", {
    name: "Reconcile workspace removal…",
  });
  await reconcile.waitFor();
  assert.equal(await trigger(page).count(), 0);
  // The confirmation opens on its safe choice, and Cancel returns focus to the action.
  await reconcile.click();
  await dialog(page)
    .getByRole("heading", {
      name: "Reconcile the workspace removal of Held task?",
    })
    .waitFor();
  assert.equal(await focused(page), "Cancel");
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await dialog(page).waitFor({ state: "detached" });
  await page.waitForFunction(
    () =>
      document.activeElement?.textContent === "Reconcile workspace removal…",
  );
  assert.equal(commands.length, 0);

  await reconcile.click();
  await dialog(page).getByRole("button", { name: "Reconcile" }).click();
  await dialog(page)
    .getByText(
      "Workspace removed. The pushed branches, results and conversations remain.",
    )
    .waitFor();
  assert.deepEqual(commands, [
    {
      type: "task.workspace.reconcile",
      key: commands[0]?.key,
      taskId: held.taskId,
      workspaceId: workspace.workspaceId,
    },
  ]);
  assert.equal(existsSync(workspace.path), false);
  await dialog(page).getByRole("button", { name: "Close" }).click();
  await dialog(page).waitFor({ state: "detached" });
  await reconcile.waitFor({ state: "detached" });
  await openTaskDetails(page);
  await page
    .locator("[data-workspace-records]")
    .getByText(/^Workspace removed .+ \(manual\)$/)
    .waitFor();
});
