import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  chromium,
  type Browser,
  type Locator,
  type Page,
  webkit,
} from "playwright";
import {
  browserSuite,
  type BrowserJourney,
} from "../fixtures/browser-diagnostics.js";
import { normalizePlan } from "../../src/standalone/agent-plan.js";
import { ConversationHistoryStore } from "../../src/standalone/conversation-history.js";
import { ExecutionDiagnosticsStore } from "../../src/standalone/execution-diagnostics.js";
import {
  createOperatorFixture,
  OperatorFixtureRuntime,
  ClaudeShapedFixtureRuntime,
} from "../fixtures/operator-web.js";
import type { RuntimeConversationEvent } from "../../src/standalone/codex.js";
import { seedReviewTask } from "../fixtures/task-review.js";
import {
  desktop,
  phone,
  signIn,
  noPageOverflow,
} from "../fixtures/operator-settings.js";
import { choiceForm } from "../fixtures/question-data.js";
import { finishOwnWork, startOwnWork, until } from "../fixtures/questions.js";
import { markLeadStarted } from "../fixtures/task-review.js";
import { stubReadiness } from "../fixtures/setup-browser.js";
import { openTaskTab } from "../fixtures/task-tabs.js";
import { signOutFromSidebar } from "../fixtures/operator-account.js";

const test = browserSuite("task-conversation");

type Fixture = Awaited<ReturnType<typeof createOperatorFixture>>;
// A whole second, so seeded records order by their key rather than by the wall clock.
const second = 1_700_000_000;
const t0 = second * 1000;
const earlier = 60;

/**
 * One task: a lead with captured text (Markdown, a script literal), three commands (one
 * failing, with retained output), a file change, two gaps, an operator message and an open
 * question and approval; a completed worker with a result and a nested delegate; and enough
 * older entries that the newest page leaves some above it.
 */
async function seed(f: Fixture, filler = earlier) {
  const started = await startOwnWork(f, "Command menu", "Atlas");
  const { a, work } = started;
  for (const [tool, args] of [
    ["cab_ask_question", { form: choiceForm }],
    [
      "cab_request_approval",
      {
        action: "Create a pull request. No merge or deployment.",
        target: "acme/atlas · main ← command-menu",
        material: { scope: "fixture" },
      },
    ],
  ] as const) {
    const call = await f.runtime.callTool({
      threadId: work.threadId!,
      turnId: work.turnId!,
      callId: randomUUID(),
      tool,
      arguments: args,
    });
    assert.equal(call.success, true, call.text);
  }
  await finishOwnWork(f, started);
  const d = f.service.domain();
  const worker = randomUUID(),
    nested = randomUUID(),
    elder = randomUUID(),
    waiter = randomUUID();
  for (const [assignmentId, brief, requester] of [
    [
      worker,
      "Review keyboard support. Check Enter and Escape in the command menu at commit 0123abcd.",
      a.assignmentId,
    ],
    [nested, "Check focus return", worker],
    [elder, "Audit the older notes", a.assignmentId],
    [waiter, "Cover toolbar launch", a.assignmentId],
  ] as const)
    d.execute({
      type: "assignment.create",
      actor: "operator",
      key: randomUUID(),
      projectId: a.projectId,
      taskId: a.taskId,
      assignmentId,
      profileId: a.profileId,
      brief,
      resultDestination: "requester",
      requesterAssignmentId: requester,
    });
  f.seedPersistedState((db) => {
    for (const id of [nested, elder])
      db.prepare(
        "UPDATE domain_assignments SET state='completed' WHERE id=?",
      ).run(id);
  });
  const result = a.result("Keyboard support ready", undefined, worker);
  f.seedPersistedState((db) => {
    db.exec("PRAGMA foreign_keys = OFF");
    db.prepare(
      "UPDATE domain_assignments SET state='completed' WHERE id=?",
    ).run(worker);
    let clock = t0;
    const bind = (assignmentId: string, workId: string) => ({
      workId,
      taskId: a.taskId,
      assignmentId,
      assignmentVersion: 1,
      instructionsRevision: 1,
      profileRevision: 1,
      conversationRevision: 1,
      workRevision: 1,
      threadId: `thread-${workId}`,
      turnId: `turn-${workId}`,
    });
    const lead = bind(a.assignmentId, "work-conv-lead");
    const history = new ConversationHistoryStore(db, () => clock);
    const diagnostics = new ExecutionDiagnosticsStore(db, { now: () => clock });
    const say = (
      binding: ReturnType<typeof bind>,
      itemId: string,
      text: string,
    ) =>
      history.record(
        binding,
        {
          kind: "completed",
          threadId: binding.threadId,
          turnId: binding.turnId,
          itemId,
          text,
        },
        [],
      );
    // Older filler, so the newest page of 50 leaves entries above it.
    for (let n = 0; n < filler; n++) {
      clock = t0 - (filler - n) * 1000;
      say(lead, `filler-${n}`, `Earlier note ${n}`);
    }
    // An assignment delegated and heard from before all of that filler.
    clock = t0 - (filler + 5) * 1000;
    db.prepare(
      "INSERT INTO coordination_delegations(assignmentId, delegatedAt) VALUES (?, ?)",
    ).run(elder, clock);
    clock += 1000;
    say(bind(elder, `work-conv-${elder}`), "elder", "Elder note from before.");
    clock = t0;
    say(
      lead,
      "intro",
      "First: **bold** and a [link](https://example.com/docs) <script>window.pwned = 1</script>\n\n- item one",
    );
    clock = t0 + 2000;
    history.omitItem(lead, "too-old", "item-limit");
    diagnostics.begin({
      workId: lead.workId,
      taskId: a.taskId,
      projectId: a.projectId,
      assignmentId: a.assignmentId,
      assignmentVersion: 1,
      instructionsRevision: 1,
      profileRevision: 1,
      conversationRevision: 1,
      harness: "codex",
      mode: "enhanced",
      eventSource: "supported",
    });
    const tool = (name: string, itemId: string, payload: object) =>
      diagnostics.record(
        lead.workId,
        "runtime",
        name,
        "info",
        itemId,
        { itemId, ...payload },
        [],
      );
    for (const [n, exitCode] of [0, 0, 1].entries()) {
      clock = t0 + 3000 + n * 100;
      tool("commandExecution/completed", `cmd-${n}`, {
        phase: "completed",
        itemType: "commandExecution",
        status: "completed",
        command: `npm run step-${n}`,
        exitCode,
        aggregatedOutput: `output of step ${n}`,
        observedAt: clock + 1500,
      });
    }
    clock = t0 + 3500;
    tool("fileChange/completed", "fc-1", {
      phase: "completed",
      itemType: "fileChange",
      status: "completed",
      paths: ["src/menu.ts", "src/menu.css"],
    });
    clock = t0 + 3550;
    tool("toolCall/completed", "rd-1", {
      phase: "completed",
      itemType: "toolCall",
      status: "completed",
      tool: "Read",
      target: "src/menu.ts",
      observedAt: clock + 2000,
    });
    db.prepare(
      `INSERT INTO diagnostic_gaps(workId,code,count,bytes,firstAt,lastAt,maxPrunedSequence)
        VALUES (?, 'expired', 3, 10, ?, ?, 2)`,
    ).run(lead.workId, t0 + 3600, t0 + 3600);
    clock = t0 + 4000;
    say(lead, "closing", "Second: all steps ran.");
    db.prepare(
      "INSERT INTO coordination_inbox_events(eventId,taskId,recipientAssignmentId,eventType,payload,createdAt) VALUES (?,?,?,?,?,?)",
    ).run(
      randomUUID(),
      a.taskId,
      a.assignmentId,
      "operator-message",
      JSON.stringify({ message: "Please also check Escape" }),
      second + 5,
    );
    for (const [assignmentId, at, text] of [
      [worker, 6000, "Worker found the menu opens on Enter."],
      [nested, 7000, "Nested delegate confirmed focus returns."],
      [waiter, 8000, "Waiter is queued behind the review."],
    ] as const) {
      db.prepare(
        "INSERT INTO coordination_delegations(assignmentId, delegatedAt) VALUES (?, ?)",
      ).run(assignmentId, t0 + at - 500);
      clock = t0 + at;
      say(bind(assignmentId, `work-conv-${assignmentId}`), `n-${at}`, text);
    }
  });
  return { ...started.a, worker, nested, elder, waiter, result, work };
}

/** A newer captured entry on the lead's stream, shown after the next task read. */
function appendEntry(
  f: Fixture,
  s: Pick<Awaited<ReturnType<typeof seed>>, "taskId" | "assignmentId">,
  text: string,
) {
  f.seedPersistedState((db) => {
    db.exec("PRAGMA foreign_keys = OFF");
    const previous = db
      .prepare(
        "SELECT MAX(createdAt) AS at FROM conversation_history_items WHERE taskId=?",
      )
      .get(s.taskId) as { at: number | null };
    const at = Math.max(Date.now(), (previous.at ?? 0) + 1);
    db.prepare(
      "INSERT INTO conversation_history_items(workId,taskId,assignmentId,assignmentVersion,instructionsRevision,profileRevision,conversationRevision,workRevision,threadId,turnId,itemId,lifecycle,text,omissionReason,deltaBytes,createdAt,updatedAt) VALUES(?,?,?,1,1,1,1,1,?,?,?,'completed',?,NULL,0,?,?)",
    ).run(
      "work-conv-lead",
      s.taskId,
      s.assignmentId,
      "thread-work-conv-lead",
      "turn-work-conv-lead",
      `late-${randomUUID()}`,
      text,
      at,
      at,
    );
  });
}

// A script click, so the page does not scroll to the header button first.
const refresh = (page: Page) =>
  page.evaluate(() => window.dispatchEvent(new Event("cab-task-changed")));
/** The newest conversation entry is in view, as it is when the page follows the bottom. */
const bottomInView = () =>
  (document.getElementById("conversation-end")?.getBoundingClientRect()
    .bottom ?? Number.POSITIVE_INFINITY) <=
  innerHeight + 1;
const atBottom = (page: Page) => page.evaluate(bottomInView);
/** Waits for the page's own follow scroll to bring the newest entry into view. */
async function reachesBottom(page: Page, j: BrowserJourney, message: string) {
  const reached = await page
    .waitForFunction(bottomInView, undefined, { timeout: 5000 })
    .then(
      () => true,
      () => false,
    );
  if (!reached) await j.capture(page, "not-at-bottom", false);
  assert.equal(reached, true, message);
}

