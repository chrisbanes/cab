import assert from "node:assert/strict";
import { chromium, type Browser, type Page } from "playwright";
import {
  browserSuite,
  captureBrowserEvidence,
} from "../fixtures/browser-diagnostics.js";
import { createOperatorFixture } from "../fixtures/operator-web.js";
import { signOutFromSidebar } from "../fixtures/operator-account.js";
import { markTaskReady, seedReviewTask } from "../fixtures/task-review.js";
import { seedOwnQuestion } from "../fixtures/questions.js";
import { rememberAnyReadiness } from "../fixtures/operator-work.js";
import { openOverviewCard } from "../fixtures/task-tabs.js";
import {
  openSearchFromSidebar,
  searchDayEnd,
  searchDayStart,
  searchFieldLabel,
  searchRecords,
} from "../fixtures/shell-search.js";
const test = browserSuite("operator-search-browser");
const backName = "Back to originating workspace";

/** Steps browser history until the URL matches, within a bound so a wrong stack fails fast. */
async function historyUntil(
  page: Page,
  direction: "back" | "forward",
  matches: (url: URL) => boolean,
) {
  for (let step = 0; step < 12; step++) {
    if (direction === "back") await page.goBack();
    else await page.goForward();
    if (matches(new URL(page.url()))) return;
  }
  assert.fail(`History never reached the expected URL; at ${page.url()}`);
}
test("shared Search preserves exact historical target, dates, selected focus and both navigation origins across Back/Forward, failures and phone entry", async (_t, j) => {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const a = await seedReviewTask(f, "Alpha", "Shared command"),
    b = await seedReviewTask(f, "Beta", "Shared command");
  const r = a.result("Shared command R2 original", {
    sourceId: a.source.sourceId,
    decisions: [{ text: "Shared command decision", attribution: "Task lead" }],
  });
  a.result("Shared command R3 current", { sourceId: a.source.sourceId });
  b.result("Shared command Beta");
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  j.observe(page);
  page.setDefaultTimeout(5000);
  await page.goto(`${web.origin}/projects/${a.projectId}?view=board&q=Shared`);
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator(".work-toolbar").waitFor();
  await openSearchFromSidebar(page);
  const now = new Date(),
    day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  await searchRecords(page, "Shared command", {
    historical: true,
    type: "result",
    from: day,
    through: day,
  });
  await page.locator(`[data-search-record="${r.resultId}"]`).waitFor();
  const searchURL = page.url();
  await page
    .getByText(/^Alpha · /)
    .first()
    .waitFor({ state: "attached" });
  await page
    .getByText(/^Beta · /)
    .first()
    .waitFor({ state: "attached" });
  const desktopBounds = await page
    .locator(
      '.search-workspace select, .search-workspace input[type="date"], .search-matches a',
    )
    .evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
  assert.ok(
    desktopBounds.every((h) => h >= 32),
    JSON.stringify(desktopBounds),
  );
  await captureBrowserEvidence(page, "1366-cross-project-search");
  await page.locator(`[data-search-record="${r.resultId}"] a`).click();
  await page
    .locator("#review")
    .getByText("Shared command R2 original", { exact: true })
    .waitFor();
  assert.ok(page.url().includes(`result=${r.resultId}`));
  await page
    .getByRole("link", { name: "Back to originating view", exact: true })
    .click();
  await page.locator(`[data-search-record="${r.resultId}"]`).waitFor();
  assert.equal(page.url(), searchURL);
  assert.equal(
    await page.getByLabel("From date", { exact: true }).inputValue(),
    day,
  );
  assert.equal(
    await page.getByLabel("Through date", { exact: true }).inputValue(),
    day,
  );
  assert.equal(
    await page.getByLabel("Record type", { exact: true }).inputValue(),
    "result",
  );
  assert.equal(
    await page
      .locator(`[data-search-record="${r.resultId}"] a`)
      .evaluate((el) => document.activeElement === el),
    true,
  );
  await captureBrowserEvidence(page, "1366-restored-selected-match");
  await page
    .getByLabel("Search retained item, decision and result records")
    .fill("Absent record");
  await page
    .getByRole("button", { name: "Search records", exact: true })
    .click();
  await page.getByText(/No permitted retained match/).waitFor();
  await page.goBack();
  await page.locator(`[data-search-record="${r.resultId}"]`).waitFor();
  assert.equal(
    await page
      .getByLabel("Search retained item, decision and result records")
      .inputValue(),
    "Shared command",
  );
  await page.goForward();
  await page.getByText(/No permitted retained match/).waitFor();
  assert.equal(
    await page
      .getByLabel("Search retained item, decision and result records")
      .inputValue(),
    "Absent record",
  );
  await page.goBack();
  await page.locator(`[data-search-record="${r.resultId}"]`).waitFor();
  await page.route("**/api/operator/search?*", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "unavailable" } }),
    }),
  );
  await page
    .getByRole("button", { name: "Search records", exact: true })
    .click();
  await page.getByText(/Refresh failed\. Showing the last matches/).waitFor();
  assert.equal(
    await page.locator(`[data-search-record="${r.resultId}"]`).count(),
    1,
  );
  await page.unroute("**/api/operator/search?*");
  // The board is not a task or an Inbox item, so there is no Back; browser Back still restores it.
  assert.equal(await page.getByRole("button", { name: backName }).count(), 0);
  await historyUntil(
    page,
    "back",
    (url) => url.pathname === `/projects/${a.projectId}`,
  );
  assert.equal(
    page.url(),
    `${web.origin}/projects/${a.projectId}?view=board&q=Shared`,
  );
  await page.goto(`${web.origin}/projects/${b.projectId}`);
  await page.getByRole("heading", { name: "Beta", exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .getByRole("button", { name: "Projects and navigation", exact: true })
    .click();
  await page.getByRole("link", { name: "Search", exact: true }).click();
  await page
    .getByLabel("Search retained item, decision and result records")
    .fill("Shared command");
  await page
    .getByRole("button", { name: "Search records", exact: true })
    .click();
  await page.locator("[data-search-record]").first().waitFor();
  const phoneBounds = await page
    .locator(
      '.search-workspace select, .search-workspace input[type="date"], .search-matches a',
    )
    .evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
  assert.ok(
    phoneBounds.every((h) => h >= 44),
    JSON.stringify(phoneBounds),
  );
  // Checklist requirements read as plain excerpts, not raw Markdown.
  const excerpts = await page.locator(".search-excerpt").allTextContents();
  assert.ok(
    excerpts.some((t) => t.includes("Restore focus · Retain drafts")) &&
      !excerpts.some((t) => t.includes("[ ]")),
    JSON.stringify(excerpts),
  );
  await captureBrowserEvidence(page, "390-shared-search");
  assert.equal(await page.getByRole("button", { name: backName }).count(), 0);
  await historyUntil(
    page,
    "back",
    (url) => url.pathname === `/projects/${b.projectId}`,
  );
  await page.setViewportSize({ width: 1366, height: 900 });
  await openSearchFromSidebar(page);
  await page
    .getByLabel("Search retained item, decision and result records")
    .fill("Shared command");
  await page
    .getByRole("button", { name: "Search records", exact: true })
    .click();
  await page.locator("[data-search-record]").first().waitFor();
  let release!: () => void, entered!: () => void;
  const barrier = new Promise<void>((r) => (release = r)),
    entry = new Promise<void>((r) => (entered = r));
  await page.route("**/api/operator/search?*", async (route) => {
    const response = await route.fetch();
    entered();
    await barrier;
    await route
      .fulfill({ response })
      .catch((error) =>
        assert.match(String(error), /already handled|Target.*closed/),
      );
  });
  await page
    .getByRole("button", { name: "Search records", exact: true })
    .click();
  await entry;
  await page.context().clearCookies();
  await page
    .getByRole("button", { name: "Search records", exact: true })
    .click();
  await page.getByLabel("Password").waitFor();
  assert.equal(new URL(page.url()).search, "");
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page
    .getByLabel("Search retained item, decision and result records")
    .waitFor();
  release();
  await page.unroute("**/api/operator/search?*");
  assert.equal(
    await page
      .getByLabel("Search retained item, decision and result records")
      .inputValue(),
    "",
  );
  assert.equal(await page.locator("[data-search-record]").count(), 0);
  let documentReplacements = 0,
    lostEvaluationResponses = 0;
  const traversePrivateHistory = async (direction: "back" | "forward") => {
    // Observe the browser's actual traversal, including document replacement,
    // rather than depending on CDP history-command cancellation error strings.
    const previousDocument = await page.evaluate(() => performance.timeOrigin);
    const [navigation, evaluation] = await Promise.allSettled([
      page.waitForEvent("framenavigated", {
        predicate: (frame) => frame === page.mainFrame(),
        timeout: 5000,
      }),
      page.evaluate((next) => history[next](), direction),
    ]);
    if (navigation.status === "rejected") throw navigation.reason;
    if (evaluation.status === "rejected") {
      assert.ok(evaluation.reason instanceof Error);
      assert.equal(
        evaluation.reason.message,
        "page.evaluate: Execution context was destroyed, most likely because of a navigation.",
      );
    }
    const pathname = new URL(page.url()).pathname;
    assert.ok(
      [
        "/search",
        `/projects/${a.projectId}`,
        `/projects/${b.projectId}`,
      ].includes(pathname),
      `Unexpected history destination: ${pathname}`,
    );
    if (pathname === "/search") {
      await page
        .getByLabel("Search retained item, decision and result records")
        .waitFor();
      assert.equal(new URL(page.url()).search, "");
      assert.equal(
        await page
          .getByLabel("Search retained item, decision and result records")
          .inputValue(),
        "",
      );
      assert.equal(await page.locator("[data-search-record]").count(), 0);
    } else {
      await page
        .getByRole("heading", {
          name: pathname === `/projects/${a.projectId}` ? "Alpha" : "Beta",
          exact: true,
        })
        .waitFor();
    }
    const currentDocument = await page.evaluate(() => performance.timeOrigin);
    const replaced = currentDocument !== previousDocument;
    if (replaced) documentReplacements++;
    if (evaluation.status === "rejected") {
      assert.ok(
        replaced,
        "A lost evaluation response requires an observed replacement document",
      );
      lostEvaluationResponses++;
    }
    return pathname;
  };
  const privateHistory = [];
  for (let i = 0; i < 3; i++)
    privateHistory.push(await traversePrivateHistory("back"));
  const forwardDestination = await traversePrivateHistory("forward");
  assert.equal(forwardDestination, privateHistory[1]);
  assert.ok(
    documentReplacements > 0,
    "Private history journey must traverse an actual replacement document",
  );
  console.log(
    `private-history traversals=4 documentReplacements=${documentReplacements} lostEvaluationResponses=${lostEvaluationResponses}`,
  );
  for (const unknown of [false, true]) {
    await openSearchFromSidebar(page, { keepFocus: true });
    await page
      .getByLabel("Search retained item, decision and result records")
      .fill("Shared command");
    await page
      .getByRole("button", { name: "Search records", exact: true })
      .click();
    await page.locator("[data-search-record]").first().waitFor();
    let releaseLate!: () => void, enterLate!: () => void;
    const lateBarrier = new Promise<void>((r) => (releaseLate = r)),
      lateEntry = new Promise<void>((r) => (enterLate = r));
    await page.route("**/api/operator/search?*", async (route) => {
      const response = await route.fetch();
      enterLate();
      await lateBarrier;
      await route
        .fulfill({ response })
        .catch((error) =>
          assert.match(String(error), /already handled|Target.*closed/),
        );
    });
    await page
      .getByRole("button", { name: "Search records", exact: true })
      .click();
    await lateEntry;
    if (unknown)
      await page.route("**/api/operator/logout", async (route) => {
        await route.fetch();
        await route.abort("failed");
      });
    await signOutFromSidebar(page);
    await page.getByLabel("Password").waitFor();
    assert.equal(new URL(page.url()).search, "");
    await page.getByLabel("Password").fill(web.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page
      .getByLabel("Search retained item, decision and result records")
      .waitFor();
    releaseLate();
    await page.unroute("**/api/operator/search?*");
    await page.unroute("**/api/operator/logout");
    assert.equal(
      await page
        .getByLabel("Search retained item, decision and result records")
        .inputValue(),
      "",
    );
    assert.equal(await page.locator("[data-search-record]").count(), 0);
    await page.goBack();
    if (new URL(page.url()).pathname === "/search") {
      await page
        .getByLabel("Search retained item, decision and result records")
        .waitFor();
      assert.equal(new URL(page.url()).search, "");
      assert.equal(
        await page
          .getByLabel("Search retained item, decision and result records")
          .inputValue(),
        "",
      );
    }
    await page
      .goForward({ waitUntil: "commit" })
      .catch((error) => assert.match(String(error), /ERR_ABORTED/));
    if (new URL(page.url()).pathname === "/search")
      assert.equal(new URL(page.url()).search, "");
  }
});

test("same-task historical Search entries preserve manual origin selections and shared replies while fresh task links use latest", async (_t, j) => {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const a = await seedReviewTask(f, "Entry ownership", "Entry task");
  const old = a.result("Entry ancient result", { sourceId: a.source.sourceId });
  const d = f.service.domain();
  d.execute({
    type: "task.configure",
    actor: "operator",
    key: crypto.randomUUID(),
    projectId: a.projectId,
    taskId: a.taskId,
    expectedVersion: Number(d.task(a.taskId).version),
    outcome: "- [ ] Entry newer source",
  });
  const source = f.service.taskReview().sources(a.taskId).at(-1)!;
  const manual = a.result("Entry manually selected result", {
    sourceId: source.sourceId,
  });
  const latest = a.result("Entry latest result", { sourceId: source.sourceId });
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  j.observe(page);
  page.setDefaultTimeout(5000);
  await page.goto(
    `${web.origin}/tasks/${a.taskId}?result=${old.resultId}&source=${a.source.sourceId}&assignment=${a.assignmentId}`,
  );
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page
    .locator("#review")
    .getByText("Entry ancient result", { exact: true })
    .waitFor();
  await page.getByLabel("Result revision").selectOption(manual.resultId);
  await openOverviewCard(page, "brief");
  await page
    .getByLabel("Retained source revision")
    .selectOption(source.sourceId);
  await page
    .locator("#review")
    .getByText("Entry manually selected result", { exact: true })
    .waitFor();
  await page
    .getByLabel("Reply", { exact: true })
    .fill("Shared unfinished entry reply");
  await openOverviewCard(page, "assignments");
  const assignmentDisclosure = page
    .locator("#assignments .assignment-facts")
    .first();
  await assignmentDisclosure.locator(":scope > summary").click();
  assert.equal(
    await assignmentDisclosure.evaluate(
      (el) => (el as HTMLDetailsElement).open,
    ),
    true,
  );

  const brief = page.locator(`#brief [data-record-id="${source.sourceId}"]`);
  await brief.locator("summary").click();
  await brief.evaluate((el) => el.scrollIntoView());
  await brief.locator("summary").focus();
  const y = await brief.evaluate((el) => el.getBoundingClientRect().top);
  await openSearchFromSidebar(page, { keepFocus: true });
  await searchRecords(page, "Entry ancient result", {
    historical: true,
    type: "result",
  });
  await page.locator(`[data-search-record="${old.resultId}"] a`).click();
  await page
    .locator("#review")
    .getByText("Entry ancient result", { exact: true })
    .waitFor();
  assert.equal(
    await page.getByLabel("Reply", { exact: true }).inputValue(),
    "Shared unfinished entry reply",
  );
  await page.goBack();
  await page.locator(`[data-search-record="${old.resultId}"]`).waitFor();
  // Each applied filter is its own Search entry, so the empty Search entry sits further back.
  await historyUntil(
    page,
    "back",
    (url) => url.pathname === "/search" && !url.search,
  );
  await page.getByRole("heading", { name: "Search", exact: true }).waitFor();
  await page.goBack();
  await page
    .locator("#review")
    .getByText("Entry manually selected result", { exact: true })
    .waitFor();
  await page.waitForFunction(
    ({ id, y }) => {
      const el = document.querySelector(`[data-record-id="${id}"]`);
      return (
        el instanceof HTMLDetailsElement &&
        el.open &&
        Math.abs(el.getBoundingClientRect().top - y) < 4 &&
        document.activeElement === el.querySelector("summary")
      );
    },
    { id: source.sourceId, y },
  );
  assert.equal(
    await page.getByLabel("Result revision").inputValue(),
    manual.resultId,
  );
  assert.equal(
    await page.getByLabel("Retained source revision").inputValue(),
    source.sourceId,
  );
  assert.equal(
    await page.getByLabel("Reply", { exact: true }).inputValue(),
    "Shared unfinished entry reply",
  );
  assert.equal(
    await assignmentDisclosure.evaluate(
      (el) => (el as HTMLDetailsElement).open,
    ),
    true,
  );
  await captureBrowserEvidence(page, "1366-restored-manual-task-entry");
  await page.goForward();
  await page.getByRole("heading", { name: "Search", exact: true }).waitFor();
  await historyUntil(
    page,
    "forward",
    (url) => url.searchParams.get("type") === "result",
  );
  await page.locator(`[data-search-record="${old.resultId}"]`).waitFor();
  await page.goForward();
  await page
    .locator("#review")
    .getByText("Entry ancient result", { exact: true })
    .waitFor();
  await rememberAnyReadiness(page);
  // The project page lists its tasks now that the cross-project list is gone.
  await page.locator(".nav-project").first().click();
  await page.locator(".work-toolbar").waitFor();
  await page.getByRole("link", { name: "Entry task", exact: true }).click();
  await page
    .locator("#review")
    .getByText("Entry latest result", { exact: true })
    .waitFor();
  assert.equal(await page.getByLabel("Result revision").inputValue(), "");
  assert.equal(
    await page.getByLabel("Retained source revision").inputValue(),
    "",
  );
  assert.equal(
    await page.getByLabel("Reply", { exact: true }).inputValue(),
    "Shared unfinished entry reply",
  );
  assert.equal(
    latest.resultId,
    f.service.taskReview().read(a.taskId).results.at(-1)?.resultId,
  );
  await openSearchFromSidebar(page);
  await searchRecords(page, "Entry ancient result", {
    historical: true,
    type: "result",
  });
  await page.locator(`[data-search-record="${old.resultId}"] a`).click();
  await page
    .locator("#review")
    .getByText("Entry ancient result", { exact: true })
    .waitFor();
  await page.goBack();
  await page.locator(`[data-search-record="${old.resultId}"]`).waitFor();
  // Each applied filter is its own Search entry, so the empty Search entry sits further back.
  await historyUntil(
    page,
    "back",
    (url) => url.pathname === "/search" && !url.search,
  );
  await page.getByRole("heading", { name: "Search", exact: true }).waitFor();
  await page.goBack();
  await page
    .locator("#review")
    .getByText("Entry latest result", { exact: true })
    .waitFor();
  assert.equal(await page.getByLabel("Result revision").inputValue(), "");
  assert.equal(
    await page.getByLabel("Retained source revision").inputValue(),
    "",
  );
  assert.equal(
    await page.getByLabel("Reply", { exact: true }).inputValue(),
    "Shared unfinished entry reply",
  );
});

test("in-flight exact reply becomes original-key reconciliation across same-task entry disposal", async (_t, j) => {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const a = await seedReviewTask(f, "Reply entry", "Pending entry task");
  markTaskReady(f, a.taskId);
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage();
  j.observe(page);
  page.setDefaultTimeout(5000);
  await page.goto(`${web.origin}/tasks/${a.taskId}`);
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByLabel("Reply", { exact: true }).fill("Exact in-flight reply");
  let release!: () => void, entered!: () => void, settled!: () => void;
  const barrier = new Promise<void>((r) => (release = r)),
    arrival = new Promise<void>((r) => (entered = r)),
    done = new Promise<void>((r) => (settled = r));
  let originalKey = "";
  await page.route("**/api/operator/commands", async (route) => {
    const input = route.request().postDataJSON();
    if (input.type !== "task.comment.send" || originalKey) {
      await route.continue();
      return;
    }
    originalKey = input.key;
    const response = await route.fetch();
    entered();
    await barrier;
    await route.fulfill({ response });
    settled();
  });
  try {
    await page
      .getByRole("button", { name: "Send comment", exact: true })
      .click();
    await arrival;
    // The project page lists its tasks now that the cross-project list is gone.
    await page.locator(`.nav-project[href="/projects/${a.projectId}"]`).click();
    await page.locator(".work-toolbar").waitFor();
    await page
      .getByRole("link", { name: "Pending entry task", exact: true })
      .click();
    await page
      .getByRole("button", {
        name: "Check whether it saved",
        exact: true,
      })
      .waitFor();
    assert.equal(
      await page.getByLabel("Reply", { exact: true }).inputValue(),
      "Exact in-flight reply",
    );
    assert.equal(
      await page.getByLabel("Reply", { exact: true }).isDisabled(),
      true,
    );
    assert.equal(
      await page
        .getByRole("radio", { name: "Comment on item", exact: true })
        .isDisabled(),
      true,
    );
    release();
    await done;
    assert.equal(
      await page.getByLabel("Reply", { exact: true }).inputValue(),
      "Exact in-flight reply",
    );
    await page
      .getByRole("button", {
        name: "Check whether it saved",
        exact: true,
      })
      .click();
    // The original request key stays reachable, but only inside Details.
    const sentOutcome = page.locator("[data-slot=action-outcome]");
    await sentOutcome.waitFor();
    assert.equal(await sentOutcome.count(), 1);
    assert.equal(
      await sentOutcome.innerText().then((t) => t.includes(originalKey)),
      false,
    );
    await sentOutcome.getByText("Details", { exact: true }).click();
    assert.equal(
      await sentOutcome
        .locator("dt", { hasText: "Request key" })
        .locator("xpath=following-sibling::dd")
        .innerText(),
      originalKey,
    );
    assert.equal(
      await page.getByLabel("Reply", { exact: true }).inputValue(),
      "",
    );
    assert.equal(
      f.service
        .coordinationView()
        .readTask(a.taskId)
        .messages.filter((m) => m.text === "Exact in-flight reply").length,
      1,
    );
  } finally {
    release();
  }
});

test("Search shows Back only after arriving from a task or Inbox item", async (_t, j) => {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const task = await seedReviewTask(
    f,
    "Back project",
    "Back origin task",
    "- [ ] Zebra anchor requirement",
  );
  const asked = await seedOwnQuestion(f, undefined, "Back origin question");
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  j.observe(page);
  page.setDefaultTimeout(5000);
  const back = page.getByRole("button", { name: backName, exact: true });
  const searchField = page.getByLabel(searchFieldLabel);
  const taskURL = `${web.origin}/tasks/${task.taskId}`;

  // Direct entry, with and without a query, and a reload: nothing to go back to.
  await page.goto(`${web.origin}/search`);
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await searchField.waitFor();
  assert.equal(await back.count(), 0);
  await page.goto(`${web.origin}/search?query=Zebra%20anchor`);
  await page.locator("#search-count").waitFor();
  assert.equal(await back.count(), 0);
  // A reload purges the private query and the origin along with it.
  await page.reload();
  await searchField.waitFor();
  assert.equal(new URL(page.url()).search, "");
  assert.equal(await back.count(), 0);

  // Overview, the board, a project page and the Inbox list are not items.
  for (const origin of [
    "/",
    "/tasks?view=board",
    `/projects/${task.projectId}`,
    "/inbox",
  ]) {
    await page.goto(`${web.origin}${origin}`);
    if (origin === "/inbox") await page.locator(".inbox-row").first().waitFor();
    assert.equal(
      page.url(),
      `${web.origin}${origin}`,
      "the origin is the list, not an item",
    );
    await openSearchFromSidebar(page);
    assert.equal(await back.count(), 0, origin);
  }

  // A task detail: Back survives filter changes and a round trip through an opened match.
  await page.goto(taskURL);
  await page
    .getByRole("heading", { name: "Back origin task", exact: true })
    .waitFor();
  await openSearchFromSidebar(page);
  assert.equal(await back.count(), 1);
  await page.reload();
  await searchField.waitFor();
  assert.equal(await back.count(), 0);
  await page.goBack();
  await page
    .getByRole("heading", { name: "Back origin task", exact: true })
    .waitFor();
  await openSearchFromSidebar(page);
  assert.equal(await back.count(), 1);
  await searchRecords(page, "Zebra anchor", { type: "task" });
  assert.equal(await back.count(), 1);
  await page.locator("[data-search-record] a").first().click();
  await page
    .getByRole("heading", { name: "Back origin task", exact: true })
    .waitFor();
  await page
    .getByRole("link", { name: "Back to originating view", exact: true })
    .click();
  await page.locator("#search-count").waitFor();
  assert.equal(await back.count(), 1);
  await back.click();
  await page
    .getByRole("heading", { name: "Back origin task", exact: true })
    .waitFor();
  assert.equal(page.url(), taskURL);
  assert.equal(await searchField.count(), 0);

  // An Inbox item returns to that exact item.
  await page.goto(`${web.origin}/inbox`);
  await page.locator(".inbox-row").first().click();
  const pressed = page.locator(".inbox-row[aria-pressed='true']");
  await pressed.waitFor();
  const itemURL = page.url();
  assert.match(new URL(itemURL).search, /^\?task=[^&]+&request=./);
  await openSearchFromSidebar(page);
  assert.equal(await back.count(), 1);
  await searchRecords(page, "Restore focus", { historical: true });
  assert.equal(await back.count(), 1);
  await back.click();
  await pressed.waitFor();
  assert.equal(page.url(), itemURL);
  assert.equal(await searchField.count(), 0);
  assert.ok(asked.taskId);

  // Signing out drops the origin: the next Search is not "from" anywhere.
  await page.goto(taskURL);
  await openSearchFromSidebar(page);
  assert.equal(await back.count(), 1);
  await signOutFromSidebar(page);
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await searchField.waitFor();
  assert.equal(await back.count(), 0);
});

test("Search leads with the field and shows filters beside the result count once there is a query", async (_t, j) => {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const a = await seedReviewTask(
    f,
    "Lead alpha",
    "Leads alpha",
    "- [ ] Leads requirement alpha",
  );
  a.result("Leads result alpha", {
    sourceId: a.source.sourceId,
    decisions: [{ text: "Leads decision alpha", attribution: "Task lead" }],
  });
  const b = await seedReviewTask(
    f,
    "Lead beta",
    "Leads beta",
    "- [ ] Leads requirement beta",
  );
  b.result("Leads result beta");
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  j.observe(page);
  page.setDefaultTimeout(5000);
  const searchReads: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/operator/search")
      searchReads.push(request.url());
  });
  const filters = {
    project: page.getByLabel("Project", { exact: true }),
    type: page.getByLabel("Record type", { exact: true }),
    from: page.getByLabel("From date", { exact: true }),
    through: page.getByLabel("Through date", { exact: true }),
    historical: page.getByLabel("Include historical records"),
  };
  const searchParam = (name: string) =>
    new URL(page.url()).searchParams.get(name);
  const recordTypes = () =>
    page
      .locator("[data-search-record] .search-match-head > :first-child")
      .allTextContents();
  /** Waits for the Search page that replaces the current one, after `action` changed the URL. */
  const replaced = async (action: () => Promise<unknown>) => {
    await page
      .locator(".search-workspace")
      .evaluate((el) => el.setAttribute("data-replaced", ""));
    await action();
    await page
      .locator(".search-workspace[data-replaced]")
      .waitFor({ state: "detached" });
  };
  const renderedFrame = () =>
    page.evaluate(
      () => new Promise<void>((done) => requestAnimationFrame(() => done())),
    );

  // Before a query: the field and one coverage line, no filters.
  await page.goto(`${web.origin}/search`);
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByLabel(searchFieldLabel).waitFor();
  for (const control of Object.values(filters))
    assert.equal(await control.count(), 0);
  assert.equal(
    await page
      .locator(".search-workspace")
      .locator("input, select, button")
      .first()
      .getAttribute("id"),
    "retained-query",
  );
  await page.getByText("Enter a phrase to search across projects.").waitFor();
  assert.equal(await page.locator(".search-coverage").count(), 0);

  // After a query: every filter and the count share the results header.
  await searchRecords(page, "Leads");
  const header = page.locator("section.search-results .search-results-head");
  await page.locator("#search-count").waitFor();
  for (const control of Object.values(filters))
    assert.equal(await header.locator(control).count(), 1);
  assert.equal(await header.locator("#search-count").count(), 1);
  assert.equal(
    await header.getByRole("button").count(),
    0,
    "the results header holds no button",
  );
  assert.equal(await page.locator("form").getByLabel("Record type").count(), 0);
  assert.ok((await recordTypes()).includes("Item"));
  const actions = await page
    .locator("[data-search-record]")
    .evaluateAll((rows) =>
      rows.map((row) => ({
        type: row.querySelector(".search-match-head > :first-child")
          ?.textContent,
        action: row.querySelector("a")?.textContent?.trim(),
      })),
    );
  for (const type of ["Item", "Decision", "Result"]) {
    assert.ok(
      actions.some(
        (row) =>
          row.type === type && row.action === `Open ${type.toLowerCase()}`,
      ),
    );
  }
  assert.doesNotMatch(
    await page.locator("#search-count").innerText(),
    /omitted or inaccessible/,
  );
  assert.equal(await page.locator(".search-coverage").count(), 0);
  await captureBrowserEvidence(page, "1366-search-header-filters");

  // Type applies on change and every rendered match is of that type, whatever the order.
  await replaced(async () => {
    await filters.type.selectOption("result");
    await page.waitForURL((url) => url.searchParams.get("type") === "result");
  });
  await page.locator("[data-search-record]").first().waitFor();
  const results = await recordTypes();
  assert.ok(results.length > 0);
  assert.ok(
    results.every((type) => type === "Result"),
    JSON.stringify(results),
  );
  assert.equal(await filters.type.inputValue(), "result");

  // A new filter drops the cursor of the page it was read from.
  await page.route("**/api/operator/search?*", async (route) => {
    const url = new URL(route.request().url());
    const response = await route.fetch();
    const body = await response.json();
    if (!url.searchParams.has("cursor"))
      body.data.nextCursor = body.data.matches.at(-1)?.recordId ?? null;
    await route
      .fulfill({ response, json: body })
      .catch((error) =>
        assert.match(String(error), /already handled|Target.*closed/),
      );
  });
  await replaced(async () => {
    await filters.type.selectOption("");
    await page.waitForURL((url) => !url.searchParams.has("type"));
  });
  await page
    .getByRole("button", { name: "Next retained matches", exact: true })
    .waitFor();
  await replaced(async () => {
    await page
      .getByRole("button", { name: "Next retained matches", exact: true })
      .click();
    await page.waitForURL((url) => url.searchParams.has("cursor"));
  });
  await page.locator("#search-count").waitFor();
  await replaced(async () => {
    await filters.type.selectOption("task");
    await page.waitForURL((url) => url.searchParams.get("type") === "task");
  });
  assert.equal(searchParam("cursor"), null);
  await page.unroute("**/api/operator/search?*");

  // Dates apply on Enter (or with another control), never on each keystroke or on blur.
  const now = new Date(),
    day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const before = searchReads.length,
    entries = await page.evaluate(() => history.length);
  await filters.from.fill(day);
  await filters.from.blur();
  await renderedFrame();
  assert.equal(searchParam("after"), null);
  assert.equal(searchReads.length, before);
  assert.equal(await page.evaluate(() => history.length), entries);
  await page.getByText("Dates not applied yet.").waitFor();
  await replaced(async () => {
    await filters.from.press("Enter");
    await page.waitForURL(
      (url) => url.searchParams.get("after") === searchDayStart(day),
    );
  });
  assert.equal(await filters.from.inputValue(), day);
  assert.equal(await page.getByText("Dates not applied yet.").count(), 0);
  // Enter with nothing pending applies nothing.
  const applied = await page.evaluate(() => history.length),
    reads = searchReads.length;
  await filters.from.press("Enter");
  await renderedFrame();
  assert.equal(await page.evaluate(() => history.length), applied);
  assert.equal(searchReads.length, reads);
  await filters.through.fill(day);
  await renderedFrame();
  assert.equal(searchParam("before"), null);
  await replaced(async () => {
    await filters.through.press("Enter");
    await page.waitForURL(
      (url) => url.searchParams.get("before") === searchDayEnd(day),
    );
  });
  assert.equal(await filters.through.inputValue(), day);

  // Back and Forward restore the filter values of each entry.
  await replaced(async () => {
    await filters.historical.check();
    await page.waitForURL(
      (url) => url.searchParams.get("historical") === "true",
    );
  });
  await page.goBack();
  await filters.historical.waitFor();
  await page.waitForFunction(
    () =>
      !document.querySelector<HTMLInputElement>(".search-history input")
        ?.checked,
  );
  assert.equal(searchParam("historical"), "false");
  assert.equal(await filters.through.inputValue(), day);
  await page.goBack();
  await page.waitForFunction(
    () =>
      !document.querySelector<HTMLInputElement>("#search-through-date")?.value,
  );
  assert.equal(searchParam("before"), null);
  assert.equal(await filters.type.inputValue(), "task");
  await page.goForward();
  await page.waitForFunction(
    (value) =>
      document.querySelector<HTMLInputElement>("#search-through-date")
        ?.value === value,
    day,
  );
  await page.goForward();
  await page.waitForFunction(
    () =>
      document.querySelector<HTMLInputElement>(".search-history input")
        ?.checked === true,
  );
  assert.equal(searchParam("historical"), "true");

  // A failed first read keeps the filters, and changing one reads again.
  let failing = true;
  await page.route("**/api/operator/search?*", (route) =>
    failing
      ? route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "unavailable" } }),
        })
      : route.continue(),
  );
  await page.goto(`${web.origin}/search?query=Leads`);
  await page.getByRole("alert").waitFor();
  assert.equal(await page.locator("#search-count").count(), 0);
  for (const control of Object.values(filters))
    assert.equal(await control.count(), 1);
  failing = false;
  await replaced(async () => {
    await filters.type.selectOption("result");
    await page.waitForURL((url) => url.searchParams.get("type") === "result");
  });
  await page.locator("[data-search-record]").first().waitFor();
  assert.ok((await recordTypes()).every((type) => type === "Result"));
  assert.equal(await page.getByRole("alert").count(), 0);
  await page.unroute("**/api/operator/search?*");

  // A read held while a filter changes never renders over the newer one.
  let release!: () => void, entered!: () => void, delivered!: () => void;
  const barrier = new Promise<void>((resolve) => (release = resolve)),
    entry = new Promise<void>((resolve) => (entered = resolve)),
    done = new Promise<void>((resolve) => (delivered = resolve));
  let held = false;
  await page.route("**/api/operator/search?*", async (route) => {
    if (held) return route.continue();
    held = true;
    const response = await route.fetch();
    entered();
    await barrier;
    await route
      .fulfill({ response })
      .catch((error) =>
        assert.match(String(error), /already handled|Target.*closed/),
      )
      .finally(delivered);
  });
  await page.goto(`${web.origin}/search?query=Leads`);
  await entry;
  await replaced(async () => {
    await filters.type.selectOption("result");
    await page.waitForURL((url) => url.searchParams.get("type") === "result");
  });
  await page.locator("[data-search-record]").first().waitFor();
  release();
  await done;
  await renderedFrame();
  assert.equal(searchParam("type"), "result");
  assert.equal(await filters.type.inputValue(), "result");
  assert.ok((await recordTypes()).every((type) => type === "Result"));
  await page.unroute("**/api/operator/search?*");

  // Phone: the header controls stay 44px and the note stays one line.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${web.origin}/search`);
  await searchRecords(page, "Leads");
  const heights = await page
    .locator(
      ".search-results-head select, .search-results-head input[type=date], .search-results-head .search-history",
    )
    .evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
  assert.equal(heights.length, 5);
  assert.ok(
    heights.every((h) => h >= 44),
    JSON.stringify(heights),
  );
  assert.equal(await page.locator(".search-coverage").count(), 0);
  assert.ok(
    (await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    )) <= 1,
  );
  await captureBrowserEvidence(page, "390-search-header-filters");

  // Typed dates are applied by the same button, in one search read.
  const field = (name: string) => page.getByLabel(name, { exact: true });
  const threeDaysAgo = new Date();
  threeDaysAgo.setDate(threeDaysAgo.getDate() - 3);
  const day3 = `${threeDaysAgo.getFullYear()}-${String(threeDaysAgo.getMonth() + 1).padStart(2, "0")}-${String(threeDaysAgo.getDate()).padStart(2, "0")}`;
  await field("From date").fill(day3);
  await page
    .getByText(
      "Dates not applied yet. Press Enter or Search records to apply them.",
    )
    .waitFor();
  const dated: string[] = [];
  const onSearch = (r: import("playwright").Request) => {
    if (new URL(r.url()).pathname === "/api/operator/search")
      dated.push(r.url());
  };
  page.on("request", onSearch);
  await page
    .getByRole("button", { name: "Search records", exact: true })
    .click();
  await page.waitForURL(
    (url) => url.searchParams.get("after") === searchDayStart(day3),
  );
  await page.waitForLoadState("networkidle");
  page.off("request", onSearch);
  assert.equal(dated.length, 1);
  assert.equal(
    new URL(dated[0]!).searchParams.get("after"),
    searchDayStart(day3),
  );

  // Result metadata: project and status in the sans face, the time in mono.
  const fonts = await page
    .locator(".search-provenance")
    .first()
    .evaluate((el) => {
      const family = (e: Element) => getComputedStyle(e).fontFamily;
      const probe = document.createElement("span");
      probe.style.fontFamily = "var(--font-sans)";
      document.body.append(probe);
      const sans = family(probe);
      probe.remove();
      return {
        sans,
        text: family(el),
        time: family(el.querySelector(".identifier")!),
      };
    });
  assert.equal(fonts.text, fonts.sans);
  assert.notEqual(fonts.time, fonts.sans);
  assert.match(fonts.time, /mono/i);
});

