import assert from "node:assert/strict";
import type { Page } from "playwright";
import {
  browserTest as test,
  type Fixture,
  signedInPage,
  until,
  untilTaskWorkSettles,
} from "./fixtures.js";

/** Starts a thread from the composer whose agent asks three questions in one turn, then ends it. */
async function askedThree(
  f: Fixture,
  page: Page,
  asked?: readonly Record<string, unknown>[],
) {
  await page.getByRole("link", { name: "New thread" }).click();
  await page.getByLabel("Message").fill("Plan the trip");
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByRole("heading", { name: "Plan the trip" }).waitFor();
  await until(() => f.runtime.turns === 1);
  const { id: taskId } = f.db.prepare("SELECT id FROM tasks").get() as {
    id: string;
  };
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
  for (const args of questions)
    assert.equal((await f.runtime.ask(1, args)).success, true);
  f.runtime.reply(1, "Three choices before I book.");
  await untilTaskWorkSettles(f, taskId);
  return (
    f.db
      .prepare("SELECT id FROM questions ORDER BY createdAt, rowid")
      .all() as { id: string }[]
  ).map((row) => row.id);
}

const focusedId = (page: Page) =>
  page.evaluate(() => document.activeElement?.id ?? "");

test("when a decision leaves Today, focus moves to the next, then the previous, then the Decisions heading", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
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

  // The thread keeps each question with its disposition.
  await page.getByRole("link", { name: "Threads" }).click();
  await page.getByText("0 decisions").waitFor();
  await page.getByRole("link", { name: "Plan the trip" }).click();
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
async function answerElsewhere(f: Fixture, id: string, text: string) {
  const assistant = f.service.assistant;
  const revision = (await assistant.today(f.service.access())).decisions.find(
    (d) => d.id === id,
  )?.revision;
  assert.ok(revision);
  await assistant.answer(
    id,
    {
      commandId: crypto.randomUUID(),
      expectedRevision: revision,
      answers: { answer: { optionIds: [], text } },
    },
    f.service.access(),
    () => {},
  );
}

test("answering decisions another client already answered shows each accepted answer and moves focus on", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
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

test("an answer whose outcome is unknown is only ever retried as that answer, even once its question is withheld", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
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
  await f.secret("Which train should I take?");
  await card
    .getByText("Question withheld: cab can't show it safely.")
    .waitFor({ timeout: 10_000 });
  assert.equal(await card.getByRole("button", { name: /Dismiss/ }).count(), 0);
  await card.getByRole("button", { name: "Retry answer" }).click();
  await card.getByRole("alert").waitFor();
  assert.deepEqual(
    {
      ...f.db
        .prepare(
          "SELECT status, iif(dismissedAt IS NULL, 'actionable', 'dismissed') AS lifecycle FROM questions WHERE id = ?",
        )
        .get(train),
    },
    { status: "open", lifecycle: "actionable" },
  );
});

test("a decision stays locked until Today refreshes after a snooze, and unlocks if that refresh never lands", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [hotel, train] = await askedThree(f, page);
  assert.ok(hotel && train);
  await page.getByRole("link", { name: "Today" }).click();
  const snoozeResponse = (id: string) =>
    page.waitForResponse(
      (r) =>
        r.request().method() === "POST" && r.url().endsWith(`/${id}/snooze`),
    );
  const card = page.locator(`#decision-${train}`);
  await card.getByLabel("Answer").fill("The 9:15");

  // Reads of Today wait at the gate, polls included; only those after the snooze count.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let snoozed = false;
  let held = 0;
  await page.route("**/today", async (route) => {
    if (snoozed) held++;
    await gate;
    await route.fallback();
  });
  const response = snoozeResponse(train);
  await card.locator('summary[aria-label="Snooze decision"]').click();
  await card.getByRole("button", { name: "For 1 hour" }).click();
  await response;
  snoozed = true;
  await until(() => held > 0);
  assert.equal(await card.getByLabel("Answer").inputValue(), "The 9:15");
  assert.ok(await card.getByRole("button", { name: "Answer" }).isDisabled());
  assert.ok(await card.getByRole("button", { name: /Dismiss/ }).isDisabled());
  release();
  await page
    .getByRole("region", { name: "Snoozed" })
    .locator(".snoozed-decision")
    .filter({ hasText: "Which train" })
    .waitFor();
  await page.unroute("**/today");

  // A refresh that never settles must not lock the card for good.
  const other = page.locator(`#decision-${hotel}`);
  // Left pending on purpose: the page's read of Today never answers.
  await page.route("**/today", () => new Promise<void>(() => {}));
  const hung = snoozeResponse(hotel);
  await other.locator('summary[aria-label="Snooze decision"]').click();
  await other.getByRole("button", { name: "For 1 hour" }).click();
  await hung;
  const answer = other.getByRole("button", { name: "Answer" });
  assert.ok(await answer.isDisabled());
  await until(async () => !(await answer.isDisabled()), 10_000);
});