for (const [label, viewport] of [
  ["1366 x 900", desktop],
  ["390 x 844", phone],
] as const) {
  test(`the Overview is the task's conversation, pinned attention and one answer per request (${label})`, async (_t, j) => {
    const f = await j.start("fixture.create", () =>
      createOperatorFixture(undefined, undefined, j.fixtureOptions),
    );
    let browser: Browser | undefined;
    j.cleanup(
      (primary) => f.close(browser, primary),
      "fixture.close",
      () => f.lifecycle.steps,
    );
    const s = await seed(f);
    const web = await j.start("fixture.web", () => f.startWeb());
    browser = await j.start("browser.launch", () => chromium.launch());
    const page = await browser.newPage({ viewport });
    j.observe(page);
    page.setDefaultTimeout(5000);
    const answers: Array<Record<string, unknown>> = [];
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        new URL(request.url()).pathname === "/api/operator/commands"
      )
        answers.push(request.postDataJSON());
    });
    await stubReadiness(page);
    await signIn(page, web, `/tasks/${s.taskId}`);
    const log = page.getByRole("log", { name: "Item conversation" });
    await log.getByText("Second: all steps ran.").waitFor();

    // A superseded read is not a stale conversation.
    assert.equal(await page.getByText("could not be refreshed").count(), 0);

    // 1. Header and attention card.
    await page
      .getByRole("heading", { name: "Command menu", level: 1 })
      .waitFor();
    assert.doesNotMatch(
      (await page.locator("[data-task-strip]").textContent()) ?? "",
      /Lead · Task lead/,
    );
    const decisions = page.locator("#decisions");
    assert.equal(await decisions.locator(".decision").count(), 2);
    if (viewport === phone) {
      // A phone pins the one-line banner; it opens by default so the first screen holds the decision.
      const banner = decisions.locator(".attention-banner");
      assert.match((await banner.textContent()) ?? "", /2 decisions waiting/);
      await banner.click();
      assert.equal(
        await decisions.locator(".decision").first().isVisible(),
        false,
      );
      assert.equal(
        await decisions.evaluate((e) => getComputedStyle(e).position),
        "sticky",
      );
      await banner.click();
      await decisions.locator(".decision").first().waitFor();
    } else
      assert.equal(
        await decisions.evaluate((e) => getComputedStyle(e).position),
        "sticky",
      );
    assert.deepEqual(
      await page
        .getByRole("tablist", { name: "Item sections" })
        .getByRole("tab")
        .allTextContents(),
      ["Overview", "Files", "Changes", "Review", "Execution"],
      "the conversation replaced the History tab",
    );

    // The approval is decided in the card (its link keeps this entry); the conversation entry follows.
    await decisions
      .getByRole("link", { name: "Review material & decide" })
      .click();
    const approval = decisions.locator(".approval-review");
    assert.equal(await approval.getAttribute("data-request-active"), "true");
    await approval.getByRole("link", { name: "Leave pending" }).click();
    assert.equal(
      await page
        .locator("#reply")
        .evaluate((e) => getComputedStyle(e).position),
      "sticky",
      "leaving an unresolved approval restores Reply docking",
    );
    await decisions
      .getByRole("link", { name: "Review material & decide" })
      .click();
    assert.equal(
      await page
        .locator("#reply")
        .evaluate((e) => getComputedStyle(e).position),
      "static",
    );
    await approval
      .getByRole("button", { name: "Approve this exact material" })
      .click();
    await log
      .locator("[data-interaction-id]", { hasText: "Approval" })
      .getByText("Approved", { exact: true })
      .first()
      .waitFor();
    assert.equal(answers.filter((c) => c.type === "approval.decide").length, 1);
    await page.waitForFunction(
      () => !document.querySelector(".approval-review[data-request-active]"),
    );
    assert.equal(
      await approval.count(),
      1,
      "the decided material stays mounted",
    );
    assert.equal(
      await page
        .locator("#reply")
        .evaluate((e) => getComputedStyle(e).position),
      "sticky",
      "a decided approval does not keep Reply undocked",
    );

    // The intro names the lead without a transcript caveat; gaps carry that in place.
    assert.doesNotMatch(
      (await page.locator("#conversation > p.metadata").textContent()) ?? "",
      /not a complete transcript/,
    );

    // 2. Markdown renders without executing; Raw text, in the message's menu, shows the source.
    const intro = log.locator(".conv-agent", { hasText: "First:" });
    assert.equal(
      await intro.locator("strong", { hasText: "bold" }).textContent(),
      "bold",
    );
    // Links are shown as text, never opened from the conversation.
    assert.equal(await log.locator("a[href*='example.com']").count(), 0);
    assert.equal(
      await intro.locator(".file-markdown-link").textContent(),
      "link",
    );
    assert.equal(await log.locator("script").count(), 0);
    assert.equal(await page.evaluate(() => "pwned" in window), false);
    await intro.getByLabel(/^Actions for /).click();
    await intro.getByRole("button", { name: "Raw text" }).click();
    assert.match(
      (await intro.locator("pre").textContent()) ?? "",
      /\*\*bold\*\*.*<script>window\.pwned = 1<\/script>/s,
    );
    await intro.getByRole("button", { name: "Formatted" }).click();
    await intro.getByLabel(/^Actions for /).click();
    const text = (await log.textContent()) ?? "";
    const order = [
      "First:",
      "Ran 3 commands · 1 failed · 4s",
      "Changed 2 files",
      "Second: all steps ran.",
      "Please also check Escape",
    ].map((part) => text.indexOf(part));
    assert.ok(
      order.every((n) => n >= 0),
      `parts present ${order}`,
    );
    assert.deepEqual(
      order,
      [...order].sort((x, y) => x - y),
      "entries read in key order",
    );

    // 3. Tool activity: grouped commands with output on request, file changes, gaps.
    const outputReads: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/timeline/output/"))
        outputReads.push(request.url());
    });
    assert.equal(
      outputReads.length,
      0,
      "no output is read before it is asked for",
    );
    await log
      .getByRole("button", { name: "Ran 3 commands · 1 failed · 4s" })
      .click();
    const failing = log.locator("li", { hasText: "npm run step-2" });
    assert.match((await failing.textContent()) ?? "", /exit 1/);
    await failing.getByRole("button", { name: "Show output" }).click();
    await failing.getByText("output of step 2").waitFor();
    assert.equal(outputReads.length, 1);
    // Fetched output is read again when the visibility revision changes, so redaction cannot lag.
    const timelineUrl = "**/api/operator/tasks/*/timeline?limit=50*";
    await page.route(timelineUrl, async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      json.data.visibilityRevision = "f".repeat(64);
      await route.fulfill({ response, json });
    });
    await refresh(page);
    await page.waitForFunction(
      () => document.querySelectorAll(".conv-commands pre").length > 0,
    );
    for (let i = 0; i < 50 && outputReads.length < 2; i++)
      await page.waitForTimeout(100);
    assert.equal(outputReads.length, 2);
    await page.unroute(timelineUrl);
    // The group closes and opens again, whichever of its commands holds the open state.
    const group = log.getByRole("button", {
      name: "Ran 3 commands · 1 failed · 4s",
    });
    await group.click();
    assert.equal(await group.getAttribute("aria-expanded"), "false");
    await group.click();
    assert.equal(await group.getAttribute("aria-expanded"), "true");
    // Durations, changed paths and the allowlisted target read in the conversation.
    assert.match((await failing.textContent()) ?? "", /exit 1 · 1s/);
    const changed = log.locator(".conv-tools", { hasText: "Changed 2 files" });
    assert.deepEqual(await changed.locator("li").allTextContents(), [
      "src/menu.ts",
      "src/menu.css",
    ]);
    await log
      .getByText("Tool · Read · src/menu.ts · completed · 2s", { exact: true })
      .waitFor();
    const opener = log.getByRole("button", { name: "Open in Changes" });
    const changesTab = page.getByRole("tab", { name: "Changes", exact: true });
    const pane = page.locator("aside[aria-label='Changes']");
    const url = page.url();
    const focusMode = page.getByRole("button", {
      name: "Focus mode",
      exact: true,
    });
    if (viewport === desktop) {
      await page.getByLabel("More item options").click();
      await focusMode.click();
    }
    await opener.click();
    if (viewport === desktop) {
      // Wide screens open the pane beside the conversation, with focus inside it.
      await pane.waitFor();
      // Asking for Changes leaves focus mode.
      assert.equal(await focusMode.getAttribute("aria-pressed"), "false");
      assert.equal(page.url(), url);
      assert.equal(await changesTab.getAttribute("aria-selected"), "false");
      assert.equal(
        await pane.evaluate((el) => el === document.activeElement),
        true,
      );
      await pane.getByRole("button", { name: "Close", exact: true }).click();
      await pane.waitFor({ state: "detached" });
      await opener.waitFor();
      await page.waitForFunction(
        () =>
          document.activeElement?.textContent === "Open in Changes" &&
          document.activeElement.closest("[data-record-id]") !== null,
      );
      await opener.click();
      await pane
        .getByRole("button", { name: "Open full width", exact: true })
        .click();
      await pane.waitFor({ state: "detached" });
      await page.waitForFunction(
        () => document.activeElement?.id === "task-tab-changes",
      );
    }
    assert.equal(await changesTab.getAttribute("aria-selected"), "true");
    await openTaskTab(page, "Overview");
    const gap = log.locator(".conv-gap", { hasText: "Older items" });
    await gap.getByRole("button", { name: "Details" }).click();
    assert.match(
      (await gap.locator("dl").textContent()) ?? "",
      /work-conv-lead/,
    );
    assert.ok(
      (await log.locator(".conv-gap", { hasText: "Tool activity" }).count()) >
        0,
    );

    // 4. The delegation names its agent, harness and state with the brief's first sentence,
    // keeps the full brief on request, and nests the grandchild.
    const delegation = log.locator(`[data-record-id="delegation:${s.worker}"]`);
    const head = delegation.getByRole("button").first();
    assert.equal(await head.getAttribute("aria-expanded"), "false");
    const headText = (await head.textContent()) ?? "";
    assert.match(headText, /Codex/);
    assert.match(headText, /completed/);
    assert.doesNotMatch(headText, new RegExp(s.worker.slice(0, 8)));
    await delegation.getByText("Review keyboard support.").first().waitFor();
    assert.equal(await delegation.getByText(/0123abcd/).count(), 0);
    const fullBrief = delegation.getByRole("button", { name: /^Full brief/ });
    assert.equal(await fullBrief.getAttribute("aria-expanded"), "false");
    await fullBrief.focus();
    await page.keyboard.press("Enter");
    await delegation.getByText(/at commit 0123abcd/).waitFor();
    assert.equal(await fullBrief.getAttribute("aria-expanded"), "true");
    // The open brief survives a re-read of the task and its timeline.
    const reread = page.waitForResponse((r) =>
      new URL(r.url()).pathname.endsWith("/timeline"),
    );
    await refresh(page);
    await reread;
    assert.equal(await fullBrief.getAttribute("aria-expanded"), "true");
    await delegation.getByText(/at commit 0123abcd/).waitFor();
    // Same-agent cards never share an accessible name.
    const names = await log
      .locator("[data-record-id^='delegation:']")
      .evaluateAll((cards) => cards.map((c) => c.getAttribute("aria-label")));
    assert.ok(names.length >= 2, names.join(" | "));
    assert.equal(new Set(names).size, names.length, names.join(" | "));
    await head.click();
    await delegation
      .getByText("Worker found the menu opens on Enter.")
      .waitFor();
    // A delivered result shows no ID and no destination line; an unresolved one says so.
    const resultCard = delegation.locator(".conv-result").first();
    const resultText = (await resultCard.textContent()) ?? "";
    assert.doesNotMatch(resultText, /Delivered to its destination/);
    assert.doesNotMatch(resultText, new RegExp(s.result.resultId.slice(0, 8)));
    assert.equal(
      await resultCard
        .getByRole("link", { name: "Open result" })
        .getAttribute("href"),
      `/tasks/${s.taskId}?section=review&result=${s.result.resultId}`,
    );
    const unresolvedUrl = "**/api/operator/tasks/*/timeline?limit=50*";
    await page.route(unresolvedUrl, async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      for (const entry of json.data.entries)
        if (entry.kind === "result")
          entry.destinationDisposition = "unresolved";
      await route.fulfill({ response, json });
    });
    await refresh(page);
    await resultCard.getByText("Destination unresolved.").waitFor();
    await page.unroute(unresolvedUrl);
    const child = delegation.locator(
      `[data-record-id="delegation:${s.nested}"]`,
    );
    await child.getByRole("button").first().click();
    await child.getByText("Nested delegate confirmed focus returns.").waitFor();

    // 5. One answer per request, from the conversation; the draft moves with the form.
    const question = log.locator("[data-interaction-id][data-status]", {
      hasText: "Question",
    });
    await question.getByRole("button", { name: "Answer question" }).click();
    const response = question.getByRole("region", {
      name: "Exact question response",
    });
    await response.getByRole("radio", { name: /^Team owners/ }).check();
    assert.equal(await response.getAttribute("data-request-active"), "true");
    await decisions.getByText("Answering in the conversation.").waitFor();
    await decisions
      .getByRole("button", { name: "Answer here instead" })
      .click();
    const inCard = decisions.getByRole("region", {
      name: "Exact question response",
    });
    assert.equal(
      await inCard.getByRole("radio", { name: /^Team owners/ }).isChecked(),
      true,
      "the unfinished choice moved with the form",
    );
    assert.equal(
      await page
        .getByRole("region", { name: "Exact question response" })
        .count(),
      1,
    );
    await question.getByRole("button", { name: "Answer here instead" }).click();
    await response.getByRole("button", { name: "Submit answer" }).click();
    await question.getByText("Answered", { exact: true }).first().waitFor();
    await decisions
      .getByText("No longer waiting; see the conversation.")
      .waitFor();
    await page.waitForFunction(
      () => !document.querySelector(".question-response[data-request-active]"),
    );
    await response
      .getByText("Answer recorded", { exact: true })
      .first()
      .waitFor();
    await log.getByText("Second: all steps ran.").scrollIntoViewIfNeeded();
    assert.equal(
      await page
        .locator("#reply")
        .evaluate((e) => getComputedStyle(e).position),
      "sticky",
      "reading resumes with docked Reply while the inline receipt is retained",
    );
    const recorded = answers.filter((c) => c.type === "question.form.answer");
    assert.equal(recorded.length, 1);
    assert.equal(
      f.service.coordinationView().readTask(s.taskId).questions.length,
      1,
    );

    // 6. Following the bottom, and Jump to latest.
    await page.evaluate(() =>
      scrollTo(0, document.documentElement.scrollHeight),
    );
    appendEntry(f, s, "Fresh while at the bottom");
    await refresh(page);
    await log.getByText("Fresh while at the bottom").waitFor();
    await reachesBottom(page, j, "stays at the bottom");

    const reply = page.getByLabel("Reply", { exact: true });
    await reply.fill("An unfinished reply");
    const anchor = log.getByRole("button", {
      name: "Ran 3 commands · 1 failed · 4s",
    });
    await page.evaluate(() => scrollTo(0, 0));
    await anchor.scrollIntoViewIfNeeded();
    const position = () =>
      anchor.evaluate((el) => ({
        y: el.getBoundingClientRect().top,
        scrollY,
        innerHeight,
        height: document.documentElement.scrollHeight,
        conversationEnd: document
          .getElementById("conversation-end")
          ?.getBoundingClientRect().bottom,
        focused: document.activeElement?.outerHTML.slice(0, 300),
      }));
    const before = await position();
    assert.ok(
      before.y >= 0 && before.y < before.innerHeight,
      `reading position held: anchor in view ${JSON.stringify({ before })}`,
    );
    appendEntry(f, s, "Fresh while reading");
    await refresh(page);
    const jump = page.getByRole("button", { name: /jump to latest/i });
    await jump.waitFor();
    const after = await position();
    const positionHeld = Math.abs(after.y - before.y) <= 2;
    if (!positionHeld) await j.capture(page, "reading-position-moved", false);
    assert.ok(
      positionHeld,
      `reading position held: ${JSON.stringify({ before, after })}`,
    );
    assert.equal(await anchor.getAttribute("aria-expanded"), "true");
    assert.equal(await reply.inputValue(), "An unfinished reply");
    await jump.click();
    await log.getByText("Fresh while reading").waitFor();
    await reachesBottom(page, j, "Jump to latest reaches the bottom");
    assert.equal(await reply.inputValue(), "An unfinished reply");

    // 7. Load earlier prepends without moving what is in view.
    const load = page.getByRole("button", {
      name: "Load earlier",
      exact: true,
    });
    await load.scrollIntoViewIfNeeded();
    const firstShown = () =>
      log.locator(".conv-entry").evaluateAll((entries) => {
        const e = entries.find((x) => x.getBoundingClientRect().bottom > 120);
        return e
          ? {
              id: e.getAttribute("data-record-id"),
              top: e.getBoundingClientRect().top,
            }
          : null;
      });
    const shown = await firstShown();
    assert.ok(shown?.id);
    const entries = await log.locator(".conv-entry").count();
    await load.evaluate((button) => (button as HTMLButtonElement).click());
    await log
      .getByText("Earlier note 0", { exact: true })
      .waitFor({ state: "attached" });
    assert.ok((await log.locator(".conv-entry").count()) > entries);
    const held = await log
      .locator(`.conv-entry[data-record-id="${shown.id}"]`)
      .evaluate((e) => e.getBoundingClientRect().top);
    assert.ok(Math.abs(held - shown.top) <= 2, "visible entry held");

    // 8. Search targets still reveal their inspector cards: a closed card opens, even on a phone.
    await page.goto(`${web.origin}/tasks/${s.taskId}?section=brief`);
    await page.locator("#brief > details[open]").waitFor();
    assert.equal(
      await page.getByRole("heading", { name: "Issue brief" }).isVisible(),
      true,
    );
    await page.goto(
      `${web.origin}/tasks/${s.taskId}?section=review&result=${s.result.resultId}`,
    );
    const latest = page
      .locator("#review")
      .getByText("Keyboard support ready", { exact: true });
    await latest.waitFor();
    assert.equal(await latest.isVisible(), true);
    await page.goto(`${web.origin}/tasks/${s.taskId}?section=context`);
    await page.locator("#context > details[open]").waitFor();
    assert.equal(await page.locator("#context h3").isVisible(), true);
  });
}

