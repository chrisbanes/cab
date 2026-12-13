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
) {
  await page.getByRole("link", { name: "New thread" }).click();
  await page.getByLabel("Message").fill("Plan the trip");
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByRole("heading", { name: "Plan the trip" }).waitFor();
  await until(() => f.runtime.turns === 1);
  const request = f.service.turnRequests()[0];
  const work = f.service.list().find((w) => w.workId === request?.workId);
  assert.ok(request?.taskId && work?.threadId && work.turnId);
  const questions = [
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
            customAllowed: false,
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

  // Choose an option and answer the only one left: focus lands on the heading.
  const hotelCard = page.locator(`#decision-${hotel}`);
  await hotelCard.getByText("Books 140 a night, free cancellation.").waitFor();
  await hotelCard.getByLabel("Harbour Inn").check();
  await hotelCard.getByRole("button", { name: "Answer" }).click();
  await until(async () => (await focusedId(page)) === "today-decisions");
  await page.getByText("Answer recorded. No decisions left.").waitFor();
  await page.getByText("Nothing to decide.").waitFor();

  // The thread keeps each question with its disposition.
  await page.getByRole("link", { name: "Threads" }).click();
  await page.getByRole("link", { name: "Plan the trip" }).click();
  const history = page.locator(".thread-decisions .decision");
  await until(async () => (await history.count()) === 3);
  assert.deepEqual(
    await history.evaluateAll((cards) =>
      cards.map((card) => card.getAttribute("data-status")),
    ),
    ["answered", "answered", "dismissed"],
  );
  await page.getByText("Recorded answer: Q1 · Harbour Inn").waitFor();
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
});