test("a thread link opens and focuses the exact decision without answering it", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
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
      ...f.db.prepare("SELECT status FROM questions WHERE id = ?").get(train),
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

test("a question and option an agent names `constructor` and `other` render, settle and stay in history", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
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

/** Fails every read of Today from now on, counting them. */
async function failToday(page: Page) {
  const reads = { failed: 0 };
  await page.route("**/today", async (route) => {
    reads.failed++;
    await route.abort();
  });
  return reads;
}

/** Waits for a read of Today to fail after this call. */
async function untilTodayFails(reads: { failed: number }) {
  const seen = reads.failed;
  await until(() => reads.failed > seen, 10_000);
}

test("a decision answered elsewhere shows once, with its accepted answer, even when Today's refresh fails", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [, train] = await askedThree(f, page);
  assert.ok(train);
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${train}`);
  await card.getByLabel("Answer").fill("The 9:15");
  await answerElsewhere(f, train, "The 7:40");
  const reads = await failToday(page);
  await card.getByRole("button", { name: "Answer" }).click();
  const elsewhere = page.locator(".decision-elsewhere");
  await elsewhere
    .getByText("Already answered elsewhere: Q1 · The 7:40.")
    .waitFor();
  await untilTodayFails(reads);
  assert.equal(await card.count(), 1);
  assert.equal(await elsewhere.locator(`#decision-${train}`).count(), 1);
  assert.equal(await card.getByLabel("Answer").inputValue(), "The 7:40");
});

test("a late reread after a conflict keeps another decision's unconfirmed answer and shows the conflicted one once", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [, train, day] = await askedThree(f, page);
  assert.ok(train && day);
  const { threadId } = f.db.prepare("SELECT threadId FROM tasks").get() as {
    threadId: string;
  };
  await page.getByRole("link", { name: "Today" }).click();

  // The day's answer cannot be confirmed, so its card holds it for Retry.
  const dayCard = page.locator(`#decision-${day}`);
  await dayCard.getByLabel("Answer").fill("Monday");
  await page.route(`**/decisions/${day}/answer`, (route) => route.abort());
  await dayCard.getByRole("button", { name: "Answer" }).click();
  await dayCard.getByRole("button", { name: "Retry answer" }).waitFor();

  // The train conflicts, and its reread of the thread waits at the gate.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  await page.route(`**/threads/${threadId}`, async (route) => {
    held = true;
    await gate;
    await route.fallback();
  });
  const trainCard = page.locator(`#decision-${train}`);
  await trainCard.getByLabel("Answer").fill("The 9:15");
  await answerElsewhere(f, train, "The 7:40");
  await trainCard.getByRole("button", { name: "Answer" }).click();
  await until(() => held);
  release();
  await page
    .locator(".decision-elsewhere")
    .getByText("Already answered elsewhere: Q1 · The 7:40.")
    .waitFor();
  assert.equal(await trainCard.count(), 1);
  assert.equal(await dayCard.getByLabel("Answer").inputValue(), "Monday");
  await dayCard.getByRole("button", { name: "Retry answer" }).waitFor();
});

test("a decision withdrawn elsewhere shows once, even when Today's refresh fails", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  await page.getByRole("link", { name: "New thread" }).click();
  await page.getByLabel("Message").fill("Plan the trip");
  await page.getByRole("button", { name: "Send" }).click();
  await until(() => f.runtime.turns === 1);
  // A native question is withdrawn when the turn that asked it ends.
  void f.runtime.native(1, [
    {
      id: "seat",
      header: "Seat",
      question: "Window or aisle?",
      isOther: false,
      isSecret: false,
      options: [{ label: "Window", description: "Sit by the window" }],
    },
  ]);
  await page.getByRole("link", { name: "Today" }).click();
  const decisions = page.locator(".decision-list > li");
  await until(async () => (await decisions.count()) === 1);
  const { id, taskId } = f.db
    .prepare("SELECT id, taskId FROM questions")
    .get() as { id: string; taskId: string };
  const reads = await failToday(page);
  f.runtime.reply(1, "Never mind the seat.");
  await untilTaskWorkSettles(f, taskId);

  const card = page.locator(`#decision-${id}`);
  await card.getByRole("button", { name: "Dismiss" }).click();
  const elsewhere = page.locator(".decision-elsewhere");
  await elsewhere.getByText("Already withdrawn elsewhere.").waitFor();
  await untilTodayFails(reads);
  assert.equal(await card.count(), 1);
  assert.equal(await elsewhere.locator(`#decision-${id}`).count(), 1);
  await page.getByText("Nothing to decide.").waitFor();
});