const inView = (target: Locator) =>
  target.evaluate((e) => {
    const r = e.getBoundingClientRect();
    return r.bottom > 0 && r.top < innerHeight;
  });
/** Records each scroll to an element and when each conversation record first rendered. */
function trackLanding() {
  const landing = {
    scrolls: [] as unknown[],
    seen: {} as Record<string, number>,
  };
  Object.assign(window, { __landing: landing });
  const stamp = (e: Element) => ({
    t: Math.round(performance.now()),
    id: e.id,
    recordId: e.closest("[data-record-id]")?.getAttribute("data-record-id"),
    scrollY: Math.round(scrollY),
  });
  const scroll = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function (...args) {
    landing.scrolls.push(stamp(this));
    return scroll.apply(this, args);
  };
  new MutationObserver(() => {
    for (const e of document.querySelectorAll("[data-record-id]")) {
      const id = e.getAttribute("data-record-id") ?? "";
      landing.seen[id] ??= Math.round(performance.now());
    }
  }).observe(document, { childList: true, subtree: true });
}
/** Waits for a link's scroll to settle on its target; a miss reports what the scroll found. */
async function landsOn(
  j: BrowserJourney,
  page: Page,
  target: Locator,
  label: string,
) {
  for (let i = 0; i < 50 && !(await inView(target)); i++)
    await page.waitForTimeout(100);
  if (await inView(target)) return;
  const diagnostic = await page.evaluate(() => ({
    viewport: { height: innerHeight, width: innerWidth },
    scrollY,
    expanded: [
      ...document.querySelectorAll("[data-record-id^='delegation:']"),
    ].map((e) => [
      e.getAttribute("data-record-id"),
      e.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded"),
    ]),
    landing: (window as unknown as { __landing?: unknown }).__landing,
  }));
  const rect = await target
    .evaluate((e) => e.getBoundingClientRect().toJSON())
    .catch(() => null);
  await j.capture(page, "link-not-landed");
  assert.fail(`${label}: ${JSON.stringify({ rect, ...diagnostic })}`);
}
async function openFixture(
  j: BrowserJourney,
  filler = earlier,
  viewport: typeof desktop = desktop,
) {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const s = await seed(f, filler);
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({ viewport });
  j.observe(page);
  page.setDefaultTimeout(5000);
  await stubReadiness(page);
  await page.addInitScript(trackLanding);
  return { f, s, web, page };
}

test("the conversation and the composer heading are readable on first load when the header fills the first screen", async (_t, j) => {
  const { s, web, page } = await openFixture(j, earlier, {
    width: 1280,
    height: 800,
  });
  await signIn(page, web, `/tasks/${s.taskId}`);
  await page.getByRole("log", { name: "Item conversation" }).waitFor();
  for (const name of ["Conversation", "Reply"]) {
    const heading = page.getByRole("heading", { name, exact: true });
    await heading.scrollIntoViewIfNeeded();
    const uncovered = await heading.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const hit = document.elementFromPoint(box.x + 4, box.y + box.height / 2);
      return hit === element || element.contains(hit);
    });
    assert.equal(uncovered, true, `${name} heading is not covered`);
  }
  assert.equal(await page.title(), "Item · cab");
});

for (const destination of ["reply", "request"] as const)
  test(`an opening timeline failure still aligns the explicit ${destination} without a poll`, async (_t, j) => {
    const { f, s, web, page } = await openFixture(j);
    const question = f.service.coordinationView().readTask(s.taskId)
      .questions[0]!;
    const targetId = destination === "reply" ? "reply" : question.interactionId;
    const link =
      destination === "reply" ? "?section=reply" : `?request=${targetId}`;
    let rejectTimeline!: () => void;
    const delayed = new Promise<void>((resolve) => {
      rejectTimeline = resolve;
    });
    j.cleanup(async () => rejectTimeline(), "release opening timeline");
    await page.route("**/api/operator/tasks/*/timeline?*", async (route) => {
      await delayed;
      await route.abort();
    });
    let taskReads = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === `/api/operator/tasks/${s.taskId}`)
        taskReads++;
    });
    await signIn(page, web, `/tasks/${s.taskId}${link}`);
    await page
      .getByRole("heading", { name: "Command menu", level: 1 })
      .waitFor();
    if (destination === "request")
      await page.getByRole("radio", { name: /^Team owners/ }).waitFor();
    const readsBeforeFailure = taskReads;
    await page.evaluate(() => {
      scrollTo(0, 0);
      (
        window as unknown as { __landing: { scrolls: unknown[] } }
      ).__landing.scrolls = [];
    });
    rejectTimeline();
    await page.waitForFunction(
      (id) =>
        (
          window as unknown as {
            __landing: { scrolls: Array<{ id: string; recordId: string }> };
          }
        ).__landing.scrolls.some((s) => s.id === id || s.recordId === id),
      targetId,
      { timeout: 3000 },
    );
    const target =
      destination === "reply"
        ? page.locator("#reply")
        : page.getByRole("region", { name: "Exact question response" });
    assert.equal(await inView(target), true);
    assert.equal(
      taskReads,
      readsBeforeFailure,
      "alignment did not wait for another task read",
    );
  });

test("every former History link lands at its place in the conversation", async (_t, j) => {
  const { f, s, web, page } = await openFixture(j);
  await signIn(page, web, `/tasks/${s.taskId}`);
  const log = page.getByRole("log", { name: "Item conversation" });
  await log.getByText("Second: all steps ran.").waitFor();
  const question = f.service.coordinationView().readTask(s.taskId).questions[0];
  assert.ok(question);
  const delegation = (id: string) =>
    log.locator(`[data-record-id="delegation:${id}"]`);
  const open = async (id: string) =>
    assert.equal(
      await delegation(id)
        .getByRole("button", { expanded: true })
        .first()
        .count(),
      1,
      `delegation ${id} is expanded`,
    );
  const reads: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/timeline?")) reads.push(request.url());
  });

  // The conversation's newest entry, however the former History link was written.
  for (const link of ["#history", "?section=history", "#conversation"]) {
    await page.goto(`${web.origin}/tasks/${s.taskId}${link}`);
    await log.getByText("Second: all steps ran.").waitFor();
    for (let i = 0; i < 50 && !(await atBottom(page)); i++)
      await page.waitForTimeout(100);
    assert.equal(await atBottom(page), true, link);
    assert.equal(await page.getByRole("tab", { name: "History" }).count(), 0);
  }

  // Captured context sits in the inspector.
  await page.goto(`${web.origin}/tasks/${s.taskId}?section=context`);
  await page.locator("#context > details[open]").waitFor();

  // An assignment opens its delegation, and those above it.
  for (const link of [
    `?assignment=${s.worker}`,
    `?assignment=${s.worker}#history`,
  ]) {
    await page.goto(`${web.origin}/tasks/${s.taskId}${link}`);
    await landsOn(j, page, delegation(s.worker), link);
    await open(s.worker);
  }
  await page.goto(`${web.origin}/tasks/${s.taskId}?assignment=${s.nested}`);
  await landsOn(j, page, delegation(s.nested), "a nested delegation");
  await open(s.worker);
  await open(s.nested);

  // The lead's own place is the conversation.
  await page.goto(
    `${web.origin}/tasks/${s.taskId}?assignment=${s.assignmentId}`,
  );
  await landsOn(j, page, page.locator("#conversation-heading"), "the lead");

  // A request is reached in the conversation when the link names it.
  await page.goto(
    `${web.origin}/tasks/${s.taskId}?request=${question.interactionId}#history`,
  );
  await landsOn(
    j,
    page,
    log.locator(`[data-interaction-id="${question.interactionId}"]`),
    "a request in the conversation",
  );

  // An assignment older than the loaded window: earlier pages are read until it is found.
  reads.length = 0;
  await page.goto(`${web.origin}/tasks/${s.taskId}?assignment=${s.elder}`);
  await landsOn(
    j,
    page,
    delegation(s.elder),
    "an assignment older than the window",
  );
  await open(s.elder);
  await log.getByText("Elder note from before.").waitFor();
  assert.ok(
    reads.some((url) => url.includes("before=")),
    "read an earlier page",
  );
  assert.equal(await page.getByText("is older than the part").count(), 0);

  // An open assignment whose entries are all on an older page has a placeholder at first;
  // the link still reads the earlier page rather than stopping there.
  f.seedPersistedState((db) =>
    db
      .prepare("UPDATE domain_assignments SET state='pending' WHERE id=?")
      .run(s.elder),
  );
  reads.length = 0;
  await page.goto(`${web.origin}/tasks/${s.taskId}?assignment=${s.elder}`);
  await log.getByText("Elder note from before.").waitFor();
  await landsOn(
    j,
    page,
    delegation(s.elder),
    "an open assignment older than the window",
  );
  assert.ok(
    reads.some((url) => url.includes("before=")),
    "read an earlier page",
  );
});

test("a link to a nested delegation lands even when the frame callback runs before the render", async (_t, j) => {
  const { s, web, page } = await openFixture(j);
  // The frame callback now runs before React's scheduled render, as it can on a loaded machine.
  await page.addInitScript(() => {
    window.requestAnimationFrame = (callback) => {
      queueMicrotask(() => callback(performance.now()));
      return 0;
    };
  });
  await signIn(page, web, `/tasks/${s.taskId}`);
  const log = page.getByRole("log", { name: "Item conversation" });
  await log.getByText("Second: all steps ran.").waitFor();
  await page.goto(`${web.origin}/tasks/${s.taskId}?assignment=${s.nested}`);
  const delegation = (id: string) =>
    log.locator(`[data-record-id="delegation:${id}"]`);
  await landsOn(j, page, delegation(s.nested), "a nested delegation");
  for (const id of [s.worker, s.nested])
    assert.equal(
      await delegation(id)
        .getByRole("button", { expanded: true })
        .first()
        .count(),
      1,
      `delegation ${id} is expanded`,
    );
});