test("Search keeps keyboard focus through every filter commit and reads in DOM order", async (_t, j) => {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const a = await seedReviewTask(
    f,
    "Focus alpha",
    "Focus alpha",
    "- [ ] Focus requirement alpha",
  );
  a.result("Focus result alpha");
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  j.observe(page);
  page.setDefaultTimeout(5000);
  const field = (name: string) => page.getByLabel(name, { exact: true });
  const searchParam = (name: string) =>
    new URL(page.url()).searchParams.get(name);
  const activeId = () => page.evaluate(() => document.activeElement?.id ?? "");
  const waitActive = (id: string) =>
    page.waitForFunction((id) => document.activeElement?.id === id, id);
  const day = (offset: number) => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  /** Presses `key` until focus leaves the date input; its segments each take a press. */
  const leave = async (id: string, key: "Tab" | "Shift+Tab") => {
    for (let press = 0; press < 6; press++) {
      await page.keyboard.press(key);
      if ((await activeId()) !== id) return;
    }
    assert.fail(`Focus never left #${id}`);
  };
  /** Controls whose reading order (row, then column) differs from their DOM order. */
  const outOfOrder = () =>
    page.locator(".search-workspace").evaluate((root) => {
      const controls = [
        ...root.querySelectorAll<HTMLElement>("input, select, button, a[href]"),
      ].filter((el) => el.getClientRects().length > 0);
      const rects = controls.map((el) => el.getBoundingClientRect());
      return controls.flatMap((el, i) => {
        const prev = rects[i - 1],
          rect = rects[i];
        if (!prev || !rect) return [];
        const sameRow = rect.top < prev.bottom - 1;
        const ordered = sameRow ? rect.left >= prev.left : rect.top >= prev.top;
        return ordered ? [] : [el.id || el.textContent];
      });
    });

  await page.goto(`${web.origin}/search`);
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByLabel(searchFieldLabel).waitFor();
  await searchRecords(page, "Focus");

  // Reading order is DOM order at desktop and phone, and Tab walks it.
  assert.deepEqual(await outOfOrder(), []);
  await page.locator("#retained-query").focus();
  const walked = ["retained-query"];
  for (let press = 0; press < 20; press++) {
    await page.keyboard.press("Tab");
    const id = await activeId();
    if (id !== walked.at(-1)) walked.push(id);
    if (id === "search-historical") break;
  }
  assert.deepEqual(walked, [
    "retained-query",
    "search-records",
    "search-project",
    "search-type",
    "search-from-date",
    "search-through-date",
    "search-historical",
  ]);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.deepEqual(await outOfOrder(), []);
  await page.setViewportSize({ width: 1366, height: 900 });

  // A select keeps focus when its change applies.
  await field("Record type").focus();
  await field("Record type").selectOption("result");
  await page.waitForURL((url) => url.searchParams.get("type") === "result");
  await waitActive("search-type");

  // The checkbox keeps focus when Space applies it.
  await field("Include historical records").focus();
  await page.keyboard.press("Space");
  await page.waitForURL((url) => url.searchParams.get("historical") === "true");
  await waitActive("search-historical");

  // Tab out of From applies nothing and lands on Through; Enter there applies both dates at once.
  const entriesBefore = await page.evaluate(() => history.length);
  await field("From date").fill(day(-2));
  await leave("search-from-date", "Tab");
  await waitActive("search-through-date");
  assert.equal(searchParam("after"), null);
  assert.equal(await field("From date").inputValue(), day(-2));
  await page.getByText("Dates not applied yet.").waitFor();
  await field("Through date").fill(day(0));
  await page.keyboard.press("Enter");
  await page.waitForURL(
    (url) =>
      url.searchParams.get("after") === searchDayStart(day(-2)) &&
      url.searchParams.get("before") === searchDayEnd(day(0)),
  );
  await waitActive("search-through-date");
  assert.equal(await page.evaluate(() => history.length), entriesBefore + 1);
  assert.equal(await page.getByText("Dates not applied yet.").count(), 0);

  // Shift+Tab out of From applies nothing and lands on Type; changing Type applies both (here clearing it).
  await field("From date").fill(day(-1));
  await leave("search-from-date", "Shift+Tab");
  await waitActive("search-type");
  assert.equal(searchParam("after"), searchDayStart(day(-2)));
  await field("Record type").selectOption("");
  await page.waitForURL(
    (url) =>
      url.searchParams.get("after") === searchDayStart(day(-1)) &&
      !url.searchParams.has("type"),
  );
  await waitActive("search-type");

  // The one Search button re-reads an unchanged search, re-reads the workspace and the Inbox
  // count, keeps focus and does not replace the page. There is no separate refresh button.
  assert.equal(
    await page.getByRole("button", { name: "Refresh results" }).count(),
    0,
  );
  await page
    .locator(".search-workspace")
    .evaluate((el) => el.setAttribute("data-replaced", ""));
  const reads: string[] = [];
  const onRequest = (r: import("playwright").Request) => {
    const pathname = new URL(r.url()).pathname;
    if (pathname.startsWith("/api/operator/")) reads.push(pathname);
  };
  page.on("request", onRequest);
  await page.locator("#search-records").focus();
  await Promise.all([
    page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/operator/workspace",
    ),
    page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/operator/inbox",
    ),
    page.keyboard.press("Enter"),
  ]);
  await page.waitForLoadState("networkidle");
  page.off("request", onRequest);
  assert.equal(reads.filter((r) => r.endsWith("/search")).length, 1);
  assert.equal(await activeId(), "search-records");
  assert.equal(
    await page.locator(".search-workspace[data-replaced]").count(),
    1,
  );

  // Searching again keeps focus on the field that was used, or on the button.
  await page.locator("#retained-query").fill("Focus alpha");
  await page.keyboard.press("Enter");
  await page.waitForURL(
    (url) => url.searchParams.get("query") === "Focus alpha",
  );
  await waitActive("retained-query");
  await page.locator("#retained-query").fill("Focus result");
  await page.locator("#search-records").focus();
  await page.keyboard.press("Enter");
  await page.waitForURL(
    (url) => url.searchParams.get("query") === "Focus result",
  );
  await waitActive("search-records");

  // Repeating the same search re-reads without stacking identical entries.
  await page.locator("#search-count").waitFor();
  const applied = await page.evaluate(() => history.state?.entryIndex ?? 0);
  await Promise.all([
    page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/operator/search",
    ),
    page.keyboard.press("Enter"),
  ]);
  assert.equal(
    await page.evaluate(() => history.state?.entryIndex ?? 0),
    applied,
  );
  assert.equal(await activeId(), "search-records");

  // A dirty date is not applied when focus goes to a result link, and the click is not lost.
  const searchURL = page.url();
  await page.locator("[data-search-record] a").first().waitFor();
  await field("From date").fill(day(-3));
  await page.locator("[data-search-record] a").first().click();
  await page.waitForURL((url) => url.pathname.startsWith("/tasks/"));
  await page.goBack();
  await page.waitForURL(searchURL);
  assert.equal(await field("From date").inputValue(), day(-1));
});

