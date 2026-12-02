import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  type Browser,
  type Page,
  type Request,
  type Route,
  chromium,
} from "playwright";
import type { TestContext } from "node:test";
import {
  type BrowserJourney,
  browserSuite,
  captureBrowserEvidence,
} from "../fixtures/browser-diagnostics.js";
import { createOperatorFixture } from "../fixtures/operator-web.js";
import { signOutFromSidebar } from "../fixtures/operator-account.js";
import { seedTaskResult } from "../fixtures/task-review.js";
import { openOverviewCard, openTaskTab } from "../fixtures/task-tabs.js";
import { openSearchFromSidebar } from "../fixtures/shell-search.js";
import { githubFake } from "../fixtures/delivery-fixture.js";

const test = browserSuite("operator-comments-browser");
/** Service vocabulary, digits and codes that never appear in a message (see the Settings wording test). */
const serviceWords =
  /recorded|receipt|observation|admission|reconcile|submission|revision|\d|project\.|conflict|invalid/i;
/** Sets the viewing reference and waits for the service to answer it. */
const setViewingReference = async (page: Page) => {
  await openTaskTab(page, "Review");
  await Promise.all([
    page.waitForResponse(
      (r) =>
        r.url().includes("/api/operator/commands") &&
        (r.request().postData() ?? "").includes("review.view"),
    ),
    page
      .getByRole("button", { name: "Set viewing reference", exact: true })
      .click(),
  ]);
  await openTaskTab(page, "Overview");
};
/** The journey's current phase, named in a failure so a recurrence says where it stopped. */
let phase = "fixture and sign-in";
async function approvalModeJourney(_t: TestContext, j: BrowserJourney) {
  const previousSource = process.env.FIXTURE_SOURCE;
  process.env.FIXTURE_SOURCE = "offline-comment-source-value";
  _t.after(() => {
    if (previousSource === undefined) delete process.env.FIXTURE_SOURCE;
    else process.env.FIXTURE_SOURCE = previousSource;
    delete process.env.FIXTURE_COMMENTS_DELIVERY_CREDENTIAL;
  });
  const issue = {
    providerInstance: "github.com" as const,
    nodeId: "I1",
    repositoryId: "R1",
    repositoryName: "org/repo",
    number: 1,
    title: "Imported comment task",
    body: "Supplied GitHub brief",
    state: "open" as const,
    labels: ["ready"],
    projectFields: [],
  };
  let effects = 0,
    settled = false,
    sourceComplete = true;
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(
      () => ({
        async readSelection() {
          return sourceComplete
            ? { complete: true as const, issues: [issue], reason: null }
            : {
                complete: false as const,
                issues: [issue],
                reason: "partial-retained-observation",
              };
        },
        async readBlockers() {
          return { complete: true, blockers: [], reason: null };
        },
        async readIssueStatus() {
          return { status: "open" };
        },
      }),
      {
        ...githubFake(() => ({
          async preflight() {
            return { nodeId: "I1" };
          },
          async performAction() {
            effects++;
            return {
              state: "uncertain",
              reason: "response-lost",
              receipt: null,
            };
          },
          async inspectAction() {
            return settled
              ? {
                  state: "confirmed-success",
                  reason: null,
                  receipt: { nodeId: "C1" },
                }
              : { state: "uncertain", reason: "unproved", receipt: null };
          },
          async inspectPr() {
            throw Error("No PR in fixture");
          },
        })),
      },
      j.fixtureOptions,
    ),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const d = f.service.domain(),
    profileId = randomUUID(),
    projectId = randomUUID();
  d.execute({
    type: "profile.create",
    actor: "operator",
    key: randomUUID(),
    profileId,
    name: "Accountable lead",
    instructions: "Coordinate",
    capabilities: "review",
  });
  d.execute({
    type: "project.create",
    actor: "operator",
    key: randomUUID(),
    projectId,
    name: "Comment project",
    leadProfileId: profileId,
  });
  d.execute({
    type: "github.configure",
    actor: "operator",
    key: randomUUID(),
    projectId,
    expectedVersion: 1,
    credentialRef: "env:FIXTURE_SOURCE",
    selections: [
      {
        id: "repo",
        kind: "repository",
        repositoryId: "R1",
        owner: "org",
        name: "repo",
      },
    ],
    readiness: {
      mode: "any",
      conditions: [{ kind: "label", operator: "has", name: "ready" }],
    },
  });
  d.execute({
    type: "github.activate",
    actor: "operator",
    key: randomUUID(),
    projectId,
    selectionId: "repo",
    expectedVersion: 2,
  });
  await f.service.refreshGitHub();
  const taskId = String(f.service.githubSources().issue("I1")?.taskId);
  const lead = d.ensureLeadAssignment(taskId);
  await f.service.provisionTask(taskId);
  // A unique non-empty delivery credential, set after provisioning so no runtime env snapshot
  // holds its value (which would hold delivery).
  process.env.FIXTURE_COMMENTS_DELIVERY_CREDENTIAL = `fixture-${randomUUID()}`;
  d.execute({
    type: "delivery.configure",
    actor: "operator",
    key: randomUUID(),
    projectId,
    expectedVersion: 1,
    credentialRef: "env:FIXTURE_COMMENTS_DELIVERY_CREDENTIAL",
    grants: [{ action: "issue.comment", repositoryId: "R1", mode: "approval" }],
  });
  d.execute({
    type: "project.configure",
    actor: "operator",
    key: randomUUID(),
    projectId,
    expectedVersion: Number(d.project(projectId).version),
    paused: false,
  });
  // The project links the issue's repository, which the imported issue already names.
  f.seedPersistedState((db) =>
    db
      .prepare(
        "UPDATE project_repository_links SET version=version+1, links=? WHERE projectId=?",
      )
      .run(
        JSON.stringify([
          {
            codeHost: "github",
            host: "github.com",
            repositoryId: "R1",
            path: "/fixture/r1",
            ref: "main",
            gitCommonDirectory: "/fixture/r1/.git",
          },
        ]),
        projectId,
      ),
  );
  phase = "viewing reference";
  // A viewing reference needs a result to view.
  seedTaskResult(f, taskId, String(lead?.id), "Recorded fixture result", {
    sourceId: f.service.taskReview().sources(taskId).at(-1)!.sourceId,
  });
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  j.observe(page);
  page.setDefaultTimeout(5000);
  // Page-side evidence for the source segment: whether the app itself started and
  // settled each task read, independent of Playwright's request events.
  await page.addInitScript((taskPath) => {
    const counts = { started: 0, settled: 0, failed: 0 };
    Object.assign(window, { taskFetches: counts });
    const original = window.fetch;
    window.fetch = (input, init) => {
      const result = original(input, init);
      if (new URL(String(input), location.href).pathname !== taskPath)
        return result;
      counts.started++;
      result.then(
        () => counts.settled++,
        () => counts.failed++,
      );
      return result;
    };
  }, `/api/operator/tasks/${taskId}`);
  await page.goto(`${web.origin}/tasks/${taskId}`);
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page
    .getByRole("radio", { name: "Post GitHub comment", exact: true })
    .click();
  await page
    .getByLabel("Reply", { exact: true })
    .fill("Exact operator comment body");
  await page
    .getByRole("radio", { name: "Comment on item", exact: true })
    .click();
  await page
    .getByLabel("Reply", { exact: true })
    .fill("Unfinished local message beside GitHub draft");
  await page
    .getByRole("radio", { name: "Post GitHub comment", exact: true })
    .click();
  await openOverviewCard(page, "brief");
  await page
    .getByRole("button", { name: "Ask lead about brief", exact: true })
    .click();
  // The contextual ask is the lead's own draft; the shared comment's text is untouched beside it.
  assert.equal(
    await page.getByLabel("Reply", { exact: true }).inputValue(),
    "Please review source revision 1.",
  );
  assert.equal(await page.getByText(/^Immutable reference:/).count(), 1);
  assert.equal(
    await page
      .getByLabel("Reply", { exact: true })
      .evaluate((el) => el === document.activeElement),
    true,
  );
  await page
    .getByRole("radio", { name: "Post GitHub comment", exact: true })
    .click();
  assert.equal(
    await page.getByLabel("Reply", { exact: true }).inputValue(),
    "Exact operator comment body",
  );
  await page
    .getByRole("radio", { name: "Comment on item", exact: true })
    .click();
  assert.equal(
    await page.getByLabel("Reply", { exact: true }).inputValue(),
    "Unfinished local message beside GitHub draft",
  );
  await page.getByLabel("Reply", { exact: true }).fill("");
  await openOverviewCard(page, "brief");
  await page
    .getByRole("button", { name: "Ask lead about brief", exact: true })
    .click();
  // The lead draft and its reference were kept, so a second ask retargets nothing.
  await page
    .getByText(
      "Existing lead draft and reference retained. Finish or clear it before starting a new contextual reply.",
      { exact: true },
    )
    .waitFor();
  assert.deepEqual(
    JSON.parse(
      (await page.getByText(/^Immutable reference:/).textContent())!.slice(
        "Immutable reference: ".length,
      ),
    ),
    { sourceId: f.service.taskReview().sources(taskId).at(-1)!.sourceId },
  );
  await page
    .getByRole("radio", { name: "Post GitHub comment", exact: true })
    .click();
  assert.equal(
    await page.getByLabel("Reply", { exact: true }).inputValue(),
    "Exact operator comment body",
  );
  assert.equal(
    await page
      .getByRole("button", { name: "Post comment", exact: true })
      .isEnabled(),
    false,
  );
  phase = "draft refusal";
  // An earlier viewing-reference outcome must not hide the refusal of a draft that cannot be sent.
  await openTaskTab(page, "Review");
  await page
    .getByRole("button", { name: "Set viewing reference", exact: true })
    .click();
  await page.getByText("Viewing reference set.", { exact: true }).waitFor();
  await openTaskTab(page, "Overview");
  phase = "lost review and confirmation responses";
  // Lose actual committed review and confirmation responses, retaining normalized
  // immutable commands independently of the editable whitespace in the draft.
  await page.getByLabel("Reply", { exact: true }).fill("x".repeat(16001));
  await page
    .getByRole("button", { name: "Review exact GitHub comment", exact: true })
    .click();
  const outcome = page.locator("[data-slot=action-outcome]");
  await outcome
    .getByText("That draft can't be sent as written. Your draft is kept.", {
      exact: true,
    })
    .waitFor();
  assert.equal(await outcome.count(), 1);
  assert.doesNotMatch(await outcome.locator("p").innerText(), serviceWords);
  await outcome.getByText("Details", { exact: true }).click();
  assert.match(await outcome.locator("dl").innerText(), /Code\s+invalid-input/);
  assert.equal(
    await page.getByLabel("Reply", { exact: true }).isEnabled(),
    true,
  );
  assert.equal(
    await page.getByLabel("Reply", { exact: true }).inputValue(),
    "x".repeat(16001),
  );
  assert.equal(effects, 0);
  await page
    .getByLabel("Reply", { exact: true })
    .fill("  Exact operator comment body  ");
  const reviewCommands: Record<string, unknown>[] = [];
  const confirmCommands: Record<string, unknown>[] = [];
  let holdReplay!: () => void,
    replayEntered!: () => void,
    replaySettled!: () => void;
  const replayBarrier = new Promise<void>((r) => (holdReplay = r));
  const replayEntry = new Promise<void>((r) => (replayEntered = r));
  const replayDone = new Promise<void>((r) => (replaySettled = r));
  j.cleanup(async () => holdReplay(), "review-barrier.release");
  await page.route("**/api/operator/commands", async (route) => {
    const command = route.request().postDataJSON() as Record<string, unknown>;
    if (
      command.type === "comment.review" ||
      command.type === "comment.confirm"
    ) {
      const commands =
        command.type === "comment.review" ? reviewCommands : confirmCommands;
      commands.push(command);
      const response = await route.fetch();
      if (commands.length === 1) {
        await route.abort("failed");
        return;
      }
      if (command.type === "comment.review" && commands.length === 2) {
        replayEntered();
        await replayBarrier;
      }
      await route.fulfill({ response });
      if (command.type === "comment.review" && commands.length === 2)
        replaySettled();
      return;
    }
    await route.continue();
  });
  await page
    .getByRole("button", { name: "Review exact GitHub comment", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Check whether it saved", exact: true })
    .waitFor();
  phase = "frozen review warning";
  // One warning with one action; the review stays frozen and the code stays in Details.
  await outcome
    .getByText(
      "We couldn't confirm the review was saved. Your draft is kept.",
      {
        exact: true,
      },
    )
    .waitFor();
  assert.equal(await outcome.count(), 1);
  assert.equal(await outcome.getByRole("button").count(), 1);
  const originalReview = reviewCommands[0]!;
  assert.equal(originalReview.body, "Exact operator comment body");
  const storedReview = f.service
    .delivery()
    .operatorReview(String(originalReview.key));
  assert.equal(storedReview?.action.kind, "issue.comment");
  assert.equal(
    storedReview?.action.kind === "issue.comment"
      ? storedReview.action.body
      : null,
    "Exact operator comment body",
  );
  assert.equal(effects, 0);
  assert.equal(
    await page.getByLabel("Reply", { exact: true }).inputValue(),
    "  Exact operator comment body  ",
  );
  assert.equal(
    await page
      .getByRole("button", { name: "Review exact GitHub comment", exact: true })
      .isEnabled(),
    false,
  );
  await setViewingReference(page);
  await page
    .getByRole("button", { name: "Check whether it saved", exact: true })
    .click();
  await replayEntry;
  await page.locator(".page-header-back").click();
  await page.locator(`a[href="/tasks/${taskId}"]`).first().click();
  await page
    .getByRole("button", { name: "Check whether it saved", exact: true })
    .waitFor();
  assert.equal(
    await page.getByLabel("Reply", { exact: true }).inputValue(),
    "  Exact operator comment body  ",
  );
  holdReplay();
  await replayDone;
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  assert.equal(
    await page
      .getByRole("button", {
        name: "Check whether it saved",
        exact: true,
      })
      .isEnabled(),
    true,
  );
  await page
    .getByRole("button", { name: "Check whether it saved", exact: true })
    .click();
  assert.deepEqual(reviewCommands[1], originalReview);
  assert.deepEqual(reviewCommands[2], originalReview);
  let reviewCount = 0;
  f.seedPersistedState((db) => {
    reviewCount = Number(
      (
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM delivery_operator_comment_reviews",
          )
          .get() as { n: number }
      ).n,
    );
  });
  assert.equal(reviewCount, 1);
  await page
    .getByRole("heading", {
      name: "Exact operator comment review",
      exact: true,
    })
    .waitFor();
  // The receipt names the repository, not its ID.
  await page.getByText(/ · repository org\/repo$/).waitFor();
  assert.equal(await page.getByText(/repository R1/).count(), 0);
  assert.equal(effects, 0);
  await captureBrowserEvidence(page, "1366-exact-comment-review");
  await page
    .getByRole("button", { name: "Confirm exact comment", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Check whether it saved", exact: true })
    .waitFor();
  await outcome
    .getByText(
      "We couldn't confirm your decision was saved. Your draft is kept.",
      {
        exact: true,
      },
    )
    .waitFor();
  assert.equal(await outcome.count(), 1);
  const originalConfirm = confirmCommands[0]!;
  const confirmed = f.service
    .delivery()
    .operatorReview(String(originalReview.key));
  assert.equal(confirmed?.revision, 2);
  assert.equal(confirmed?.decision, "approved");
  assert.equal(effects, 0);
  assert.equal(
    await page
      .getByRole("button", { name: "Confirm exact comment", exact: true })
      .isEnabled(),
    false,
  );
  await captureBrowserEvidence(page, "1366-unknown-comment-confirm");
  await page.setViewportSize({ width: 390, height: 844 });
  await captureBrowserEvidence(page, "390-unknown-comment-confirm");
  await page.setViewportSize({ width: 1366, height: 900 });
  await page
    .getByRole("button", { name: "Check whether it saved", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Post comment", exact: true })
    .waitFor({ state: "visible" });
  assert.deepEqual(confirmCommands[1], originalConfirm);
  assert.deepEqual(
    f.service.delivery().operatorReview(String(originalReview.key)),
    confirmed,
  );
  assert.equal(
    await page.getByLabel("Reply", { exact: true }).inputValue(),
    "  Exact operator comment body  ",
  );
  await page.unroute("**/api/operator/commands");
  phase = "send with normalized material";
  // Existing send journey uses the same exact normalized approved material.
  await page.getByRole("button", { name: "Post comment", exact: true }).click();
  await outcome
    .getByText(
      "We couldn't confirm the comment was posted. Your draft is kept.",
      { exact: true },
    )
    .waitFor();
  assert.equal(await outcome.count(), 1);
  assert.doesNotMatch(await outcome.locator("p").innerText(), serviceWords);
  await outcome.getByText("Details", { exact: true }).click();
  assert.match(
    await outcome.locator("dl").innerText(),
    /Reason\s+response-lost/,
  );
  assert.equal(effects, 1);
  const operation = f.service.delivery().actions()[0];
  assert.ok(operation);
  assert.ok("actor" in operation.binding);
  assert.equal(operation.binding.actor, "operator");
  await setViewingReference(page);
  assert.ok(
    await page
      .getByRole("button", {
        name: "Check whether it saved",
        exact: true,
      })
      .isEnabled(),
  );
  settled = true;
  phase = "delivery on Changes";
  // Delivery is observed on Changes; the reply and its check stay on Overview.
  await openTaskTab(page, "Changes");
  await page
    .getByRole("button", { name: "Refresh delivery status", exact: true })
    .click();
  await page.getByText(/Comment on issues: confirmed-success/).waitFor();
  await openTaskTab(page, "Overview");
  assert.equal(effects, 1);
  assert.equal(
    await page.getByLabel("Reply", { exact: true }).inputValue(),
    "  Exact operator comment body  ",
  );
  await page
    .getByRole("button", { name: "Check whether it saved", exact: true })
    .click();
  await outcome.getByText("Comment posted.", { exact: true }).waitFor();
  assert.equal(await outcome.count(), 1);
  assert.doesNotMatch(await outcome.locator("p").innerText(), serviceWords);
  await outcome.getByText("Details", { exact: true }).click();
  const posted = await outcome.locator("dl").innerText();
  assert.match(posted, /Kind\s+delivery/);
  assert.match(posted, /State\s+confirmed-success/);
  assert.equal(effects, 1);
  assert.equal(f.service.delivery().actions().length, 1);
  assert.equal(
    f.service.delivery().actions()[0]?.operationId,
    operation.operationId,
  );
  assert.equal(
    await page.getByLabel("Reply", { exact: true }).inputValue(),
    "",
  );
  await openTaskTab(page, "Review");
  await page
    .getByText(/source unchanged/)
    .first()
    .waitFor();
  const settleRender = () =>
    page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
  const retainedSource = f.service
    .taskReview()
    .sources(taskId)
    .at(-1)!.sourceId;
  const retainedBaseline = f.service.taskReview().read(taskId).viewed;
  sourceComplete = false;
  await f.service.refreshGitHub();
  assert.equal(
    f.service.taskReview().sources(taskId).at(-1)!.sourceId,
    retainedSource,
  );
  await page.goto(`${web.origin}/tasks/${taskId}?section=viewing-reference`);
  await page
    .getByText(/source comparison unknown; current source state unavailable/)
    .waitFor();
  assert.deepEqual(
    f.service.taskReview().read(taskId).viewed,
    retainedBaseline,
  );
  assert.equal(
    await page
      .getByText(/source unchanged|source requirements changed|refresh failed/)
      .count(),
    0,
  );
  await page.locator("#viewing-reference").scrollIntoViewIfNeeded();
  await captureBrowserEvidence(page, "1366-retained-partial-source", {
    fullPage: false,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#viewing-reference").scrollIntoViewIfNeeded();
  await captureBrowserEvidence(page, "390-retained-partial-source", {
    fullPage: false,
  });
  await page.setViewportSize({ width: 1366, height: 900 });
  sourceComplete = true;
  await f.service.refreshGitHub();
  await page.evaluate(() =>
    window.dispatchEvent(new Event("cab-task-changed")),
  );
  await page.getByText(/source unchanged/).waitFor();
  issue.body += "\nNew complete source observation";
  await f.service.refreshGitHub();
  await page.evaluate(() =>
    window.dispatchEvent(new Event("cab-task-changed")),
  );
  await page.getByText(/source requirements changed/).waitFor();
  assert.deepEqual(
    f.service.taskReview().read(taskId).viewed,
    retainedBaseline,
  );
  issue.body = "Supplied GitHub brief";
  await f.service.refreshGitHub();
  phase = "restored view source";
  // The viewing reference names the latest result's source, so the restored view needs a result on it.
  seedTaskResult(f, taskId, String(lead?.id), "Result on the restored source", {
    sourceId: f.service.taskReview().sources(taskId).at(-1)!.sourceId,
  });
  const milestones: {
    atMs: number;
    step: string;
    stage: string;
    method: string | undefined;
    pathname: string | undefined;
    status: number | undefined;
  }[] = [];
  let omittedMilestones = 0,
    step = "restored-task";
  type TaskFetches = { started: number; settled: number; failed: number };
  await page.evaluate(() =>
    Object.assign(
      (window as unknown as { taskFetches: TaskFetches }).taskFetches,
      {
        started: 0,
        settled: 0,
        failed: 0,
      },
    ),
  );
  const started = performance.now();
  const taskPath = `/api/operator/tasks/${taskId}`;
  const mark = (
    stage: string,
    method?: string,
    pathname?: string,
    status?: number,
  ) => {
    const event = {
      atMs: Math.round(performance.now() - started),
      step,
      stage,
      method,
      pathname,
      status,
    };
    if (milestones.length < 64) milestones.push(event);
    else omittedMilestones++;
  };
  const observeRequest = (request: Request) => {
    const pathname = new URL(request.url()).pathname;
    if (pathname === taskPath)
      mark("task-get-started", request.method(), pathname);
    else if (pathname === "/api/operator/source-refresh")
      mark("source-post-request", request.method(), pathname);
  };
  const observeFailure = (request: Request) => {
    const pathname = new URL(request.url()).pathname;
    if (pathname === taskPath)
      mark("task-get-requestfailed", request.method(), pathname);
  };
  page.on("request", observeRequest);
  page.on("requestfailed", observeFailure);
  const removeObservers = () => {
    page.off("request", observeRequest);
    page.off("requestfailed", observeFailure);
  };
  // Each action owns its actual request and acknowledgement, and settles on the first
  // task read answered among the task GETs started after that request. Request events
  // arrive in issue order, so a prior view GET cannot satisfy source, and an aborted
  // read has no response; nothing depends on the acknowledgement arriving first.
  const settleAction = async (action: "view" | "source" | "task") => {
    let sent: Request | undefined;
    const reads = new Set<Request>();
    const post =
      action === "task"
        ? null
        : page.waitForResponse((response) => {
            if (response.request() !== sent) return false;
            mark(
              action === "view"
                ? "view-command-recorded"
                : "source-post-response",
              "POST",
              new URL(response.url()).pathname,
              response.status(),
            );
            return true;
          });
    const request = page.waitForRequest((request) => {
      if (request.method() !== (action === "task" ? "GET" : "POST"))
        return false;
      const pathname = new URL(request.url()).pathname;
      const matches =
        action === "task"
          ? pathname === taskPath
          : action === "source"
            ? pathname === "/api/operator/source-refresh"
            : pathname === "/api/operator/commands" &&
              request.postDataJSON().type === "review.view" &&
              request.postDataJSON().taskId === taskId;
      if (matches) {
        sent = request;
        if (action === "view") mark("view-command-entered", "POST", pathname);
      }
      return matches;
    });
    // Registered after the waiter above, so a "task" action's own GET is recorded.
    const recordRead = (request: Request) => {
      if (
        sent &&
        request.method() === "GET" &&
        new URL(request.url()).pathname === taskPath
      )
        reads.add(request);
    };
    page.on("request", recordRead);
    // A read the app aborts after its headers arrive still has a response, whose
    // finished() never settles; only a finished read can settle the action.
    const taskRead = page
      .waitForEvent("requestfinished", (request) => reads.has(request))
      .then(async (request) => (await request.response())!);
    const outcomes = await Promise.allSettled([
      post ?? Promise.resolve(null),
      request,
      taskRead,
      action === "task"
        ? page.evaluate(() =>
            window.dispatchEvent(new Event("cab-task-changed")),
          )
        : (async () => {
            if (
              action === "source" &&
              (await page
                .locator("details.task-tools")
                .getAttribute("open")) === null
            )
              await page.getByLabel("More item options").click();
            await page
              .getByRole("button", {
                name:
                  action === "view"
                    ? "Set viewing reference"
                    : "Refresh source",
                exact: true,
              })
              .click();
          })(),
    ]);
    page.off("request", recordRead);
    // All waiters are owned immediately, even if actionability or an assertion fails.
    const [acknowledgement, originating, currentRead, click] = outcomes;
    for (const outcome of [click, originating, acknowledgement, currentRead])
      if (outcome.status === "rejected") throw outcome.reason;
    if (
      originating.status !== "fulfilled" ||
      acknowledgement.status !== "fulfilled" ||
      currentRead.status !== "fulfilled"
    )
      throw Error("Action settlement unavailable");
    if (acknowledgement.value) {
      const receipt = acknowledgement.value;
      await receipt.finished();
      assert.equal(receipt.status(), 200);
      const value = await receipt.json();
      if (action === "view") {
        const command = originating.value.postDataJSON();
        assert.deepEqual(value, {
          kind: "review",
          key: command.key,
          recorded: true,
          taskId,
          operation: "review.view",
        });
      } else
        assert.ok(
          value.data.projects.some(
            (p: { projectId: string }) => p.projectId === projectId,
          ),
        );
    }
    const response = currentRead.value;
    mark("task-get-response", "GET", taskPath, response.status());
    assert.equal(response.status(), 200);
    const currentTask = await response.json();
    assert.equal(currentTask.data.task.id, taskId);
    mark(
      action === "view" ? "view-followup-read" : "task-read-completed",
      "GET",
      taskPath,
      response.status(),
    );
    await page
      .getByText("Refreshing. Showing the last fetched data.", { exact: true })
      .waitFor({ state: "detached" });
    return action === "view"
      ? (originating.value.postDataJSON().key as string)
      : null;
  };
  let releaseView!: () => void, viewEntered!: () => void;
  const viewBarrier = new Promise<void>((resolve) => (releaseView = resolve));
  const viewEntry = new Promise<void>((resolve) => (viewEntered = resolve));
  j.cleanup(async () => {
    releaseView();
    removeObservers();
  }, "source-segment.release");
  phase = "source refresh routes";
  // Keeps a route registered while each `times: 1` route below expires. Otherwise
  // Playwright turns request interception off as the follow-up task GET starts, the
  // likely cause of a CI run where that GET never produced a request event.
  const passThrough = (route: Route) => route.fallback();
  await page.route("**/api/operator/**", passThrough);
  try {
    await settleAction("task");
    step = "restored-view";
    const restoredViewKey = await settleAction("view");
    await page.getByText(/source unchanged/).waitFor();
    const restoredIdentity = f.service
      .taskReview()
      .sources(taskId)
      .at(-1)!.sourceId;
    const restoredVersion = d.task(taskId).version;
    step = "held-repeat-view";
    await page.route(
      "**/api/operator/commands",
      async (route) => {
        assert.equal(route.request().postDataJSON().type, "review.view");
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        mark("view-server-committed", "POST", "/api/operator/commands", 200);
        viewEntered();
        await viewBarrier;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    const repeatView = settleAction("view").then(
      (value) => ({ state: "fulfilled" as const, value }),
      (error) => ({ state: "rejected" as const, error }),
    );
    try {
      await viewEntry;
      await page
        .getByText(/source unchanged/)
        .first()
        .waitFor();
      assert.equal(
        milestones.filter(
          (event) =>
            event.step === "held-repeat-view" &&
            event.stage === "view-command-recorded",
        ).length,
        0,
      );
      mark("old-comparison-not-receipt");
    } finally {
      releaseView();
    }
    const repeated = await repeatView;
    if (repeated.state === "rejected") throw repeated.error;
    assert.notEqual(repeated.value, restoredViewKey);
    assert.equal(
      f.service.taskReview().sources(taskId).at(-1)!.sourceId,
      restoredIdentity,
    );
    assert.equal(d.task(taskId).version, restoredVersion);
    await page.getByText(/source unchanged/).waitFor();
    step = "partial-source";
    await page.route(
      "**/api/operator/source-refresh",
      async (route) => {
        mark("source-route-entered", "POST", "/api/operator/source-refresh");
        const response = await route.fetch();
        mark(
          "source-route-fetchcompleted",
          "POST",
          "/api/operator/source-refresh",
          response.status(),
        );
        const observation = await response.json();
        observation.data.projects
          .find((p: { projectId: string }) => p.projectId === projectId)
          .selections.push({
            selectionId: "unrelated-partial-selection",
            state: "partial",
            lastAttemptAt: null,
            lastSuccessfulAt: null,
            counts: null,
          });
        await route.fulfill({ response, json: observation });
        mark(
          "source-route-fulfilled",
          "POST",
          "/api/operator/source-refresh",
          response.status(),
        );
      },
      { times: 1 },
    );
    await settleAction("source");
    await page
      .getByText(/source comparison unknown; current source state unavailable/)
      .waitFor();
    assert.equal(
      await page
        .getByText(
          /source unchanged|source requirements changed|Source refresh failed/,
        )
        .count(),
      0,
    );
    step = "ordinary-task";
    await settleAction("task");
    await page
      .getByText(/source comparison unknown; current source state unavailable/)
      .waitFor();
    assert.equal(
      await page
        .getByText(/source unchanged|source requirements changed/)
        .count(),
      0,
    );
    step = "complete-source";
    await settleAction("source");
    await page.getByText(/source unchanged/).waitFor();
    mark("comparison-unchanged");
  } catch (error) {
    const comparison = await page
      .evaluate(() => {
        const text = document.body.textContent ?? "";
        return {
          unknown: text.includes("source comparison unknown"),
          pending: text.includes("source comparison pending"),
          unchanged: text.includes("source unchanged"),
          changed: text.includes("source requirements changed"),
          sourceRefreshFailed: text.includes("Source refresh failed"),
          unknownNotice: text.includes("unknown:"),
          taskFetches: (window as unknown as { taskFetches: TaskFetches })
            .taskFetches,
        };
      })
      .catch(() => ({ unavailable: true }));
    const errorCategory =
      error instanceof Error && error.name === "TimeoutError"
        ? "timeout"
        : error instanceof Error && error.name === "AssertionError"
          ? "assertion-failed"
          : "unexpected-segment-error";
    console.log(
      "source-segment-final-state",
      JSON.stringify({ errorCategory, ...comparison }),
    );
    throw error;
  } finally {
    releaseView();
    removeObservers();
    console.log(
      "source-segment-milestones",
      JSON.stringify({ events: milestones, omitted: omittedMilestones }),
    );
  }
  await page.unroute("**/api/operator/**", passThrough);
  let releaseSource!: () => void, enterSource!: () => void;
  const sourceBarrier = new Promise<void>((r) => (releaseSource = r)),
    sourceEntry = new Promise<void>((r) => (enterSource = r));
  await page.route("**/api/operator/source-refresh", async (route) => {
    enterSource();
    await sourceBarrier;
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "unavailable" } }),
    });
  });
  await page
    .getByRole("button", {
      name: "Refresh source",
      exact: true,
      includeHidden: true,
    })
    .evaluate((el) => (el as HTMLElement).click());
  await sourceEntry;
  await page
    .getByText(/source comparison pending/)
    .waitFor({ state: "attached" });
  assert.equal(
    await page
      .getByText(/source unchanged|source requirements changed/)
      .count(),
    0,
  );
  releaseSource();
  await page
    .getByText(/source comparison unknown; current source state unavailable/)
    .waitFor({ state: "attached" });
  phase = "failed refresh";
  // The failed refresh speaks even though an earlier viewing-reference outcome is still set.
  await page
    .getByText("Source refresh failed. Last successful source retained.", {
      exact: true,
    })
    .waitFor({ state: "attached" });
  assert.equal(
    await page
      .getByText(/source unchanged|source requirements changed/)
      .count(),
    0,
  );
  await page
    .getByText("Supplied GitHub brief", { exact: true })
    .first()
    .waitFor({ state: "attached" });
  await openSearchFromSidebar(page, { keepFocus: true });
  await page
    .getByRole("button", { name: "Back to originating workspace", exact: true })
    .click();
  await page
    .getByText(/source comparison unknown; current source state unavailable/)
    .waitFor({ state: "attached" });
  await page.unroute("**/api/operator/source-refresh");
  await page.route("**/api/operator/tasks/*", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "unavailable" } }),
    }),
  );
  await page
    .getByRole("button", {
      name: "Refresh source",
      exact: true,
      includeHidden: true,
    })
    .evaluate((el) => (el as HTMLElement).click());
  await page
    .getByText(/source comparison unknown; current source state unavailable/)
    .waitFor({ state: "attached" });
  await page
    .getByText("Refresh failed. Showing the last fetched data.", {
      exact: true,
    })
    .waitFor({ state: "attached" });
  assert.equal(
    await page
      .getByText(/source unchanged|source requirements changed/)
      .count(),
    0,
  );
  await page.unroute("**/api/operator/tasks/*");
  await page
    .getByRole("button", {
      name: "Refresh source",
      exact: true,
      includeHidden: true,
    })
    .evaluate((el) => (el as HTMLElement).click());
  await page.getByText(/source unchanged/).waitFor({ state: "attached" });
  phase = "delayed task read";
  // A successful observation's delayed task read cannot settle a newer failure.
  let releaseRead!: () => void, enterRead!: () => void, settleRead!: () => void;
  const readBarrier = new Promise<void>((r) => (releaseRead = r)),
    readEntry = new Promise<void>((r) => (enterRead = r)),
    readSettled = new Promise<void>((r) => (settleRead = r));
  await page.route("**/api/operator/tasks/*", async (route) => {
    const response = await route.fetch();
    enterRead();
    await readBarrier;
    // The newer refresh may abort this read while it is held.
    await route
      .fulfill({ response })
      .catch((error) => assert.match(String(error), /already handled/))
      .finally(settleRead);
  });
  const refreshSource = () =>
    page
      .getByRole("button", {
        name: "Refresh source",
        exact: true,
        includeHidden: true,
      })
      .evaluate((el) => (el as HTMLElement).click());
  const failSource = (route: import("playwright").Route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "unavailable" } }),
    });
  const assertUnknown = async () => {
    await page
      .getByText(/source comparison unknown; current source state unavailable/)
      .waitFor({ state: "attached" });
    assert.equal(
      await page
        .getByText(/source unchanged|source requirements changed/)
        .count(),
      0,
    );
  };
  await refreshSource();
  await readEntry;
  await page.route("**/api/operator/source-refresh", failSource);
  await refreshSource();
  await assertUnknown();
  releaseRead();
  await readSettled;
  await settleRender();
  await assertUnknown();
  await page.unroute("**/api/operator/tasks/*");
  await page.unroute("**/api/operator/source-refresh");
  await refreshSource();
  await page.getByText(/source unchanged/).waitFor({ state: "attached" });

  phase = "delayed provider completion";
  // A delayed provider completion itself must also belong to the current attempt.
  let releaseProvider!: () => void,
    enterProvider!: () => void,
    settleProvider!: () => void;
  const providerBarrier = new Promise<void>((r) => (releaseProvider = r)),
    providerEntry = new Promise<void>((r) => (enterProvider = r)),
    providerSettled = new Promise<void>((r) => (settleProvider = r));
  let providerRequests = 0;
  await page.route("**/api/operator/source-refresh", async (route) => {
    if (++providerRequests > 1) return failSource(route);
    const response = await route.fetch();
    enterProvider();
    await providerBarrier;
    await route.fulfill({ response });
    settleProvider();
  });
  await refreshSource();
  await providerEntry;
  await refreshSource();
  await assertUnknown();
  releaseProvider();
  await providerSettled;
  await settleRender();
  await assertUnknown();
  await page.unroute("**/api/operator/source-refresh");
  await refreshSource();
  await page.getByText(/source unchanged/).waitFor({ state: "attached" });
  let releaseLateSource!: () => void, enterLateSource!: () => void;
  const lateSourceBarrier = new Promise<void>((r) => (releaseLateSource = r)),
    lateSourceEntry = new Promise<void>((r) => (enterLateSource = r));
  await page.route("**/api/operator/source-refresh", async (route) => {
    const response = await route.fetch();
    enterLateSource();
    await lateSourceBarrier;
    await route
      .fulfill({ response })
      .catch((error) =>
        assert.match(String(error), /already handled|Target.*closed/),
      );
  });
  await openTaskTab(page, "Overview");
  await page
    .getByLabel("Reply", { exact: true })
    .fill("Private old-session source draft");
  await page
    .getByRole("button", {
      name: "Refresh source",
      exact: true,
      includeHidden: true,
    })
    .evaluate((el) => (el as HTMLElement).click());
  await lateSourceEntry;
  await signOutFromSidebar(page);
  await page.getByLabel("Password").waitFor();
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page
    .getByLabel("Reply", { exact: true })
    .waitFor({ state: "attached" });
  releaseLateSource();
  await page.unroute("**/api/operator/source-refresh");
  assert.equal(
    await page.getByLabel("Reply", { exact: true }).inputValue(),
    "",
  );
  assert.equal(await page.getByText(/source comparison pending/).count(), 0);
}
test("approval-mode exact operator review and unknown remote comment retain original intent through viewing and provider read reconciliation", async (t, j) => {
  phase = "fixture and sign-in";
  await approvalModeJourney(t, j).catch((error: unknown) => {
    throw new Error(
      `Stopped in phase "${phase}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  });
});