test("a link to a record beyond the ten-page bound stops at the conversation's top with Load earlier", async (_t, j) => {
  // 560 older notes put the elder delegation 11 pages below the newest.
  const { s, web, page } = await openFixture(j, 560);
  await signIn(page, web, `/tasks/${s.taskId}`);
  const log = page.getByRole("log", { name: "Item conversation" });
  await log.getByText("Second: all steps ran.").waitFor();
  const earlierReads: string[] = [];
  page.on("request", (request) => {
    if (
      request.url().includes("/timeline?") &&
      request.url().includes("before=")
    )
      earlierReads.push(request.url());
  });
  await page.goto(`${web.origin}/tasks/${s.taskId}?assignment=${s.elder}`);
  const notice = page
    .getByRole("status")
    .filter({ hasText: "is older than the part" });
  await notice.waitFor();
  assert.match(
    (await notice.textContent()) ?? "",
    /^The conversation of .* is older than the part of the conversation loaded so far\.$/,
  );
  await landsOn(
    j,
    page,
    page.locator("#conversation-heading"),
    "the conversation's top",
  );
  assert.equal(earlierReads.length, 10, "ten earlier pages at most");
  await page
    .getByRole("button", { name: "Load earlier", exact: true })
    .waitFor();
  assert.equal(
    await log.locator(`[data-record-id="delegation:${s.elder}"]`).count(),
    0,
  );
  // Load earlier carries on, and the delegation appears once its page does.
  await page.getByRole("button", { name: "Load earlier", exact: true }).click();
  await log.locator(`[data-record-id="delegation:${s.elder}"]`).waitFor();
  assert.equal(
    await notice.count(),
    0,
    "the notice goes once the record is loaded",
  );
});

test("a delegate is replied to from its sub-conversation header through the shared composer, and an unconfirmed send keeps its draft and key", async (_t, j) => {
  const { f, s, web, page } = await openFixture(j);
  const sent: Array<{
    type: string;
    key: string;
    body?: string;
    recipients?: { assignmentId: string }[];
    raw: string;
  }> = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/operator/commands"
    )
      sent.push({ ...request.postDataJSON(), raw: request.postData() ?? "" });
  });
  const reads: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/operator/operations?"))
      reads.push(`${sent.length}`);
  });
  await signIn(page, web, `/tasks/${s.taskId}`);
  const log = page.getByRole("log", { name: "Item conversation" });
  await log.getByText("Second: all steps ran.").waitFor();
  // The older direct form is gone: Reply is the only entry, and it never holds a second composer.
  const waiter = log.locator(`[data-record-id="delegation:${s.waiter}"]`);
  await waiter.getByRole("button").first().click();
  assert.equal(await waiter.locator("form.assignment-message").count(), 0);
  await waiter.getByRole("button", { name: /^Reply to / }).click();
  // Reply selects exactly that assignment, replacing the default lead.
  const box = page.getByLabel("Reply", { exact: true });
  assert.equal(await page.locator(".recipient-chip").count(), 1);
  assert.equal(
    await page
      .locator(`.recipient-chip[data-assignment-id="${s.waiter}"]`)
      .count(),
    1,
  );
  assert.equal(await box.evaluate((e) => e === document.activeElement), true);
  const send = page.getByRole("button", { name: "Send comment" });

  // The reply never reaches the service: the draft stays, and the check reads the receipt first.
  await page.route("**/api/operator/commands", (route) => route.abort());
  await box.fill("Also cover toolbar launch.");
  await send.click();
  await page.getByRole("button", { name: "Check whether it saved" }).waitFor();
  assert.equal(await box.inputValue(), "Also cover toolbar launch.");
  assert.equal(sent.length, 1);
  await page.unroute("**/api/operator/commands");
  await page.getByRole("button", { name: "Check whether it saved" }).click();
  await page.getByText(/^Comment sent to /).waitFor();
  assert.equal(sent.length, 2);
  assert.equal(sent[1]?.raw, sent[0]?.raw, "same key and body");
  assert.deepEqual(reads, ["1"], "the receipt is read before the retry");
  assert.equal(sent[0]?.type, "task.comment.send");
  assert.deepEqual(
    sent[0]?.recipients?.map((r) => r.assignmentId),
    [s.waiter],
  );
  const view = f.service.coordinationView().readTask(s.taskId);
  assert.equal(
    view.messages.filter(
      (m) => m.recipientAssignmentId === s.waiter && m.sharedCommentId,
    ).length,
    1,
    "one comment, one delivery",
  );
  assert.equal(view.comments.length, 1);
  assert.equal(await box.inputValue(), "");
  // The conversation shows the comment once, at the task root, not inside the delegation.
  // The notice comes from the receipt; the timeline shows the comment after its own re-read.
  await log.getByText("Also cover toolbar launch.").waitFor();
  assert.equal(await log.getByText("Also cover toolbar launch.").count(), 1);
  assert.equal(await waiter.getByText("Also cover toolbar launch.").count(), 0);
});

for (const colorScheme of ["light", "dark"] as const)
  test(`tool durations, targets and changed paths are legible in the ${colorScheme} theme`, async (_t, j) => {
    const f = await j.start("fixture.create", () =>
      createOperatorFixture(undefined, undefined, j.fixtureOptions),
    );
    let browser: Browser | undefined;
    j.cleanup(
      (primary) => f.close(browser, primary),
      "fixture.close",
      () => f.lifecycle.steps,
    );
    const s = await seed(f, 2);
    const web = await j.start("fixture.web", () => f.startWeb());
    browser = await j.start("browser.launch", () => chromium.launch());
    const page = await browser.newPage({ viewport: desktop, colorScheme });
    j.observe(page);
    page.setDefaultTimeout(5000);
    await stubReadiness(page);
    await signIn(page, web, `/tasks/${s.taskId}`);
    const log = page.getByRole("log", { name: "Item conversation" });
    await log.getByText("Second: all steps ran.").waitFor();
    await log
      .getByRole("button", { name: "Ran 3 commands · 1 failed · 4s" })
      .click();
    for (const locator of [
      log.getByRole("button", { name: /Ran 3 commands/ }),
      log.locator(".conv-commands li", { hasText: "exit 1 · 1s" }).first(),
      log.locator(".conv-paths code").first(),
      log.getByText("Tool · Read · src/menu.ts"),
    ]) {
      await locator.waitFor();
      const { color, background } = await locator.evaluate((element) => {
        let node: Element | null = element;
        let background = "rgba(0, 0, 0, 0)";
        while (node) {
          background = getComputedStyle(node).backgroundColor;
          if (background !== "rgba(0, 0, 0, 0)") break;
          node = node.parentElement;
        }
        return { color: getComputedStyle(element).color, background };
      });
      assert.notEqual(color, background, `${colorScheme} text is distinct`);
    }
  });

for (const colorScheme of ["light", "dark"] as const)
  test(`the lead's plan card appears only with a plan, works from the keyboard and a plan line shows the current plan (${colorScheme})`, async (_t, j) => {
    const f = await j.start("fixture.create", () =>
      createOperatorFixture(undefined, undefined, j.fixtureOptions),
    );
    let browser: Browser | undefined;
    j.cleanup(
      (primary) => f.close(browser, primary),
      "fixture.close",
      () => f.lifecycle.steps,
    );
    const started = await startOwnWork(f, "Plan card", "Atlas");
    await finishOwnWork(f, started);
    const { a } = started;
    const web = await j.start("fixture.web", () => f.startWeb());
    browser = await j.start("browser.launch", () => chromium.launch());
    const page = await browser.newPage({ viewport: desktop, colorScheme });
    j.observe(page);
    page.setDefaultTimeout(5000);
    await stubReadiness(page);
    await signIn(page, web, `/tasks/${a.taskId}`);
    await page.getByRole("log", { name: "Item conversation" }).waitFor();
    const heading = page.getByRole("heading", { name: "Agent's plan" });
    assert.equal(await heading.count(), 0, "no card without a plan");

    f.seedPersistedState((db) => {
      db.exec("PRAGMA foreign_keys = OFF");
      const plan = normalizePlan([
        { text: "Read the menu code", status: "completed" },
        { text: "Add keyboard support", status: "in_progress" },
        { text: "Write the tests", status: "pending" },
      ]);
      assert.ok(plan);
      new ConversationHistoryStore(db).recordPlan(
        {
          workId: "work-plan-lead",
          taskId: a.taskId,
          assignmentId: a.assignmentId,
          assignmentVersion: 1,
          instructionsRevision: 1,
          profileRevision: 1,
          conversationRevision: 1,
          workRevision: 1,
          threadId: "thread-plan",
          turnId: "turn-plan",
        },
        plan,
        [],
      );
    });
    await refresh(page);
    await heading.waitFor();
    const card = page.locator("section.plan-card");
    assert.match(
      (await card.textContent()) ?? "",
      /working plan, not a requirement or the brief/,
    );
    const reply = page.getByRole("heading", { name: "Reply", exact: true });
    const [cardBox, replyBox] = await Promise.all([
      card.boundingBox(),
      reply.boundingBox(),
    ]);
    assert.ok(cardBox && replyBox && cardBox.y < replyBox.y, "above Reply");
    const steps = card.locator(".plan-steps li");
    assert.deepEqual(
      (await steps.allTextContents()).map((t) => t.replace(/\s+/g, " ")),
      [
        "✓ DoneRead the menu code",
        "◐ In progressAdd keyboard support",
        "○ PendingWrite the tests",
      ],
    );
    // Step text is legible against the card in this theme.
    const contrast = await steps.first().evaluate((li) => {
      const card = li.closest("section") as HTMLElement;
      return [
        getComputedStyle(li).color,
        getComputedStyle(card).backgroundColor,
      ];
    });
    assert.notEqual(contrast[0], contrast[1]);

    // Keyboard: Tab reaches the toggle; Enter collapses, Space expands.
    const toggle = card.getByRole("button", {
      name: "Agent's plan · 1/3 done",
    });
    await card.locator(".metadata").evaluate((e) => {
      e.setAttribute("tabindex", "-1");
      (e as HTMLElement).focus();
    });
    await page.keyboard.press("Tab");
    assert.equal(
      await toggle.evaluate((e) => e === document.activeElement),
      true,
    );
    await page.keyboard.press("Enter");
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    assert.equal(await steps.count(), 0);
    await page.keyboard.press("Space");
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    assert.equal(await steps.count(), 3);

    // The conversation's plan line reveals the current plan.
    const line = page
      .getByRole("log", { name: "Item conversation" })
      .getByRole("button", { name: "Plan updated · 1/3 done" });
    await line.click();
    assert.equal(await line.getAttribute("aria-expanded"), "true");
    const current = page.locator(".plan-current");
    assert.match((await current.textContent()) ?? "", /^Current plan of /);
    assert.equal(await current.locator(".plan-steps li").count(), 3);
  });

async function openWith<S extends { taskId: string }>(
  j: BrowserJourney,
  contextOptions: Parameters<Browser["newContext"]>[0],
  prepare: (f: Fixture) => Promise<S>,
  {
    engine = "chromium",
    initScript,
  }: { engine?: "chromium" | "webkit"; initScript?: () => void } = {},
) {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const s = await prepare(f);
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () =>
    (engine === "webkit" ? webkit : chromium).launch(),
  );
  const context = await browser.newContext({
    viewport: desktop,
    ...contextOptions,
  });
  // WebKit does not grant clipboard-read; no WebKit case here uses the clipboard.
  if (engine === "chromium")
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: web.origin,
    });
  if (initScript) await context.addInitScript(initScript);
  const page = await context.newPage();
  j.observe(page);
  page.setDefaultTimeout(5000);
  await stubReadiness(page);
  await signIn(page, web, `/tasks/${s.taskId}`);
  const log = page.getByRole("log", { name: "Item conversation" });
  return { f, s, web, page, log };
}

/** Chromium without native scroll anchoring, as WebKit is: the page's check and the CSS both say so. */
function withoutNativeAnchoring() {
  const supports = CSS.supports.bind(CSS) as (...args: string[]) => boolean;
  CSS.supports = ((...args: string[]) =>
    args[0]?.includes("overflow-anchor")
      ? false
      : supports(...args)) as typeof CSS.supports;
  document.addEventListener("DOMContentLoaded", () => {
    const style = document.createElement("style");
    style.textContent = "* { overflow-anchor: none !important }";
    document.head.append(style);
  });
}

/**
 * The operator scrolls between the read's capture of the reading position and its commit;
 * the "Refreshing" notice the read shows above the conversation must not move the entry either.
 */
