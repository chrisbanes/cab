import assert from "node:assert/strict";
import { chromium, type Browser, type Page } from "playwright";
import {
  browserSuite,
  type BrowserJourney,
} from "../fixtures/browser-diagnostics.js";
import {
  configureBuiltInAgent,
  pauseBuiltIn,
  ReplyingFixtureRuntime,
  untilTaskWorkSettles,
} from "../fixtures/assistant.js";
import { createOperatorFixture } from "../fixtures/operator-web.js";
import { signIn } from "../fixtures/operator-settings.js";
import { databaseOf } from "../fixtures/service-internals.js";
import { builtInProject } from "../../src/core/project-names.js";
import { OperatorApi } from "../../src/standalone/operator-api.js";
import { until } from "../fixtures/until.js";

const test = browserSuite("assistant-today");

async function launch(journey: BrowserJourney) {
  const f = await journey.start("fixture.create", () =>
    createOperatorFixture(
      undefined,
      undefined,
      journey.fixtureOptions,
      () => new ReplyingFixtureRuntime(),
    ),
  );
  let browser: Browser | undefined;
  journey.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  configureBuiltInAgent(f.service);
  const web = await journey.start("fixture.web", () => f.startWeb());
  browser = await journey.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  journey.observe(page);
  page.setDefaultTimeout(5000);
  await signIn(page, web, "/inbox");
  return { f, web, page };
}

/** Starts a thread from the composer whose agent asks three questions in one turn, then ends it. */
async function askedThree(
  f: Awaited<ReturnType<typeof launch>>["f"],
  page: Page,
  asked?: readonly Record<string, unknown>[],
) {
  await page.getByRole("link", { name: "New thread" }).click();
  await page.getByLabel("Message").fill("Plan the trip");
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByRole("heading", { name: "Plan the trip" }).waitFor();
  await until(() => f.runtime.turns === 1);
  const request = f.service.turnRequests()[0];
  const work = f.service.list().find((w) => w.workId === request?.workId);
  assert.ok(request?.taskId && work?.threadId && work.turnId);
  const questions = asked ?? [
    {
      form: {
        version: 1,
        questions: [
          {
            id: "hotel",
            kind: "single-choice",
            label: "Which hotel should I book?",
            description: "Both have rooms on the 14th.",
            required: true,
            customAllowed: true,
            preselected: ["station"],
            options: [
              {
                id: "station",
                label: "Station Hotel",
                description: "Books 120 a night, non-refundable.",
              },
              {
                id: "harbour",
                label: "Harbour Inn",
                description: "Books 140 a night, free cancellation.",
              },
            ],
          },
        ],
      },
    },
    { question: "Which train should I take?" },
    { question: "Which day should I return?" },
  ];
  for (const [index, args] of questions.entries())
    assert.equal(
      (
        await f.runtime.callTool({
          threadId: work.threadId,
          turnId: work.turnId,
          callId: `question-${index}`,
          tool: "cab_ask_question",
          arguments: args,
        })
      ).success,
      true,
    );
  pauseBuiltIn(f.service);
  f.runtime.reply(1, "Three choices before I book.");
  await untilTaskWorkSettles(f.service, request.taskId!);
  return (
    databaseOf(f.service)
      .prepare(
        "SELECT interactionId AS id FROM coordination_interactions ORDER BY createdAt, rowid",
      )
      .all() as { id: string }[]
  ).map((row) => row.id);
}

const focusedId = (page: Page) =>
  page.evaluate(() => document.activeElement?.id ?? "");

