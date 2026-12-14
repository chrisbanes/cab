import assert from "node:assert/strict";
import type { Locator, Page, Route } from "playwright";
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
  const { decisions, snoozed } = await assistant.today(f.service.access());
  const revision = [...decisions, ...snoozed.map((s) => s.decision)].find(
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
  // Polls held, so Today is read again only after each conflict.
  await todayWithPollsHeld(page);
  const elsewhere = page.locator(".decision-elsewhere");
  const trainCard = page.locator(`#decision-${train}`);
  await trainCard.getByLabel("Answer").fill("The 9:15");
  await answerElsewhere(f, train, "The 7:40");
  const refreshed = page.waitForResponse(
    (r) => new URL(r.url()).pathname.endsWith("/today") && r.ok(),
  );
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
  // Focus moves as soon as the reread lands; settle the next one only once the refresh has too.
  await refreshed;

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

/** Opens Today with its timers held, so Today is read again only when a test says. */
async function todayWithPollsHeld(page: Page) {
  // Paused before Today mounts, so a slow first read cannot let a poll start meanwhile.
  const now = Date.now();
  await page.clock.install({ time: now - 60_000 });
  await page.clock.pauseAt(now);
  await page.reload();
  await page.getByRole("link", { name: "Today" }).click();
  await page.locator(".decision-list > li").first().waitFor();
}

/** Fails every read of Today from now on. */
const failToday = (page: Page) =>
  page.route("**/today", (route) => route.abort());

/** The next read of Today to fail; with polls held, the refresh a settlement asks for. */
const todayFails = (page: Page) =>
  page.waitForEvent("requestfailed", (r) =>
    new URL(r.url()).pathname.endsWith("/today"),
  );

/** A gate a route waits at until released, and whether a request reached it. */
function gate() {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  const state = { held: false, release };
  return {
    state,
    hold: async (route: Route) => {
      state.held = true;
      await opened;
      await route.fallback();
    },
  };
}

const threadOf = (f: Fixture) =>
  (f.db.prepare("SELECT threadId FROM tasks").get() as { threadId: string })
    .threadId;

test("a decision answered elsewhere shows once, with its accepted answer, even when Today's refresh fails", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [, train] = await askedThree(f, page);
  assert.ok(train);
  await todayWithPollsHeld(page);
  const card = page.locator(`#decision-${train}`);
  await card.getByLabel("Answer").fill("The 9:15");
  await failToday(page);
  await answerElsewhere(f, train, "The 7:40");
  const refreshFailed = todayFails(page);
  await card.getByRole("button", { name: "Answer" }).click();
  await refreshFailed;
  const elsewhere = page.locator(".decision-elsewhere");
  await elsewhere
    .getByText("Already answered elsewhere: Q1 · The 7:40.")
    .waitFor();
  assert.equal(await card.count(), 1);
  assert.equal(await elsewhere.locator(`#decision-${train}`).count(), 1);
  assert.equal(await card.getByLabel("Answer").inputValue(), "The 7:40");
});

test("a decision settled elsewhere at the revision Today listed still shows once", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [, train] = await askedThree(f, page);
  assert.ok(train);
  await todayWithPollsHeld(page);
  const listed = (
    await f.service.assistant.today(f.service.access())
  ).decisions.find((d) => d.id === train)?.revision;
  assert.ok(listed);
  // The reread reports it settled, at the same revision the listing showed it open.
  await page.route(`**/threads/${threadOf(f)}`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    for (const decision of body.thread.decisions)
      if (decision.id === train) decision.revision = listed;
    await route.fulfill({ response, json: body });
  });
  const card = page.locator(`#decision-${train}`);
  await card.getByLabel("Answer").fill("The 9:15");
  await failToday(page);
  await answerElsewhere(f, train, "The 7:40");
  const refreshFailed = todayFails(page);
  await card.getByRole("button", { name: "Answer" }).click();
  await refreshFailed;
  const elsewhere = page.locator(".decision-elsewhere");
  await elsewhere
    .getByText("Already answered elsewhere: Q1 · The 7:40.")
    .waitFor();
  assert.equal(await card.count(), 1);
  assert.equal(await elsewhere.locator(`#decision-${train}`).count(), 1);
});

test("a late reread after a conflict keeps another decision's unconfirmed answer and shows the conflicted one once", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [, train, day] = await askedThree(f, page);
  assert.ok(train && day);
  await todayWithPollsHeld(page);

  // The day's answer cannot be confirmed, so its card holds it for Retry.
  const dayCard = page.locator(`#decision-${day}`);
  await dayCard.getByLabel("Answer").fill("Monday");
  await page.route(`**/decisions/${day}/answer`, (route) => route.abort());
  await dayCard.getByRole("button", { name: "Answer" }).click();
  await dayCard.getByRole("button", { name: "Retry answer" }).waitFor();

  // The train conflicts, and its reread of the thread waits at the gate.
  const reread = gate();
  await page.route(`**/threads/${threadOf(f)}`, reread.hold);
  const trainCard = page.locator(`#decision-${train}`);
  await trainCard.getByLabel("Answer").fill("The 9:15");
  await answerElsewhere(f, train, "The 7:40");
  await trainCard.getByRole("button", { name: "Answer" }).click();
  await until(() => reread.state.held);

  // A poll lands first: the refreshed listing no longer has the train.
  const polled = page.waitForResponse(
    (r) => new URL(r.url()).pathname.endsWith("/today") && r.ok(),
  );
  await page.clock.runFor(5000);
  await polled;
  await until(async () => (await trainCard.count()) === 0);
  assert.equal(await dayCard.getByLabel("Answer").inputValue(), "Monday");

  const refreshed = page.waitForResponse(
    (r) => new URL(r.url()).pathname.endsWith("/today") && r.ok(),
  );
  reread.state.release();
  await refreshed;
  await page
    .locator(".decision-elsewhere")
    .getByText("Already answered elsewhere: Q1 · The 7:40.")
    .waitFor();
  assert.equal(await trainCard.count(), 1);
  assert.equal(await dayCard.getByLabel("Answer").inputValue(), "Monday");
  await dayCard.getByRole("button", { name: "Retry answer" }).waitFor();
});