async function scrollKeptAcrossRead(
  j: BrowserJourney,
  variant: "native" | "emulated" | "webkit",
) {
  const { page, log } = await openWith(
    j,
    {},
    (f) => seed(f),
    variant === "webkit"
      ? { engine: "webkit" }
      : variant === "emulated"
        ? { initScript: withoutNativeAnchoring }
        : {},
  );
  await log.getByText("Second: all steps ran.").waitFor();
  // The page opens at the latest entry; scroll away only once it has landed there.
  await reachesBottom(page, j, "opens at the latest");
  // An entry in the middle of the view, with room to scroll on either side.
  const id = await page.evaluate(() => {
    scrollTo(0, (document.documentElement.scrollHeight - innerHeight) / 2);
    return [...document.querySelectorAll<HTMLElement>(".conv-entry")].find(
      (e) => e.getBoundingClientRect().top > innerHeight / 3,
    )?.dataset.recordId;
  });
  assert.ok(id);
  // The read captures the reading position through history.replaceState; the operator
  // scrolls once, before the read commits.
  await page.evaluate((id) => {
    const w = window as typeof window & { scrolled?: object[] };
    const replace = history.replaceState;
    w.scrolled = [];
    history.replaceState = (...args) => {
      history.replaceState = replace;
      replace.apply(history, args);
      queueMicrotask(() => {
        scrollBy(0, 240);
        const entry = document.querySelector(
          `.conv-entry[data-record-id="${id}"]`,
        );
        w.scrolled?.push({ scrollY, top: entry?.getBoundingClientRect().top });
      });
    };
  }, id);
  const reread = page.waitForResponse((r) =>
    new URL(r.url()).pathname.endsWith("/timeline"),
  );
  await refresh(page);
  await reread;
  const landed = await page.evaluate(
    (id) =>
      new Promise((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() =>
            resolve({
              cssSupports: CSS.supports("overflow-anchor", "auto"),
              scrolled: (window as typeof window & { scrolled?: object[] })
                .scrolled,
              after: {
                scrollY,
                top: document
                  .querySelector(`.conv-entry[data-record-id="${id}"]`)
                  ?.getBoundingClientRect().top,
              },
            }),
          ),
        ),
      ),
    id,
  );
  const { cssSupports, scrolled, after } = landed as {
    cssSupports: boolean;
    scrolled: Array<{ scrollY: number; top: number }>;
    after: { scrollY: number; top: number };
  };
  assert.equal(scrolled.length, 1, JSON.stringify(landed));
  if (variant === "emulated")
    assert.equal(cssSupports, false, JSON.stringify(landed));
  const kept =
    Math.abs(after.scrollY - scrolled[0]!.scrollY) <= 2 &&
    Math.abs(after.top - scrolled[0]!.top) <= 2;
  if (!kept) await j.capture(page, "scroll-undone", false);
  assert.ok(kept, `scroll kept: ${JSON.stringify(landed)}`);
}

const scrollKept =
  "a scroll made while a task read is in flight is kept when the read lands";
test(scrollKept, (_t, j) => scrollKeptAcrossRead(j, "native"));
test(`${scrollKept} without native scroll anchoring`, (_t, j) =>
  scrollKeptAcrossRead(j, "emulated"));
test(`${scrollKept} in WebKit`, { browserEngine: "webkit" }, (_t, j) =>
  scrollKeptAcrossRead(j, "webkit"),
);

const turn = (log: Locator, text: string) =>
  log.locator("article.conv-agent", { hasText: text });
const opacity = (trigger: Locator) =>
  trigger.evaluate((e) => getComputedStyle(e).opacity);
const menu = (entry: Locator) => entry.getByLabel(/^Actions for /);

test("the message menu shows on the latest turn, is revealed on focus for earlier ones, and works by keyboard", async (_t, j) => {
  const { page, log } = await openWith(j, {}, (f) => seed(f, 2));
  await log.getByText("Second: all steps ran.").waitFor();
  const first = turn(log, "First:");
  const trigger = menu(first);
  assert.equal(await opacity(menu(turn(log, "Second: all steps ran."))), "1");
  assert.equal(await opacity(trigger), "0");
  await trigger.focus();
  assert.equal(await opacity(trigger), "1");
  await page.mouse.move(0, 0);
  await trigger.evaluate((e) => (e as HTMLElement).blur());
  await first.hover();
  assert.equal(await opacity(trigger), "1");
  await page.mouse.move(0, 0);

  // Keyboard: open the menu, copy the Markdown source, show the raw text, then Escape back.
  const source =
    "First: **bold** and a [link](https://example.com/docs) <script>window.pwned = 1</script>\n\n- item one";
  await trigger.focus();
  await page.keyboard.press("Enter");
  const copy = first.getByRole("button", { name: /^Copy / });
  await copy.waitFor();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  assert.match(
    await page.evaluate(() => document.activeElement?.textContent ?? ""),
    /^Copy/,
  );
  await page.keyboard.press("Enter");
  await first.getByRole("button", { name: /^Copied / }).waitFor();
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    source,
  );
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  await first.locator("pre.conv-raw").waitFor();
  assert.equal(await opacity(trigger), "1", "an open menu stays visible");
  await page.keyboard.press("Escape");
  assert.equal(
    await first
      .locator("details.conv-menu")
      .evaluate((e) => (e as HTMLDetailsElement).open),
    false,
  );
  assert.equal(
    await trigger.evaluate((e) => e === document.activeElement),
    true,
    "Escape returns focus to the trigger",
  );
  // Operator turns carry no menu.
  assert.equal(await log.locator(".conv-operator .conv-menu").count(), 0);
});

test("the message menu and a full brief are reachable by touch", async (_t, j) => {
  const { page, log } = await openWith(
    j,
    { viewport: phone, hasTouch: true, isMobile: true },
    (f) => seed(f, 2),
  );
  await log.getByText("Second: all steps ran.").waitFor();
  assert.equal(
    await page.evaluate(
      () =>
        matchMedia("(hover: none)").matches ||
        matchMedia("(pointer: coarse)").matches,
    ),
    true,
  );
  const first = turn(log, "First:");
  assert.equal(await opacity(menu(first)), "1");
  await menu(first).tap();
  await first.getByRole("button", { name: /^Raw text / }).tap();
  await first.locator("pre.conv-raw").waitFor();
  const fullBrief = log.getByRole("button", { name: /^Full brief/ }).first();
  await fullBrief.tap();
  assert.equal(await fullBrief.getAttribute("aria-expanded"), "true");
  await log.getByText(/at commit 0123abcd/).waitFor();
});

test("same-agent delegations whose brief lines match show their short IDs", async (_t, j) => {
  const twin = randomUUID();
  const { s, log } = await openWith(j, {}, async (f) => {
    const s = await seed(f, 2);
    f.service.domain().execute({
      type: "assignment.create",
      actor: "operator",
      key: randomUUID(),
      projectId: s.projectId,
      taskId: s.taskId,
      assignmentId: twin,
      profileId: s.profileId,
      brief: "Cover toolbar launch",
      resultDestination: "requester",
      requesterAssignmentId: s.assignmentId,
    });
    f.seedPersistedState((db) =>
      db
        .prepare(
          "INSERT INTO coordination_delegations(assignmentId, delegatedAt) VALUES (?, ?)",
        )
        .run(twin, t0 + 8200),
    );
    return s;
  });
  await log.getByText("Second: all steps ran.").waitFor();
  for (const [id, other] of [
    [s.waiter, twin],
    [twin, s.waiter],
  ] as const) {
    const card = log.locator(`[data-record-id="delegation:${id}"]`);
    const head = (await card.getByRole("button").first().textContent()) ?? "";
    assert.match(head, new RegExp(id.slice(0, 8)), "its own short ID is shown");
    assert.doesNotMatch(head, new RegExp(other.slice(0, 8)));
    assert.match(
      (await card.getAttribute("aria-label")) ?? "",
      new RegExp(`Cover toolbar launch · ${id.slice(0, 8)}$`),
    );
  }
  // A card whose brief line is unique shows no ID.
  assert.doesNotMatch(
    (await log
      .locator(`[data-record-id="delegation:${s.worker}"]`)
      .getByRole("button")
      .first()
      .textContent()) ?? "",
    new RegExp(s.worker.slice(0, 8)),
  );
});

/** One unfinished tool row on the running lead's stream. */
async function startWorking(f: Fixture) {
  const started = await startOwnWork(f, "Status line", "Atlas");
  markLeadStarted(f, started.a.assignmentId);
  return started.a;
}
function tool(
  f: Fixture,
  a: Awaited<ReturnType<typeof startWorking>>,
  itemId: string,
  name: string,
  status: "inProgress" | "completed",
  payload: object,
) {
  f.seedPersistedState((db) => {
    db.exec("PRAGMA foreign_keys = OFF");
    const diagnostics = new ExecutionDiagnosticsStore(db, { now: Date.now });
    const workId = "work-status-lead";
    if (name.startsWith("commandExecution") && status === "inProgress")
      diagnostics.begin({
        workId,
        taskId: a.taskId,
        projectId: a.projectId,
        assignmentId: a.assignmentId,
        assignmentVersion: 1,
        instructionsRevision: 1,
        profileRevision: 1,
        conversationRevision: 1,
        harness: "codex",
        mode: "enhanced",
        eventSource: "supported",
      });
    diagnostics.record(
      workId,
      "runtime",
      name,
      "info",
      itemId,
      {
        itemId,
        phase: status === "completed" ? "completed" : "started",
        status,
        ...payload,
      },
      [],
    );
  });
}

for (const colorScheme of ["light", "dark"] as const)
  test(`the working status line follows the running assignment's newest tool and clears on completion (${colorScheme})`, async (_t, j) => {
    const { f, s, page, log } = await openWith(
      j,
      { colorScheme },
      async (f) => {
        const a = await startWorking(f);
        tool(f, a, "cmd-live", "commandExecution/started", "inProgress", {
          itemType: "commandExecution",
          command: "npm test",
        });
        return a;
      },
    );
    const status = log.locator("xpath=..").locator(".conv-working");
    await status.waitFor();
    assert.equal(await status.innerText(), "Running npm test");
    assert.equal(await status.getAttribute("role"), "status");
    assert.equal(await status.getAttribute("aria-live"), "polite");
    assert.equal(await log.locator(".conv-working").count(), 0);
    assert.notEqual(
      await status.evaluate((e) => getComputedStyle(e).animationName),
      "none",
    );
    const shimmer = await page.evaluate(() =>
      getComputedStyle(document.documentElement)
        .getPropertyValue("--shimmer")
        .trim()
        .toLowerCase(),
    );
    assert.equal(shimmer, colorScheme === "dark" ? "#f4f4f5" : "#18181b");

    tool(f, s, "fc-live", "fileChange/started", "inProgress", {
      itemType: "fileChange",
      paths: ["src/app.ts"],
    });
    await refresh(page);
    await page
      .locator(".conv-working", { hasText: "Editing src/app.ts" })
      .waitFor({ timeout: 8000 });

    f.seedPersistedState((db) =>
      db
        .prepare("UPDATE domain_assignments SET state='completed' WHERE id=?")
        .run(s.assignmentId),
    );
    await refresh(page);
    await status.waitFor({ state: "detached" });
    assert.equal(await page.getByText("writing…").count(), 0);
  });

test("the working status line is static under reduced motion", async (_t, j) => {
  const { page } = await openWith(j, { reducedMotion: "reduce" }, async (f) => {
    const a = await startWorking(f);
    tool(f, a, "cmd-live", "commandExecution/started", "inProgress", {
      itemType: "commandExecution",
      command: "npm test",
    });
    return a;
  });
  const status = page.locator(".conv-working");
  await status.waitFor();
  const style = await status.evaluate((e) => {
    const c = getComputedStyle(e);
    return { name: c.animationName, image: c.backgroundImage };
  });
  assert.deepEqual(style, { name: "none", image: "none" });
});

const evidenceViewports = [
  { width: 1366, height: 850 },
  { width: 390, height: 844 },
  { width: 1024, height: 768 },
  { width: 390, height: 480 },
];

async function assertConversationViewport(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForFunction(() => {
    const end = document
      .getElementById("conversation-end")
      ?.getBoundingClientRect();
    const reply = document.getElementById("reply")?.getBoundingClientRect();
    const log = document
      .querySelector(".conversation-log")
      ?.getBoundingClientRect();
    return (
      end &&
      reply &&
      log &&
      end.bottom <= reply.top &&
      end.bottom > 0 &&
      reply.top > 0 &&
      reply.bottom <= innerHeight + 1 &&
      log.top < reply.top
    );
  });
  const bounds = await page.evaluate(() => {
    const reply = document.getElementById("reply")!.getBoundingClientRect();
    const inspector = document
      .querySelector(".task-inspector")!
      .getBoundingClientRect();
    const columns = document
      .querySelector(".task-columns")!
      .getBoundingClientRect();
    const last = document
      .querySelector(".conversation-log > :last-child")!
      .getBoundingClientRect();
    return {
      reply: { left: reply.left, right: reply.right, top: reply.top },
      columns: {
        left: columns.left,
        right: columns.right,
        bottom: columns.bottom,
      },
      inspectorTop: inspector.top,
      latestBottom: last.bottom,
    };
  });
  assert.ok(
    bounds.latestBottom > 0 && bounds.latestBottom <= bounds.reply.top,
    "the newest conversation entry is visible above Reply",
  );
  assert.ok(
    bounds.reply.left >= bounds.columns.left &&
      bounds.reply.right <= bounds.columns.right,
    "Reply stays within the conversation column",
  );
  if (page.viewportSize()!.width < 1024)
    assert.ok(
      bounds.inspectorTop >= bounds.columns.bottom,
      "Latest result and Details follow the conversation",
    );
}