test("when a decision leaves Today, focus moves to the next, then the previous, then the Decisions heading", async (_t, journey) => {
  const { f, page } = await launch(journey);
  const [hotel, train, day] = await askedThree(f, page);
  await page.getByRole("link", { name: "Today" }).click();
  const decisions = page.locator(".decision-list > li");
  await until(async () => (await decisions.count()) === 3);
  // The reply is reading, kept apart from the decisions.
  await page
    .getByRole("region", { name: "Reading" })
    .getByText("Three choices before I book.")
    .waitFor();

  // Answer the middle decision from the keyboard: focus moves to the next.
  const trainCard = page.locator(`#decision-${train}`);
  await trainCard.getByLabel("Answer").fill("The 9:15");
  await trainCard.getByRole("button", { name: "Answer" }).focus();
  await page.keyboard.press("Enter");
  await until(async () => (await focusedId(page)) === `decision-${day}`);
  await page
    .getByText("Answer recorded. Moved to the next decision.")
    .waitFor();
  assert.equal(await decisions.count(), 2);

  // Dismiss the last: no next, so focus moves to the previous. Its link, field and Answer come first.
  for (let i = 0; i < 4; i++) await page.keyboard.press("Tab");
  assert.equal(
    await page.evaluate(() => document.activeElement?.textContent),
    "Dismiss",
  );
  await page.keyboard.press("Enter");
  await until(async () => (await focusedId(page)) === `decision-${hotel}`);
  await page
    .getByText("Decision dismissed. Moved to the next decision.")
    .waitFor();

  // One choice: Other text and an option exclude each other. Answer the only one left with
  // Other text: focus lands on the heading.
  const hotelCard = page.locator(`#decision-${hotel}`);
  await hotelCard.getByText("Books 140 a night, free cancellation.").waitFor();
  const stationOption = hotelCard.getByLabel("Station Hotel"),
    harbourOption = hotelCard.getByLabel("Harbour Inn"),
    other = hotelCard.getByLabel("Other");
  assert.equal(await stationOption.isChecked(), true);
  await other.fill("The Harbour, late checkout");
  assert.equal(await stationOption.isChecked(), false);
  await harbourOption.check();
  assert.equal(await other.inputValue(), "");
  await other.fill("The Harbour, late checkout");
  assert.equal(await harbourOption.isChecked(), false);
  await hotelCard.getByRole("button", { name: "Answer" }).click();
  await until(async () => (await focusedId(page)) === "today-decisions");
  await page.getByText("Answer recorded. No decisions left.").waitFor();
  await page.getByText("Nothing to decide.").waitFor();

  // The thread keeps each question with its disposition, and links its task's page.
  await page.getByRole("link", { name: "Threads" }).click();
  await page.getByText("0 decisions").waitFor();
  await page.getByRole("link", { name: "Plan the trip" }).click();
  await page
    .locator(
      `.thread-message-status a[href="/tasks/${f.service.turnRequests()[0]?.taskId}"]`,
    )
    .waitFor();
  const history = page.locator(".thread-decisions .decision");
  await until(async () => (await history.count()) === 3);
  assert.deepEqual(
    await history.evaluateAll((cards) =>
      cards.map((card) => card.getAttribute("data-status")),
    ),
    ["answered", "answered", "dismissed"],
  );
  // The settled card shows the recorded answer, not the form's preselection.
  await page
    .getByText("Recorded answer: Q1 · The Harbour, late checkout")
    .waitFor();
  const settled = page.locator(`#decision-${hotel}`);
  assert.equal(await settled.getByLabel("Station Hotel").isChecked(), false);
  assert.equal(
    await settled.getByLabel("Other").inputValue(),
    "The Harbour, late checkout",
  );
});

/** Answers a decision as another client would, through the same service API. */
async function answerElsewhere(
  f: Awaited<ReturnType<typeof launch>>["f"],
  id: string,
  text: string,
) {
  const api = new OperatorApi(f.service).assistant();
  const revision = (await api.today()).decisions.find(
    (d) => d.id === id,
  )?.revision;
  assert.ok(revision);
  await api.answer(
    id,
    {
      commandId: crypto.randomUUID(),
      expectedRevision: revision,
      answers: { answer: { optionIds: [], text } },
    },
    () => {},
  );
}

test("answering decisions another client already answered shows each accepted answer and moves focus on", async (_t, journey) => {
  const { f, page } = await launch(journey);
  const [hotel, train, day] = await askedThree(f, page);
  assert.ok(hotel && train && day);
  // Freshly opened, so Today's poll cannot refresh a stale card before its click.
  await page.getByRole("link", { name: "Today" }).click();
  const elsewhere = page.locator(".decision-elsewhere");
  const trainCard = page.locator(`#decision-${train}`);
  await trainCard.getByLabel("Answer").fill("The 9:15");
  await answerElsewhere(f, train, "The 7:40");
  await trainCard.getByRole("button", { name: "Answer" }).click();
  await elsewhere
    .getByText("Already answered elsewhere: Q1 · The 7:40.")
    .waitFor();
  await until(async () => (await focusedId(page)) === `decision-${day}`);
  assert.equal(
    await elsewhere.locator(".decision").getAttribute("data-status"),
    "answered",
  );
  assert.equal(await elsewhere.getByLabel("Answer").inputValue(), "The 7:40");

  // A second conflict shows that decision's own accepted answer, not the first one's.
  const dayCard = page.locator(`#decision-${day}`);
  await dayCard.getByLabel("Answer").fill("Monday");
  await answerElsewhere(f, day, "Sunday");
  await dayCard.getByRole("button", { name: "Answer" }).click();
  await elsewhere
    .getByText("Already answered elsewhere: Q1 · Sunday.")
    .waitFor();
  await until(async () => (await focusedId(page)) === `decision-${hotel}`);
  assert.equal(await elsewhere.getByLabel("Answer").inputValue(), "Sunday");
});