test("a snoozed decision answered elsewhere leaves Snoozed when its earlier answer conflicts, even when Today's refresh fails", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [, train] = await askedThree(f, page);
  assert.ok(train);
  await todayWithPollsHeld(page);
  const card = page.locator(`#decision-${train}`);
  await card.getByLabel("Answer").fill("The 9:15");
  const sent = gate();
  await page.route(`**/decisions/${train}/answer`, sent.hold);
  await card.getByRole("button", { name: "Answer" }).click();
  await until(() => sent.state.held);

  // Elsewhere, it is snoozed, a poll moves it to Snoozed, and then it is answered.
  await f.service.assistant.snoozeDecision(
    train,
    { commandId: crypto.randomUUID(), until: Date.now() + 3_600_000 },
    f.service.access(),
    () => {},
  );
  const row = page
    .getByRole("region", { name: "Snoozed" })
    .locator(".snoozed-decision")
    .filter({ hasText: "Which train" });
  await page.clock.runFor(5000);
  await row.waitFor();
  await answerElsewhere(f, train, "The 7:40");

  await failToday(page);
  const refreshFailed = todayFails(page);
  sent.state.release();
  await refreshFailed;
  await page
    .locator(".decision-elsewhere")
    .getByText("Already answered elsewhere: Q1 · The 7:40.")
    .waitFor();
  assert.equal(await row.count(), 0);
  assert.equal(await page.locator(`#decision-${train}`).count(), 1);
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
  await until(
    () => f.db.prepare("SELECT id FROM questions").get() !== undefined,
  );
  await todayWithPollsHeld(page);
  const { id, taskId } = f.db
    .prepare("SELECT id, taskId FROM questions")
    .get() as { id: string; taskId: string };
  await failToday(page);
  f.runtime.reply(1, "Never mind the seat.");
  await untilTaskWorkSettles(f, taskId);

  const card = page.locator(`#decision-${id}`);
  const refreshFailed = todayFails(page);
  await card.getByRole("button", { name: "Dismiss" }).click();
  await refreshFailed;
  const elsewhere = page.locator(".decision-elsewhere");
  await elsewhere.getByText("Already withdrawn elsewhere.").waitFor();
  assert.equal(await card.count(), 1);
  assert.equal(await elsewhere.locator(`#decision-${id}`).count(), 1);
  await page.getByText("Nothing to decide.").waitFor();
});

const snoozeForAnHour = async (card: Locator) => {
  await card.locator('summary[aria-label="Snooze decision"]').click();
  await card.getByRole("button", { name: "For 1 hour" }).click();
};

test("a snoozed decision stays locked when a newer refresh supersedes its read, until a read that includes it applies", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [hotel, train] = await askedThree(f, page);
  assert.ok(hotel && train);
  await todayWithPollsHeld(page);
  // With polls held, the first read of Today is the refresh after the first snooze, the second the next.
  const first = gate();
  const second = gate();
  let reads = 0;
  await page.route("**/today", (route) =>
    // The page aborts the first read; the gate's fallback then has no request to continue.
    (reads++ === 0 ? first : second).hold(route).catch(() => {}),
  );
  const trainCard = page.locator(`#decision-${train}`);
  const hotelCard = page.locator(`#decision-${hotel}`);

  await snoozeForAnHour(trainCard);
  await until(() => first.state.held);
  const superseded = todayFails(page);
  await snoozeForAnHour(hotelCard);
  await superseded;
  await until(() => second.state.held);
  assert.ok(
    await trainCard.getByRole("button", { name: "Answer" }).isDisabled(),
  );
  assert.ok(
    await trainCard.getByRole("button", { name: /Dismiss/ }).isDisabled(),
  );

  second.state.release();
  const snoozed = page.getByRole("region", { name: "Snoozed" });
  await snoozed
    .locator(".snoozed-decision")
    .filter({ hasText: "Which train" })
    .waitFor();
  await snoozed
    .locator(".snoozed-decision")
    .filter({ hasText: "Which hotel" })
    .waitFor();
  first.state.release();
});

test("a snoozed decision unlocks when the refresh after its snooze fails", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [, train] = await askedThree(f, page);
  assert.ok(train);
  await todayWithPollsHeld(page);
  const card = page.locator(`#decision-${train}`);
  await card.getByLabel("Answer").fill("The 9:15");
  await page.route("**/today", (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: "{}" }),
  );
  // The clock is paused, so only the failed read can end the lock, not the poll-length timeout.
  const failed = page.waitForResponse(
    (r) => new URL(r.url()).pathname.endsWith("/today") && r.status() === 500,
  );
  await snoozeForAnHour(card);
  await failed;
  await until(
    async () =>
      !(await card.getByRole("button", { name: "Answer" }).isDisabled()),
  );
  assert.equal(await card.getByLabel("Answer").inputValue(), "The 9:15");
});