async function assertReplyUsable(page: Page) {
  const reply = page.locator("#reply");
  const remove = reply.getByRole("button", { name: /^Remove @/ });
  // A phone's docked Reply shows its recipients only once focus is inside it.
  await reply.getByLabel("Reply", { exact: true }).focus();
  // Focus engages the dock from a focusin listener; settle that before acting on its controls.
  await page.waitForFunction(() =>
    document.getElementById("reply")?.hasAttribute("data-engaged"),
  );
  while (await remove.count()) {
    await remove.first().click();
    // Removal returns focus to the trigger on the next frame; settle it before typing.
    await page.waitForFunction(() =>
      document.activeElement?.textContent?.includes("Add recipient"),
    );
  }
  const editor = page.getByLabel("Reply", { exact: true });
  await editor.fill("Viewport reply");
  const typingState = await page.evaluate(() => ({
    documentFocused: document.hasFocus(),
    activeTag: document.activeElement?.tagName,
    activeLabel: document.activeElement?.getAttribute("aria-label"),
    activeId: document.activeElement?.id,
    resource: document.querySelector(".resource-status")?.textContent ?? null,
    viewport: { width: innerWidth, height: innerHeight },
  }));
  await editor.press("End");
  await editor.pressSequentially(" typed with keyboard");
  assert.equal(
    await editor.inputValue(),
    "Viewport reply typed with keyboard",
    JSON.stringify(typingState),
  );
  const send = reply.getByRole("button", { name: "Send comment", exact: true });
  for (
    let i = 0;
    i < 8 && !(await send.evaluate((e) => e === document.activeElement));
    i++
  )
    await page.keyboard.press("Tab");
  assert.equal(
    await send.evaluate((e) => e === document.activeElement),
    true,
    "Send is reachable by keyboard inside the dock",
  );
  assert.equal(
    await send.evaluate((e) => {
      const r = e.getBoundingClientRect();
      return (
        r.top >= 0 &&
        r.bottom <= innerHeight &&
        document
          .elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
          ?.closest("button") === e
      );
    }),
    true,
    "Send is visible and not occluded",
  );
  await page.keyboard.press("Enter");
  await reply
    .getByText("Comment recorded. No assignment was woken.", { exact: true })
    .waitFor();
  assert.equal(await editor.inputValue(), "");
}

test("conversation-first viewport evidence", async (_t, j) => {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const s = await seed(f);
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const pages: Page[] = [];
  for (const viewport of evidenceViewports) {
    const page = await browser.newPage({ viewport });
    j.observe(page);
    await stubReadiness(page);
    await signIn(page, web, `/tasks/${s.taskId}`);
    await page
      .getByRole("log", { name: "Item conversation" })
      .getByText("Second: all steps ran.")
      .waitFor();
    await assertConversationViewport(page);
    await j.capture(
      page,
      `long-task-${viewport.width}-${viewport.height}`,
      false,
    );
    assert.equal(
      await page
        .getByRole("button", { name: "Refresh task", exact: true })
        .count(),
      0,
    );
    assert.equal(
      await page.locator("[data-task-strip] .task-source-chip").count(),
      1,
    );
    pages.push(page);
  }
  // Capture the unchanged fixture at every size before recording usability comments.
  for (const page of pages) {
    await assertReplyUsable(page);
    await page.close();
  }
});

for (const mode of ["running", "ready"] as const)
  test(`conversation-first viewport evidence for a normal ${mode} task`, async (_t, j) => {
    const f = await j.start("fixture.create", () =>
      createOperatorFixture(undefined, undefined, j.fixtureOptions),
    );
    let browser: Browser | undefined;
    j.cleanup(
      (primary) => f.close(browser, primary),
      "fixture.close",
      () => f.lifecycle.steps,
    );
    const started = await startOwnWork(f, "Long conversation", "Viewport");
    const s = started.a;
    markLeadStarted(f, s.assignmentId);
    appendEntry(f, s, "Earlier discussion.\n\n".repeat(100));
    appendEntry(f, s, "Newest viewport marker.");
    if (mode === "ready") {
      const result = await f.runtime.callTool({
        threadId: started.work.threadId!,
        turnId: started.work.turnId!,
        callId: randomUUID(),
        tool: "cab_report_result",
        arguments: { summary: "Ready for review." },
      });
      assert.equal(result.success, true, result.text);
      f.runtime.complete(started.priorTurns + 1);
      await until(() =>
        f.service
          .list()
          .some(
            (w) => w.workId === started.work.workId && w.state === "completed",
          ),
      );
    }
    const web = await j.start("fixture.web", () => f.startWeb());
    browser = await j.start("browser.launch", () => chromium.launch());
    const pages: Page[] = [];
    for (const viewport of evidenceViewports) {
      const page = await browser.newPage({ viewport });
      j.observe(page);
      await stubReadiness(page);
      await signIn(page, web, `/tasks/${s.taskId}`);
      await page
        .getByRole("log", { name: "Item conversation" })
        .getByText("Newest viewport marker.")
        .waitFor();
      assert.equal(
        await page.locator("[data-task-strip] .task-state").innerText(),
        mode === "running" ? "Running" : "Ready",
      );
      assert.equal(
        await page
          .locator(".task-header-actions")
          .getByRole("button", {
            name: "Stop…",
            exact: true,
            includeHidden: true,
          })
          .count(),
        mode === "running" ? 1 : 0,
      );
      await assertConversationViewport(page);
      await j.capture(
        page,
        `${mode}-task-${viewport.width}-${viewport.height}`,
        false,
      );
      pages.push(page);
    }
    for (const page of pages) {
      await assertReplyUsable(page);
      await page.close();
    }
  });

const summaryLiteral =
  "<script>window.summaryExecuted = true</script>\n**literal Markdown** [literal link](https://example.com/summary)\n日本語 😀 " +
  "longword".repeat(90);

/** Real admitted bindings and the production summary writer, confined to this fixture. */
function seedReasoning(
  f: Fixture,
  s: Pick<Awaited<ReturnType<typeof seed>>, "taskId" | "assignmentId">,
) {
  f.seedPersistedState((db) => {
    for (const [index, texts, summary, at] of [
      [
        0,
        ["Reasoned first answer", "Second item of the same turn"],
        summaryLiteral,
        t0 + 1000,
      ],
      [
        1,
        ["Reasoned second answer"],
        "Retained prefix.\n" + "x".repeat(16_000),
        t0 + 1100,
      ],
      [2, [], "Summary without assistant prose", t0 + 1200],
      [3, ["Older reasoning answer"], "OLDER_LOADED_CANARY", t0 - 100_000],
      [4, ["Answer without summary"], undefined, t0 + 1300],
    ] as const) {
      const workId = `summary-fixture-${index}`;
      const intentId = randomUUID();
      const binding = {
        workId,
        taskId: s.taskId,
        assignmentId: s.assignmentId,
        assignmentVersion: 1,
        instructionsRevision: 1,
        profileRevision: 1,
        conversationRevision: 1,
        workRevision: index + 20,
        threadId: "summary-fixture-thread",
        turnId: `summary-fixture-turn-${index}`,
      };
      db.prepare(`INSERT INTO execution_intents(id,workId,prompt,workspace,state,threadId,turnId,accountType,sandbox,approval)
        VALUES (?,?,'fixture',?,'completed',?,?,'chatgpt','workspaceWrite','never')`).run(
        intentId,
        workId,
        f.directory,
        binding.threadId,
        binding.turnId,
      );
      db.prepare(`INSERT INTO task_execution_bindings(workId,taskId,assignmentId,assignmentVersion,instructionsRevision,profileRevision,conversationRevision,harness)
        VALUES (?,?,?,1,1,1,1,'claude')`).run(workId, s.taskId, s.assignmentId);
      db.prepare(
        `INSERT INTO task_work_revisions(workId,assignmentId,conversationRevision,workRevision) VALUES (?,?,1,?)`,
      ).run(workId, s.assignmentId, binding.workRevision);
      db.prepare(
        `INSERT INTO execution_intent_reasoning_summaries(intentId,enabled,captureMode,generation) VALUES (?,1,'enhanced',0)`,
      ).run(intentId);
      const history = new ConversationHistoryStore(db, () => at);
      for (const [i, text] of texts.entries())
        history.record(
          binding,
          {
            kind: "completed",
            threadId: binding.threadId,
            turnId: binding.turnId,
            itemId: `text-${i}`,
            text,
          },
          [],
        );
      history.recordReasoningSummary(binding, intentId, summary, []);
    }
  });
}

// Same sRGB contrast calculation used by the existing operator theme tests.
async function summaryContrast(target: Locator) {
  return target.evaluate((element) => {
    const style = getComputedStyle(element);
    let ancestor: Element | null = element;
    let background = "rgba(0, 0, 0, 0)";
    while (ancestor) {
      background = getComputedStyle(ancestor).backgroundColor;
      if (background !== "rgba(0, 0, 0, 0)") break;
      ancestor = ancestor.parentElement;
    }
    const canvas = document.createElement("canvas").getContext("2d")!;
    const luminance = (color: string) => {
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
      const [r = 0, g = 0, b = 0] = [...canvas.getImageData(0, 0, 1, 1).data]
        .slice(0, 3)
        .map((c) => {
          const v = c / 255;
          return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        });
      return r * 0.2126 + g * 0.7152 + b * 0.0722;
    };
    const ratio = (color: string) => {
      const a = luminance(color),
        b = luminance(background);
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    };
    return {
      text: ratio(style.color),
      focus: ratio(style.getPropertyValue("--focus")),
      ring: style.boxShadow,
      focusVisible: element.matches(":focus-visible"),
    };
  });
}

for (const colorScheme of ["light", "dark"] as const)
  for (const [size, viewport] of [
    ["desktop", { width: 1366, height: 850 }],
    ["phone", phone],
  ] as const)
    test(`reasoning summaries stay plain, independently controlled and readable (${colorScheme}, ${size})`, async (_t, j) => {
      const f = await j.start("fixture.create", () =>
        createOperatorFixture(undefined, undefined, j.fixtureOptions),
      );
      let browser: Browser | undefined;
      j.cleanup(
        (primary) => f.close(browser, primary),
        "fixture.close",
        () => f.lifecycle.steps,
      );
      const started = await startOwnWork(f, "Reasoning summaries", "Atlas");
      await finishOwnWork(f, started);
      const s = started.a;
      seedReasoning(f, s);
      const web = await j.start("fixture.web", () => f.startWeb());
      browser = await j.start("browser.launch", () => chromium.launch());
      const page = await browser.newPage({ viewport, colorScheme });
      j.observe(page);
      page.setDefaultTimeout(5000);
      await stubReadiness(page);
      await signIn(page, web, `/tasks/${s.taskId}`);
      const first = page.locator("article.conv-agent", {
        hasText: "Reasoned first answer",
      });
      const second = page.locator("article.conv-agent", {
        hasText: "Reasoned second answer",
      });
      const toggle = first.getByRole("button", {
        name: "Reasoning summary",
        exact: true,
      });
      await toggle.waitFor();
      const all = page.getByRole("button", {
        name: "Reasoning summary",
        exact: true,
      });
      assert.equal(await all.count(), 4);
      assert.deepEqual(
        await all.evaluateAll((buttons) =>
          buttons.map((b) => b.getAttribute("aria-expanded")),
        ),
        ["false", "false", "false", "false"],
      );
      assert.equal(await page.locator(".conv-reasoning-content").count(), 0);
      assert.equal(
        await page
          .locator("article.conv-agent", {
            hasText: "Second item of the same turn",
          })
          .getByRole("button", { name: "Reasoning summary" })
          .count(),
        0,
      );
      assert.equal(
        await page
          .locator("article.conv-agent", { hasText: "Answer without summary" })
          .getByRole("button", { name: "Reasoning summary" })
          .count(),
        0,
      );
      await first.locator(".conv-reasoning").evaluate((el) => {
        el.setAttribute("tabindex", "-1");
        (el as HTMLElement).focus();
      });
      await page.keyboard.press("Tab");
      assert.equal(
        await toggle.evaluate((el) => el === document.activeElement),
        true,
      );
      const focus = await summaryContrast(toggle);
      assert.equal(focus.focusVisible, true);
      assert.notEqual(focus.ring, "none");
      assert.ok(focus.focus >= 3, JSON.stringify(focus));
      await page.keyboard.press("Enter");
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");
      const prose = first.locator(".conv-reasoning-content .conv-text");
      assert.equal(await prose.textContent(), summaryLiteral);
      assert.equal(await prose.locator("script,a,strong").count(), 0);
      assert.equal(
        await page.evaluate(
          () =>
            (window as unknown as { summaryExecuted?: boolean })
              .summaryExecuted,
        ),
        undefined,
      );
      assert.equal(
        await second
          .getByRole("button", { name: "Reasoning summary" })
          .getAttribute("aria-expanded"),
        "false",
      );
      assert.equal(
        await first
          .getByText(
            "Reasoning summary truncated; only the retained prefix is shown.",
          )
          .count(),
        0,
      );
      assert.ok((await summaryContrast(prose)).text >= 4.5);
      await page.keyboard.press("Space");
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      assert.equal(
        await toggle.evaluate((el) => el === document.activeElement),
        true,
      );
      await second.getByRole("button", { name: "Reasoning summary" }).click();
      await second
        .getByText(
          "Reasoning summary truncated; only the retained prefix is shown.",
          { exact: true },
        )
        .waitFor();
      assert.equal(
        (
          await second
            .locator(".conv-reasoning-content .conv-text")
            .textContent()
        )?.length,
        16_000,
      );
      await second.getByRole("button", { name: "Reasoning summary" }).click();
      await toggle.click();
      const draft = page.getByLabel("Reply", { exact: true });
      await draft.fill("Keep this unsent draft");
      await toggle.scrollIntoViewIfNeeded();
      const readingTop = (await toggle.boundingBox())!.y;
      const response = page.waitForResponse(
        (r) => r.url().includes("/timeline?limit=50") && r.status() === 200,
      );
      await refresh(page);
      await response;
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      assert.ok(
        Math.abs((await toggle.boundingBox())!.y - readingTop) <= 2,
        "refresh keeps the reading anchor",
      );
      // Avoid Playwright scrolling the tab bar into view before the switch captures scroll.
      await page
        .getByRole("tab", { name: "Execution", exact: true })
        .evaluate((el) => (el as HTMLElement).click());
      await page.locator('.task-panel[data-tab="execution"]').waitFor();
      await page
        .getByRole("tab", { name: "Overview", exact: true })
        .evaluate((el) => (el as HTMLElement).click());
      await prose.waitFor();
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      assert.ok(
        Math.abs((await toggle.boundingBox())!.y - readingTop) <= 2,
        "return keeps the reading anchor",
      );
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");
      assert.equal(
        await second
          .getByRole("button", { name: "Reasoning summary" })
          .getAttribute("aria-expanded"),
        "false",
      );
      assert.equal(await draft.inputValue(), "Keep this unsent draft");
      await noPageOverflow(page);
      await prose.scrollIntoViewIfNeeded();
      // Scroll the final text line clear of the docked composer, as an operator can.
      await prose.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const last = [...range.getClientRects()].at(-1);
        const reply = document.getElementById("reply")!.getBoundingClientRect();
        if (last && last.bottom > reply.top - 16)
          scrollBy(0, last.bottom - reply.top + 16);
      });
      const readable = await prose.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const last = [...range.getClientRects()].at(-1)!;
        return (
          last.top >= 0 &&
          last.bottom <=
            document.getElementById("reply")!.getBoundingClientRect().top
        );
      });
      assert.equal(
        readable,
        true,
        "the final summary line can be read above the docked composer",
      );
      await j.capture(page, `reasoning-${colorScheme}-${size}-open`, false);
      // A summary-only real turn remains attributed and keeps the ordinary missing-text context.
      const only = page
        .locator("article.conv-agent", {
          hasText: "No text captured for this item.",
        })
        .filter({
          has: page.getByRole("button", { name: "Reasoning summary" }),
        });
      await only.getByRole("button", { name: "Reasoning summary" }).click();
      await only
        .getByText("Summary without assistant prose", { exact: true })
        .waitFor();
    });