test("an answer whose outcome is unknown is only ever retried as that answer, even once its question is withheld", async (_t, journey) => {
  const { f, page } = await launch(journey);
  const [, train] = await askedThree(f, page);
  assert.ok(train);
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${train}`);
  await card.getByLabel("Answer").fill("The 9:15");
  // The send fails before it reaches the service, so the client cannot know its outcome.
  await page.route(`**/decisions/${train}/answer`, (route) => route.abort());
  await card.getByRole("button", { name: "Answer" }).click();
  await card.getByRole("button", { name: "Retry answer" }).waitFor();
  assert.equal(await card.getByRole("button", { name: /Dismiss/ }).count(), 0);
  await page.unroute(`**/decisions/${train}/answer`);

  // The question becomes private: its form is withheld at the same revision.
  const domain = f.service.domain();
  const profileId = String(domain.project(builtInProject.id).leadProfileId);
  domain.execute({
    type: "profile.configure",
    actor: "operator",
    key: crypto.randomUUID(),
    profileId,
    expectedVersion: Number(domain.profile(profileId).version),
    instructions: "Which train should I take?",
  });
  await card
    .getByText("Question withheld: cab can't show it safely.")
    .waitFor({ timeout: 10_000 });
  assert.equal(await card.getByRole("button", { name: /Dismiss/ }).count(), 0);
  await card.getByRole("button", { name: "Retry answer" }).click();
  await card.getByRole("alert").waitFor();
  assert.deepEqual(
    {
      ...databaseOf(f.service)
        .prepare(
          "SELECT i.status, l.status AS lifecycle FROM coordination_interactions i JOIN inbox_lifecycle l ON l.id = i.interactionId WHERE i.interactionId = ?",
        )
        .get(train),
    },
    { status: "open", lifecycle: "actionable" },
  );
});

test("a thread link opens and focuses the exact decision without answering it", async (_t, journey) => {
  const { f, page } = await launch(journey);
  const [, train] = await askedThree(f, page);
  assert.ok(train);
  await page.getByRole("link", { name: "Threads" }).click();
  await page.getByText("3 decisions").waitFor();

  await page.getByRole("link", { name: "Today" }).click();
  await page
    .locator(`#decision-${train}`)
    .getByRole("link", { name: "Open in thread" })
    .click();
  await until(async () => (await focusedId(page)) === `decision-${train}`);
  assert.match(page.url(), new RegExp(`\\?decision=${train}$`));

  // Opened directly, too; the decision stays open.
  await page.goto(page.url());
  await until(async () => (await focusedId(page)) === `decision-${train}`);
  const card = page.locator(`#decision-${train}`);
  assert.equal(await card.getAttribute("data-status"), "open");
  await card.getByRole("button", { name: "Dismiss" }).waitFor();
  assert.deepEqual(
    {
      ...databaseOf(f.service)
        .prepare(
          "SELECT status FROM coordination_interactions WHERE interactionId = ?",
        )
        .get(train),
    },
    { status: "open" },
  );

  // Settling it here keeps focus on its card once the read shows the new disposition.
  await card.getByRole("button", { name: "Dismiss" }).click();
  await until(
    async () =>
      (await page.evaluate(() =>
        document.activeElement?.getAttribute("data-status"),
      )) === "dismissed",
  );
  assert.equal(await focusedId(page), `decision-${train}`);
});

test("a question and option an agent names `constructor` and `other` render, settle and stay in history", async (_t, journey) => {
  const { f, page } = await launch(journey);
  const [room] = await askedThree(f, page, [
    {
      form: {
        version: 1,
        questions: [
          {
            id: "constructor",
            kind: "single-choice",
            label: "Which room?",
            required: true,
            customAllowed: true,
            options: [
              {
                id: "other",
                label: "Garden room",
                description: "Books the garden room.",
              },
            ],
          },
        ],
      },
    },
  ]);
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${room}`);
  const option = card.getByLabel("Garden room"),
    other = card.getByLabel("Other");
  // The option named `other` and the Other text are separate controls.
  await option.check();
  await other.fill("The attic");
  assert.equal(await option.isChecked(), false);
  assert.equal(await other.inputValue(), "The attic");
  await card.getByRole("button", { name: "Dismiss" }).click();
  await page.getByText("Nothing to decide.").waitFor();
  await page.getByRole("link", { name: "Threads" }).click();
  await page.getByRole("link", { name: "Plan the trip" }).click();
  const settled = page.locator(`#decision-${room}`);
  await settled.getByRole("heading", { name: "Which room?" }).waitFor();
  assert.equal(await settled.getAttribute("data-status"), "dismissed");
  assert.equal(await settled.getByLabel("Garden room").isChecked(), false);
});