test("Search applies the whole header form in one navigation, whichever control commits it", async (_t, j) => {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const a = await seedReviewTask(
    f,
    "Matrix alpha",
    "Matrix alpha",
    "- [ ] Matrix alpha",
  );
  a.result("Matrix result alpha");
  const b = await seedReviewTask(
    f,
    "Matrix beta",
    "Matrix beta",
    "- [ ] Matrix beta",
  );
  b.result("Matrix result beta");
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  j.observe(page);
  page.setDefaultTimeout(5000);
  const field = (name: string) => page.getByLabel(name, { exact: true });
  const searchParam = (name: string) =>
    new URL(page.url()).searchParams.get(name);
  // The app numbers the entries it pushes; history.length stops growing at the browser's limit.
  const entries = () => page.evaluate(() => history.state?.entryIndex ?? 0);
  const waitActive = (id: string) =>
    page.waitForFunction((id) => document.activeElement?.id === id, id);
  const day = (offset: number) => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const open = async () => {
    // Re-entering the current URL would be a reload, which purges the private query.
    await page.goto("about:blank");
    await page.goto(`${web.origin}/search?query=Matrix`);
    await page.locator("#search-count").waitFor();
  };
  const replaced = async (action: () => Promise<unknown>) => {
    await page
      .locator(".search-workspace")
      .evaluate((el) => el.setAttribute("data-replaced", ""));
    await action();
    await page
      .locator(".search-workspace[data-replaced]")
      .waitFor({ state: "detached" });
  };

  await page.goto(`${web.origin}/search`);
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByLabel(searchFieldLabel).waitFor();

  type Pending = { from?: string; through?: string };
  const states: Record<string, Pending> = {
    clean: {},
    "dirty From": { from: day(-2) },
    "dirty Through": { through: day(0) },
    "both dirty": { from: day(-2), through: day(0) },
    "From after Through": { from: day(0), through: day(-2) },
  };
  // Each control commits the form: its own change plus whatever dates are typed.
  const controls: Record<
    string,
    {
      id: string;
      params: Record<string, string>;
      act: (pending: Pending) => Promise<unknown>;
    }
  > = {
    Project: {
      id: "search-project",
      params: { projectId: a.projectId },
      act: async () => {
        await field("Project").focus();
        await field("Project").selectOption(a.projectId);
      },
    },
    Type: {
      id: "search-type",
      params: { type: "result" },
      act: async () => {
        await field("Record type").focus();
        await field("Record type").selectOption("result");
      },
    },
    "Include historical records": {
      id: "search-historical",
      params: { historical: "true" },
      act: () => field("Include historical records").click(),
    },
    "Search records": {
      id: "search-records",
      params: {},
      act: () =>
        page
          .getByRole("button", { name: "Search records", exact: true })
          .click(),
    },
    "Enter in the field": {
      id: "retained-query",
      params: {},
      act: async () => {
        await page.locator("#retained-query").focus();
        await page.keyboard.press("Enter");
      },
    },
    "Enter in a date": {
      id: "",
      params: {},
      act: (pending) =>
        field(pending.from ? "From date" : "Through date").press("Enter"),
    },
  };
  for (const [control, spec] of Object.entries(controls)) {
    for (const [state, pending] of Object.entries(states)) {
      const dirty = Boolean(pending.from || pending.through);
      if (control === "Enter in a date" && !dirty) continue;
      const label = `${control} with ${state} dates`;
      await open();
      if (pending.from) await field("From date").fill(pending.from);
      if (pending.through) await field("Through date").fill(pending.through);
      if (dirty) await page.getByText("Dates not applied yet.").waitFor();
      const before = await entries();
      const expected: Record<string, string | null> = {
        query: "Matrix",
        historical: "false",
        projectId: null,
        type: null,
        after: pending.from ? searchDayStart(pending.from) : null,
        before: pending.through ? searchDayEnd(pending.through) : null,
        ...spec.params,
      };
      await replaced(async () => {
        await spec.act(pending);
        await page.waitForURL((url) =>
          Object.entries(expected).every(
            ([name, value]) => url.searchParams.get(name) === value,
          ),
        );
      });
      assert.equal(await entries(), before + 1, label);
      for (const [name, value] of Object.entries(expected))
        assert.equal(searchParam(name), value, `${label}: ${name}`);
      assert.equal(
        await page.getByText("Dates not applied yet.").count(),
        0,
        label,
      );
      assert.equal(
        await field("From date").inputValue(),
        pending.from ?? "",
        label,
      );
      assert.equal(
        await field("Through date").inputValue(),
        pending.through ?? "",
        label,
      );
      assert.equal(
        await field("Include historical records").isChecked(),
        expected.historical === "true",
        label,
      );
      assert.equal(
        await field("Record type").inputValue(),
        expected.type ?? "",
        label,
      );
      assert.equal(
        await field("Project").inputValue(),
        expected.projectId ?? "",
        label,
      );
      if (spec.id) await waitActive(spec.id);
      await page.locator("#search-count").waitFor();
      if (state === "From after Through") {
        // The range is applied as typed and reads as no match, not as an error.
        await page.getByText(/No permitted retained match/).waitFor();
      } else {
        await page.locator("[data-search-record]").first().waitFor();
        if (expected.projectId) {
          const provenance = await page
            .locator(".search-provenance")
            .allTextContents();
          assert.ok(
            provenance.length > 0 &&
              provenance.every((t) => t.startsWith("Matrix alpha · ")),
            label,
          );
        }
        if (expected.type) {
          const kinds = await page
            .locator("[data-search-record] .search-match-head > :first-child")
            .allTextContents();
          assert.ok(
            kinds.length > 0 && kinds.every((k) => k === "Result"),
            label,
          );
        }
      }
    }
  }

  // Rapid consecutive commits: a read held from before never renders over the final form.
  let release!: () => void, entered!: () => void, delivered!: () => void;
  const barrier = new Promise<void>((resolve) => (release = resolve)),
    entry = new Promise<void>((resolve) => (entered = resolve)),
    done = new Promise<void>((resolve) => (delivered = resolve));
  let held = false;
  await page.route("**/api/operator/search?*", async (route) => {
    if (held) return route.continue();
    held = true;
    const response = await route.fetch();
    entered();
    await barrier;
    await route
      .fulfill({ response })
      .catch((error) =>
        assert.match(String(error), /already handled|Target.*closed/),
      )
      .finally(delivered);
  });
  await page.goto(`${web.origin}/search?query=Matrix`);
  await entry;
  await replaced(async () => {
    await field("Record type").selectOption("result");
    await page.waitForURL((url) => url.searchParams.get("type") === "result");
  });
  await replaced(async () => {
    await field("Include historical records").click();
    await page.waitForURL(
      (url) => url.searchParams.get("historical") === "true",
    );
  });
  await page.locator("[data-search-record]").first().waitFor();
  release();
  await done;
  await page.evaluate(
    () => new Promise<void>((r) => requestAnimationFrame(() => r())),
  );
  assert.equal(searchParam("type"), "result");
  assert.equal(await field("Include historical records").isChecked(), true);
  assert.equal(await field("Record type").inputValue(), "result");
  const kinds = await page
    .locator("[data-search-record] .search-match-head > :first-child")
    .allTextContents();
  assert.ok(kinds.length > 0 && kinds.every((k) => k === "Result"));
  await page.unroute("**/api/operator/search?*");

  // Back and Forward restore each entry's dates and filters.
  await field("From date").fill(day(-2));
  await field("Through date").fill(day(0));
  await replaced(async () => {
    await field("Through date").press("Enter");
    await page.waitForURL((url) => url.searchParams.has("before"));
  });
  await page.goBack();
  await page.waitForFunction(
    () =>
      document.querySelector<HTMLInputElement>("#search-from-date")?.value ===
      "",
  );
  assert.equal(searchParam("after"), null);
  assert.equal(await field("Include historical records").isChecked(), true);
  await page.goForward();
  await page.waitForFunction(
    (value) =>
      document.querySelector<HTMLInputElement>("#search-from-date")?.value ===
      value,
    day(-2),
  );
  assert.equal(await field("Through date").inputValue(), day(0));
  assert.equal(searchParam("before"), searchDayEnd(day(0)));
});