test("successful privacy reads erase older loaded summaries after a stale read", async (_t, j) => {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const s = await seed(f);
  seedReasoning(f, s);
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({ viewport: desktop });
  j.observe(page);
  page.setDefaultTimeout(5000);
  await stubReadiness(page);
  await signIn(page, web, `/tasks/${s.taskId}`);
  await page.getByText("Reasoned first answer", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Load earlier", exact: true }).click();
  const older = page.locator("article.conv-agent", {
    hasText: "Older reasoning answer",
  });
  await older.getByRole("button", { name: "Reasoning summary" }).click();
  await older.getByText("OLDER_LOADED_CANARY", { exact: true }).waitFor();
  const draft = page.getByLabel("Reply", { exact: true });
  await draft.fill("Draft survives summary deletion");
  const timeline = "**/api/operator/tasks/*/timeline?*";
  await page.route(timeline, (route) => route.abort());
  await refresh(page);
  await page
    .getByText(
      "The conversation could not be refreshed, so this view may be out of date.",
      { exact: false },
    )
    .waitFor();
  assert.equal(
    await older.getByText("OLDER_LOADED_CANARY").count(),
    1,
    "failed read remains truthfully stale",
  );
  await page.unroute(timeline);
  f.service.domain().execute({
    type: "project.reasoning.delete",
    actor: "operator",
    key: randomUUID(),
    projectId: s.projectId,
    expectedVersion: Number(f.service.domain().project(s.projectId).version),
    confirmed: true,
  } as never);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelectorAll(".conv-reasoning").length === 0,
  );
  assert.equal(await page.getByText("OLDER_LOADED_CANARY").count(), 0);
  assert.equal(await draft.inputValue(), "Draft survives summary deletion");
  await page.getByText("Reasoned first answer", { exact: true }).waitFor();
  await j.capture(page, "reasoning-erased-retained-window", false);
});

test("sign-out fences a real delayed summary response before the next session", async (_t, j) => {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const s = await seed(f, 2);
  seedReasoning(f, s);
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({ viewport: desktop });
  j.observe(page);
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    const fetcher = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (typeof input === "string" && input.includes("/timeline?")) {
        const { signal: _ignored, ...rest } = init ?? {};
        return fetcher(input, rest);
      }
      return fetcher(input, init);
    };
  });
  await stubReadiness(page);
  await signIn(page, web, `/tasks/${s.taskId}`);
  await page.getByText("Reasoned first answer", { exact: true }).waitFor();
  let release = () => {};
  let fetched = () => {};
  let delivered = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    fetched = resolve;
  });
  const sent = new Promise<void>((resolve) => {
    delivered = resolve;
  });
  const timeline = "**/api/operator/tasks/*/timeline?*";
  let heldOnce = false;
  await page.route(timeline, async (route) => {
    if (heldOnce) return route.continue();
    heldOnce = true;
    const response = await route.fetch();
    assert.equal(
      response.status(),
      200,
      "the held summary read succeeded before sign-out",
    );
    const json = await response.json();
    assert.ok(
      json.data.entries.some(
        (e: { reasoningSummary?: unknown }) => e.reasoningSummary,
      ),
    );
    fetched();
    await held;
    try {
      await route.fulfill({ response, json });
    } finally {
      delivered();
    }
  });
  try {
    await refresh(page);
    await ready;
    await signOutFromSidebar(page);
    await page.getByLabel("Password", { exact: true }).waitFor();
    f.service.domain().execute({
      type: "project.reasoning.delete",
      actor: "operator",
      key: randomUUID(),
      projectId: s.projectId,
      expectedVersion: Number(f.service.domain().project(s.projectId).version),
      confirmed: true,
    } as never);
    await page.getByLabel("Password").fill(web.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByText("Reasoned first answer", { exact: true }).waitFor();
    // The old transport succeeds after replacement authentication; it still owns no cache.
    release();
    await sent;
    await page.unroute(timeline);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    assert.equal(
      await page.getByRole("button", { name: "Reasoning summary" }).count(),
      0,
    );
    assert.doesNotMatch(
      (await page.locator("body").textContent()) ?? "",
      /literal Markdown|OLDER_LOADED_CANARY/,
    );
    assert.doesNotMatch(
      await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])),
      /CANARY|literal Markdown/,
    );
  } finally {
    release();
  }
});

class RetainedSummaryRuntime extends ClaudeShapedFixtureRuntime {
  private conversation: ((event: RuntimeConversationEvent) => void) | undefined;
  onConversationEvent(listener: (event: RuntimeConversationEvent) => void) {
    this.conversation = listener;
  }
  emit(event: RuntimeConversationEvent) {
    assert.ok(this.conversation);
    this.conversation(event);
  }
}

for (const laterCount of [325, 575])
  test(`a terminal summary updates an already held anchor beyond ${Math.floor(laterCount / 50)} pages without scanning history`, async (_t, j) => {
    let runtime: RetainedSummaryRuntime | undefined;
    const f = await j.start("fixture.create", () =>
      createOperatorFixture(
        undefined,
        undefined,
        j.fixtureOptions,
        (_context, harness) => {
          if (harness !== "claude") return new OperatorFixtureRuntime();
          runtime = new RetainedSummaryRuntime();
          return runtime;
        },
        { runtimeHarnesses: ["codex", "claude"] },
      ),
    );
    let browser: Browser | undefined;
    j.cleanup(
      (primary) => f.close(browser, primary),
      "fixture.close",
      () => f.lifecycle.steps,
    );
    const a = await seedReviewTask(
      f,
      "Retained summaries",
      "Summary arrives after ordinary text",
    );
    const d = f.service.domain();
    const execute = (body: object) =>
      d.execute({ actor: "operator", key: randomUUID(), ...body } as never);
    execute({
      type: "profile.configure",
      profileId: a.profileId,
      expectedVersion: 1,
      runtime: { harness: "claude", model: null, reasoningEffort: null },
    });
    execute({
      type: "project.configure",
      projectId: a.projectId,
      expectedVersion: 1,
      paused: false,
      diagnosticCapture: "enhanced",
      reasoningSummaries: true,
    });
    execute({
      type: "task.configure",
      projectId: a.projectId,
      taskId: a.taskId,
      expectedVersion: 1,
      ready: true,
    });
    await until(() => runtime?.turns === 1);
    const fake = runtime!;
    let work = f.service.list().find((w) => w.state === "running");
    await until(() => {
      work = f.service.list().find((w) => w.state === "running");
      return Boolean(work?.turnId);
    });
    assert.ok(work?.threadId && work.turnId);
    const active = work;
    execute({
      type: "project.configure",
      projectId: a.projectId,
      expectedVersion: Number(d.project(a.projectId).version),
      paused: true,
    });
    seedReasoning(f, a);
    f.seedPersistedState((db) => {
      let clock = t0 - 200000;
      const history = new ConversationHistoryStore(db, () => clock++);
      const binding = {
        workId: "older-fixture",
        taskId: a.taskId,
        assignmentId: a.assignmentId,
        assignmentVersion: 1,
        instructionsRevision: 1,
        profileRevision: 2,
        conversationRevision: 1,
        workRevision: 99,
        threadId: "older-fixture",
        turnId: "older-fixture",
      };
      for (let n = 0; n < 70; n++)
        history.record(
          binding,
          {
            kind: "completed",
            threadId: binding.threadId,
            turnId: binding.turnId,
            itemId: `old-${n}`,
            text: `Before active turn ${n}`,
          },
          [],
        );
    });
    const emit = (event: {
      kind: "completed" | "reasoning-summary";
      itemId: string;
      text: string;
    }) =>
      fake.emit({
        ...event,
        threadId: active.threadId!,
        turnId: active.turnId!,
      });
    emit({
      kind: "completed",
      itemId: "canonical",
      text: "COMPLETED_CANONICAL_RUNNING_TURN",
    });
    const web = await j.start("fixture.web", () => f.startWeb());
    browser = await j.start("browser.launch", () => chromium.launch());
    const page = await browser.newPage({ viewport: desktop });
    j.observe(page);
    page.setDefaultTimeout(10000);
    await stubReadiness(page);
    const requests: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.endsWith("/timeline"))
        requests.push(request.url());
    });
    const initialResponse = page
      .waitForEvent("requestfinished", {
        predicate: (request) =>
          new URL(request.url()).pathname.endsWith("/timeline"),
      })
      .then(async (request) => {
        const response = await request.response();
        assert.equal(response?.status(), 200);
        return response!.json();
      });
    await signIn(page, web, `/tasks/${a.taskId}`);
    const initial = (await initialResponse).data;
    assert.equal(
      new URL(requests[0]!).searchParams.has("reasoningSummaryRevision"),
      false,
    );
    assert.equal(initial.reasoningSummaryAnchors, undefined);
    const anchor = page.locator("article.conv-agent", {
      hasText: "COMPLETED_CANONICAL_RUNNING_TURN",
    });
    await anchor.waitFor();
    await anchor.locator("summary").click();
    await anchor.getByRole("button", { name: /^Raw text of / }).click();
    await anchor.locator("header details").evaluate((el) => {
      (el as HTMLDetailsElement).open = false;
    });
    const other = page
      .locator("article.conv-agent", { hasText: "Reasoned first answer" })
      .getByRole("button", { name: "Reasoning summary", exact: true });
    await other.click();
    const draft = page.getByLabel("Reply", { exact: true });
    await draft.fill("Keep retained unsent draft");
    const frames = () =>
      page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
    // Read bodies only from requests that finished: the UI aborts a superseded
    // timeline read, and Chromium drops an aborted response's body.
    type Timeline = {
      data: {
        reasoningSummaryRevision: string;
        reasoningSummaryAnchors?: { reasoningSummary: { text: string } }[];
      };
    };
    const finishedTimeline = (
      accept: (url: URL, body: Timeline) => boolean = () => true,
    ): Promise<Timeline> => {
      let found: Timeline | undefined;
      return page
        .waitForEvent("requestfinished", {
          predicate: async (request) => {
            const url = new URL(request.url());
            if (!url.pathname.endsWith("/timeline")) return false;
            const response = await request.response();
            if (response?.status() !== 200) return false;
            try {
              const body = await response.json();
              if (!accept(url, body)) return false;
              found ??= body;
              return true;
            } catch {
              return false;
            }
          },
        })
        .then(() => found!);
    };
    const reread = async () => {
      const read = finishedTimeline();
      await refresh(page);
      const body = await read;
      await frames();
      return body.data;
    };
    let knownRevision = initial.reasoningSummaryRevision as string;
    for (let batch = 0; batch < laterCount / 25; batch++) {
      for (let n = batch * 25; n < (batch + 1) * 25; n++)
        emit({
          kind: "completed",
          itemId: `later-${n}`,
          text: `LATE_ROW_${n}`,
        });
      const unchanged = await reread();
      assert.equal(unchanged.reasoningSummaryAnchors, undefined);
      knownRevision = unchanged.reasoningSummaryRevision;
      await page
        .getByText(`LATE_ROW_${batch * 25 + 24}`, { exact: true })
        .waitFor();
      assert.equal(await anchor.count(), 1);
    }
    const toggle = anchor.getByRole("button", {
      name: "Reasoning summary",
      exact: true,
    });
    assert.equal(await toggle.count(), 0);
    await anchor.scrollIntoViewIfNeeded();
    await frames();
    const top = (await anchor.boundingBox())!.y;
    const start = requests.length;
    const changedResponse = finishedTimeline((url, body) => {
      const data = body.data;
      return (
        url.pathname === `/api/operator/tasks/${a.taskId}/timeline` &&
        !url.searchParams.has("before") &&
        url.searchParams.get("reasoningSummaryRevision") === knownRevision &&
        data.reasoningSummaryRevision !== knownRevision &&
        Array.isArray(data.reasoningSummaryAnchors) &&
        data.reasoningSummaryAnchors.some(
          (value: { reasoningSummary: { text: string } }) =>
            value.reasoningSummary.text === "TERMINAL_RETAINED_SUMMARY",
        )
      );
    });
    emit({
      kind: "reasoning-summary",
      itemId: "summary",
      text: "TERMINAL_RETAINED_SUMMARY",
    });
    fake.complete(1);
    await until(() =>
      f.service
        .list()
        .some((w) => w.workId === active.workId && w.state === "completed"),
    );
    await refresh(page);
    const changed = (await changedResponse).data;
    await toggle.waitFor();
    const applied = await reread();
    assert.equal(
      applied.reasoningSummaryRevision,
      changed.reasoningSummaryRevision,
    );
    assert.equal(applied.reasoningSummaryAnchors, undefined);
    assert.ok(
      changed.reasoningSummaryAnchors!.some(
        (value: { reasoningSummary: { text: string } }) =>
          value.reasoningSummary.text === "TERMINAL_RETAINED_SUMMARY",
      ),
    );
    assert.equal(
      requests
        .slice(start)
        .some((url) => new URL(url).searchParams.has("before")),
      false,
    );
    assert.ok(Math.abs((await anchor.boundingBox())!.y - top) <= 2);
    assert.equal(await anchor.locator(".conv-raw").count(), 1);
    assert.equal(await other.getAttribute("aria-expanded"), "true");
    assert.equal(await draft.inputValue(), "Keep retained unsent draft");
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    await toggle.click();
    await anchor
      .getByText("TERMINAL_RETAINED_SUMMARY", { exact: true })
      .waitFor();
    const matching = await reread();
    assert.equal(matching.reasoningSummaryAnchors, undefined);
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    await page
      .getByRole("tab", { name: "Execution", exact: true })
      .evaluate((el) => (el as HTMLElement).click());
    await page.locator('.task-panel[data-tab="execution"]').waitFor();
    await page
      .getByRole("tab", { name: "Overview", exact: true })
      .evaluate((el) => (el as HTMLElement).click());
    await anchor
      .getByText("TERMINAL_RETAINED_SUMMARY", { exact: true })
      .waitFor();
    assert.equal(await draft.inputValue(), "Keep retained unsent draft");
    const olderResponse = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname.endsWith("/timeline") &&
        new URL(r.url()).searchParams.has("before") &&
        r.status() === 200,
    );
    await page
      .getByRole("button", { name: "Load earlier", exact: true })
      .evaluate((el) => (el as HTMLElement).click());
    const older = await olderResponse;
    assert.equal(
      new URL(older.url()).searchParams.get("before"),
      initial.olderCursor,
    );
    assert.equal(
      new URL(older.url()).searchParams.has("reasoningSummaryRevision"),
      false,
    );
    assert.equal((await older.json()).data.reasoningSummaryAnchors, undefined);
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  });

test("conditional summary reads keep newest ownership through ignored aborts, mixed older pages and Retry", async (_t, j) => {
  const f = await j.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, j.fixtureOptions),
  );
  let browser: Browser | undefined;
  j.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const started = await startOwnWork(f, "Summary response ownership", "Atlas");
  await finishOwnWork(f, started);
  seedReasoning(f, started.a);
  // Older ordinary rows make Load earlier meaningful without another source of summary truth.
  f.seedPersistedState((db) => {
    const binding = {
      workId: "paging-older",
      taskId: started.a.taskId,
      assignmentId: started.a.assignmentId,
      assignmentVersion: 1,
      instructionsRevision: 1,
      profileRevision: 1,
      conversationRevision: 1,
      workRevision: 90,
      threadId: "paging-older",
      turnId: "paging-older",
    };
    let clock = t0 - 300000;
    const history = new ConversationHistoryStore(db, () => clock++);
    for (let n = 0; n < 170; n++)
      history.record(
        binding,
        {
          kind: "completed",
          threadId: binding.threadId,
          turnId: binding.turnId,
          itemId: `paging-${n}`,
          text: `PAGING_OLDER_${n}`,
        },
        [],
      );
  });
  const change = (text: string) =>
    f.seedPersistedState((db) =>
      db
        .prepare(
          "UPDATE conversation_reasoning_summaries SET text=? WHERE workId='summary-fixture-0'",
        )
        .run(text),
    );
  change("OWNED_INITIAL");
  const web = await j.start("fixture.web", () => f.startWeb());
  browser = await j.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({ viewport: desktop });
  j.observe(page);
  page.setDefaultTimeout(10000);
  // Deliberately ignore transport aborts; only hook/auth ownership can reject these late results.
  await page.addInitScript(() => {
    const fetcher = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (typeof input === "string" && input.includes("/timeline?")) {
        const { signal: _ignored, ...rest } = init ?? {};
        return fetcher(input, rest);
      }
      return fetcher(input, init);
    };
  });
  await stubReadiness(page);
  await signIn(page, web, `/tasks/${started.a.taskId}`);
  const anchor = page.locator("article.conv-agent", {
    hasText: "Reasoned first answer",
  });
  const toggle = anchor.getByRole("button", {
    name: "Reasoning summary",
    exact: true,
  });
  await toggle.click();
  await anchor.getByText("OWNED_INITIAL", { exact: true }).waitFor();
  const draft = page.getByLabel("Reply", { exact: true });
  await draft.fill("OWNED_DRAFT");
  const url = "**/api/operator/tasks/*/timeline?*";
  const hold = async (select: (url: URL) => boolean, failure = false) => {
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    const handler = async (route: import("playwright").Route) => {
      const response = await route.fetch();
      if (!held && select(new URL(route.request().url()))) {
        held = true;
        enter();
        await gate;
        if (failure)
          return route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ error: { code: "unavailable" } }),
          });
      }
      return route.fulfill({ response });
    };
    await page.route(url, handler);
    j.cleanup(async () => {
      release();
      await page.unroute(url, handler);
    }, "release.held-read");
    return { entered, release, stop: () => page.unroute(url, handler) };
  };
  const frames = () =>
    page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
  for (const failure of [false, true]) {
    const late = await hold(
      (query) => !query.searchParams.has("before"),
      failure,
    );
    await refresh(page);
    await late.entered;
    const expected = failure
      ? "OWNED_AFTER_LATE_ERROR"
      : "OWNED_AFTER_LATE_SUCCESS";
    change(expected);
    await refresh(page);
    await anchor.getByText(expected, { exact: true }).waitFor();
    const lateResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname.endsWith("/timeline") &&
        (failure ? response.status() === 503 : response.status() === 200),
    );
    late.release();
    await lateResponse;
    await frames();
    await late.stop();
    assert.equal(await anchor.getByText(expected, { exact: true }).count(), 1);
    assert.equal(
      await page.getByText(/^The conversation could not be refreshed/).count(),
      0,
    );
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    assert.equal(await draft.inputValue(), "OWNED_DRAFT");
  }
  const olderLate = await hold((query) => query.searchParams.has("before"));
  await page
    .getByRole("button", { name: "Load earlier", exact: true })
    .evaluate((el) => (el as HTMLElement).click());
  await olderLate.entered;
  change("OWNED_AFTER_OLDER");
  await refresh(page);
  await anchor.getByText("OWNED_AFTER_OLDER", { exact: true }).waitFor();
  const obsoleteOlder = page.waitForResponse(
    (response) =>
      new URL(response.url()).searchParams.has("before") &&
      response.status() === 200,
  );
  olderLate.release();
  await obsoleteOlder;
  await frames();
  await olderLate.stop();
  assert.equal(
    await page.getByText("PAGING_OLDER_100", { exact: true }).count(),
    0,
    "obsolete older page cannot extend the new cache",
  );
  assert.equal(
    await anchor.getByText("OWNED_AFTER_OLDER", { exact: true }).count(),
    1,
  );
  // This older page observes a different summary snapshot. Its ordinary progress is kept,
  // while one unknown newest read owns reconciliation; a failure cannot acknowledge it.
  change("OWNED_MIXED_RECONCILED");
  const unknowns: string[] = [];
  page.on("request", (request) => {
    if (
      new URL(request.url()).searchParams.get("reasoningSummaryRevision") ===
      "unknown"
    )
      unknowns.push(request.url());
  });
  const reconcile = await hold(
    (query) => query.searchParams.get("reasoningSummaryRevision") === "unknown",
    true,
  );
  await page
    .getByRole("button", { name: "Load earlier", exact: true })
    .evaluate((el) => (el as HTMLElement).click());
  await reconcile.entered;
  await page.getByText("PAGING_OLDER_100", { exact: true }).waitFor();
  assert.equal(
    await anchor.getByText("OWNED_AFTER_OLDER", { exact: true }).count(),
    1,
  );
  const failed = page.waitForResponse(
    (response) =>
      new URL(response.url()).searchParams.get("reasoningSummaryRevision") ===
        "unknown" && response.status() === 503,
  );
  reconcile.release();
  await failed;
  await page.getByText(/^The conversation could not be refreshed/).waitFor();
  await frames();
  assert.equal(unknowns.length, 1);
  await reconcile.stop();
  const delayedRetry = await hold(
    (query) => query.searchParams.get("reasoningSummaryRevision") === "unknown",
  );
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await delayedRetry.entered;
  change("OWNED_AFTER_RETRY_SUPERSEDED");
  await refresh(page);
  await anchor
    .getByText("OWNED_AFTER_RETRY_SUPERSEDED", { exact: true })
    .waitFor();
  const obsoleteRetry = page.waitForResponse(
    (response) =>
      new URL(response.url()).searchParams.get("reasoningSummaryRevision") ===
        "unknown" && response.status() === 200,
  );
  delayedRetry.release();
  await obsoleteRetry;
  await frames();
  await delayedRetry.stop();
  assert.equal(
    await anchor
      .getByText("OWNED_AFTER_RETRY_SUPERSEDED", { exact: true })
      .count(),
    1,
  );
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.equal(await draft.inputValue(), "OWNED_DRAFT");
  assert.equal(
    await page.getByText("PAGING_OLDER_100", { exact: true }).count(),
    1,
  );
  change("OWNED_PENDING_RECONCILIATION");
  const abandoned = await hold(
    (query) => query.searchParams.get("reasoningSummaryRevision") === "unknown",
  );
  await page
    .getByRole("button", { name: "Load earlier", exact: true })
    .evaluate((el) => (el as HTMLElement).click());
  await abandoned.entered;
  await page
    .getByRole("button", { name: "Loading earlier…", exact: true })
    .waitFor();
  change("OWNED_RECONCILIATION_SUPERSEDED");
  await refresh(page);
  await anchor
    .getByText("OWNED_RECONCILIATION_SUPERSEDED", { exact: true })
    .waitFor();
  // The obsolete transport is still held. Only ownership settlement can release this flight.
  await page
    .getByRole("button", { name: "Load earlier", exact: true })
    .waitFor();
  const nextOlder = page.waitForResponse(
    (response) =>
      new URL(response.url()).searchParams.has("before") &&
      response.status() === 200,
  );
  await page
    .getByRole("button", { name: "Load earlier", exact: true })
    .evaluate((el) => (el as HTMLElement).click());
  await nextOlder;
  await page.getByText("PAGING_OLDER_0", { exact: true }).waitFor();
  const stale = page.waitForResponse(
    (response) =>
      new URL(response.url()).searchParams.get("reasoningSummaryRevision") ===
        "unknown" && response.status() === 200,
  );
  abandoned.release();
  await stale;
  await frames();
  await abandoned.stop();
  assert.equal(
    await anchor
      .getByText("OWNED_RECONCILIATION_SUPERSEDED", { exact: true })
      .count(),
    1,
  );
  assert.equal(await draft.inputValue(), "OWNED_DRAFT");
});
