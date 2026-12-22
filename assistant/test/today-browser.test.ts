import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Locator, Page, Request, Route } from "playwright";
import {
  browserTest as test,
  createFixture,
  type Fixture,
  signIn,
  signedInPage,
  until,
  untilTaskWorkSettles,
} from "./fixtures.js";

/** Opens a collapsed Today card by its title, as a person does before using what it hides. */
async function openCard(card: Locator) {
  const title = card.getByRole("heading").getByRole("button");
  if ((await title.getAttribute("aria-expanded")) === "false")
    await title.click();
}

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

test("Today counts the open decisions, then says when the next check-in is once none are open", async (t, browser) => {
  const now = Date.parse("2026-12-15T10:00:00Z"); // a Tuesday
  const f = await createFixture(
    t,
    {
      agent: { runtime: "claude" },
      attention: {
        checkIns: { weekdays: ["08:30", "13:00", "17:30"], timeZone: "UTC" },
      },
    },
    () => now,
  );
  const web = await f.startWeb();
  const page = await browser.newPage({
    timezoneId: "UTC",
    locale: "en-GB",
    viewport: { width: 1366, height: 900 },
  });
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  await page.clock.setFixedTime(now);
  await signIn(page, web, "/today");
  const ids = await askedThree(f, page);
  await page.getByRole("link", { name: "Today" }).click();
  const batch = page.locator(".today-batch");
  await batch.getByText("3 decisions").waitFor();

  await page
    .locator(`#decision-${ids[0]}`)
    .getByRole("button", { name: "Dismiss" })
    .click();
  // Each dismissal is sent once its 5-second Undo window ends.
  await batch.getByText("2 decisions").waitFor({ timeout: 10_000 });

  for (const id of ids.slice(1))
    await page
      .locator(`#decision-${id}`)
      .getByRole("button", { name: "Dismiss" })
      .click();
  await page
    .getByText("Nothing needs you until 13:00.")
    .waitFor({ timeout: 10_000 });
  assert.equal(await batch.count(), 0);

  // Without check-in times there is no next one to name; the next poll shows it.
  await f.configure({ agent: { runtime: "claude" } });
  await page.getByText("Nothing to decide.").waitFor({ timeout: 10_000 });
});

const focusedId = (page: Page) =>
  page.evaluate(() => document.activeElement?.id ?? "");

test("when a decision leaves Today, focus moves to the next, then the previous, then the Decisions heading", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [hotel, train, day] = await askedThree(f, page);
  await page.getByRole("link", { name: "Today" }).click();
  const decisions = page.locator(".decision-list .decision");
  await until(async () => (await decisions.count()) === 3);
  // The reply is reading, kept apart from the decisions.
  await page
    .getByRole("region", { name: "Reading" })
    .getByText("Three choices before I book.")
    .waitFor();

  // Answer the middle decision from the keyboard: focus moves to the next.
  const trainCard = page.locator(`#decision-${train}`);
  await openCard(trainCard);
  await trainCard.getByLabel("Answer").fill("The 9:15");
  await trainCard.getByRole("button", { name: "Answer", exact: true }).focus();
  await page.keyboard.press("Enter");
  await until(async () => (await focusedId(page)) === `decision-${day}`);
  await page
    .getByText("Answer recorded. Moved to the next decision.")
    .waitFor();
  assert.equal(await decisions.count(), 2);

  // Dismiss the last: no next, so focus moves to the previous. On its collapsed card, the title,
  // the action row's Answer… and Snooze come first.
  for (let i = 0; i < 4; i++) await page.keyboard.press("Tab");
  assert.equal(
    await page.evaluate(() => document.activeElement?.textContent),
    "Dismiss",
  );
  await page.keyboard.press("Enter");
  // Once the dismissal's Undo window ends.
  await until(
    async () => (await focusedId(page)) === `decision-${hotel}`,
    10_000,
  );
  await page
    .getByText("Decision dismissed. Moved to the next decision.")
    .waitFor();

  // One choice: custom text and an option exclude each other. Answer the only one left in your
  // own words: focus lands on the heading.
  const hotelCard = page.locator(`#decision-${hotel}`);
  await openCard(hotelCard);
  await hotelCard.getByText("Books 140 a night, free cancellation.").waitFor();
  await hotelCard
    .getByRole("button", { name: "Answer in your own words" })
    .click();
  const stationOption = hotelCard.getByLabel("Station Hotel"),
    harbourOption = hotelCard.getByLabel("Harbour Inn"),
    other = hotelCard.getByLabel("Your own words");
  assert.equal(await stationOption.isChecked(), true);
  await other.fill("The Harbour, late checkout");
  assert.equal(await stationOption.isChecked(), false);
  await harbourOption.check();
  assert.equal(await other.inputValue(), "");
  await other.fill("The Harbour, late checkout");
  assert.equal(await harbourOption.isChecked(), false);
  await hotelCard.getByRole("button", { name: "Answer", exact: true }).click();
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
    await settled.getByLabel("Your own words").inputValue(),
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
  await openCard(trainCard);
  await trainCard.getByLabel("Answer").fill("The 9:15");
  await answerElsewhere(f, train, "The 7:40");
  const refreshed = page.waitForResponse(
    (r) => new URL(r.url()).pathname.endsWith("/today") && r.ok(),
  );
  await trainCard.getByRole("button", { name: "Answer", exact: true }).click();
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
  await openCard(dayCard);
  await dayCard.getByLabel("Answer").fill("Monday");
  await answerElsewhere(f, day, "Sunday");
  await dayCard.getByRole("button", { name: "Answer", exact: true }).click();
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
  await openCard(card);
  await card.getByLabel("Answer").fill("The 9:15");
  // The send fails before it reaches the service, so the client cannot know its outcome.
  await page.route(`**/decisions/${train}/answer`, (route) => route.abort());
  await card.getByRole("button", { name: "Answer", exact: true }).click();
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
  // Past the snooze's 5-second Undo window.
  const snoozeResponse = (id: string) =>
    page.waitForResponse(
      (r) =>
        r.request().method() === "POST" && r.url().endsWith(`/${id}/snooze`),
      { timeout: 10_000 },
    );
  const card = page.locator(`#decision-${train}`);
  await openCard(card);
  await card.getByLabel("Answer").fill("The 9:15");

  // Reads of Today wait at the gate, polls included; only those after the snooze is sent count.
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
  // Flagged when the snooze is sent: the app's reread can reach the gate before its response does.
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith(`/${train}/snooze`))
      snoozed = true;
  });
  const response = snoozeResponse(train);
  await card.locator('summary[aria-label="Snooze decision"]').click();
  await card.getByRole("button", { name: "For 1 hour" }).click();
  await response;
  await until(() => held > 0);
  assert.equal(await card.getByLabel("Answer").inputValue(), "The 9:15");
  assert.ok(
    await card
      .getByRole("button", { name: "Answer", exact: true })
      .isDisabled(),
  );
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
  const answer = other.getByRole("button", { name: /^Answer/ });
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
  await openCard(page.locator(`#decision-${train}`));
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

  // Settling it here keeps focus on its card once the read shows the new disposition, after
  // the dismissal's Undo window.
  await card.getByRole("button", { name: "Dismiss" }).click();
  await until(
    async () =>
      (await page.evaluate(() =>
        document.activeElement?.getAttribute("data-status"),
      )) === "dismissed",
    10_000,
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
  await openCard(card);
  await card.getByRole("button", { name: "Answer in your own words" }).click();
  const option = card.getByLabel("Garden room"),
    other = card.getByLabel("Your own words");
  // The option named `other` and the custom text are separate controls.
  await option.check();
  await other.fill("The attic");
  assert.equal(await option.isChecked(), false);
  assert.equal(await other.inputValue(), "The attic");
  await card.getByRole("button", { name: "Dismiss" }).click();
  await page.getByText("Nothing to decide.").waitFor({ timeout: 10_000 });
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
  // The change stream would read Today too; held polls mean no read the test did not ask for.
  await page.route("**/api/assistant/v1/events", (route) => route.abort());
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
  await openCard(card);
  await card.getByLabel("Answer").fill("The 9:15");
  await failToday(page);
  await answerElsewhere(f, train, "The 7:40");
  const refreshFailed = todayFails(page);
  await card.getByRole("button", { name: "Answer", exact: true }).click();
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
  await openCard(card);
  await card.getByLabel("Answer").fill("The 9:15");
  await failToday(page);
  await answerElsewhere(f, train, "The 7:40");
  const refreshFailed = todayFails(page);
  await card.getByRole("button", { name: "Answer", exact: true }).click();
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
  await openCard(dayCard);
  await dayCard.getByLabel("Answer").fill("Monday");
  await page.route(`**/decisions/${day}/answer`, (route) => route.abort());
  await dayCard.getByRole("button", { name: "Answer", exact: true }).click();
  await dayCard.getByRole("button", { name: "Retry answer" }).waitFor();

  // The train conflicts, and its reread of the thread waits at the gate.
  const reread = gate();
  await page.route(`**/threads/${threadOf(f)}`, reread.hold);
  const trainCard = page.locator(`#decision-${train}`);
  await openCard(trainCard);
  await trainCard.getByLabel("Answer").fill("The 9:15");
  await answerElsewhere(f, train, "The 7:40");
  await trainCard.getByRole("button", { name: "Answer", exact: true }).click();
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
  await openCard(card);
  await card.getByLabel("Answer").fill("The 9:15");
  const sent = gate();
  await page.route(`**/decisions/${train}/answer`, sent.hold);
  await card.getByRole("button", { name: "Answer", exact: true }).click();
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
  const { refreshFailed } = await pastUndoWithPollsHeld(
    page,
    () => card.getByRole("button", { name: "Dismiss" }).click(),
    () => ({ refreshFailed: todayFails(page) }),
  );
  await refreshFailed;
  const elsewhere = page.locator(".decision-elsewhere");
  await elsewhere.getByText("Already withdrawn elsewhere.").waitFor();
  assert.equal(await card.count(), 1);
  assert.equal(await elsewhere.locator(`#decision-${id}`).count(), 1);
  await page.getByText("Nothing to decide.").waitFor();
});

/** Starts the card's snooze for an hour; it is sent once its 5-second Undo window ends. */
const snoozeForAnHour = async (card: Locator) => {
  await card.locator('summary[aria-label="Snooze decision"]').click();
  await card.getByRole("button", { name: "For 1 hour" }).click();
};

/**
 * With polls held, and the clock at one of Today's polls (each 5 seconds from its mount): runs
 * the Undo windows `start` opens half a poll on, so the poll within them reads Today first. Only
 * then is `after` set up, for the reads their commands ask for; resolves with what it set up once
 * the windows end.
 */
async function pastUndoWithPollsHeld<T>(
  page: Page,
  start: () => Promise<unknown>,
  after: () => T,
) {
  await page.clock.runFor(2500);
  await start();
  const polled = new Promise<void>((resolve) => {
    const done = (r: Request) => {
      if (!new URL(r.url()).pathname.endsWith("/today")) return;
      page.off("requestfinished", done).off("requestfailed", done);
      resolve();
    };
    page.on("requestfinished", done).on("requestfailed", done);
  });
  await page.clock.runFor(2500);
  await polled;
  const result = await after();
  await page.clock.runFor(2500);
  return result;
}

test("a snoozed decision stays locked when a newer refresh supersedes its read, until a read that includes it applies", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [hotel, train] = await askedThree(f, page);
  assert.ok(hotel && train);
  await todayWithPollsHeld(page);
  const first = gate();
  const second = gate();
  const trainCard = page.locator(`#decision-${train}`);
  const hotelCard = page.locator(`#decision-${hotel}`);

  // Both snoozes end their Undo windows together; the hotel's is held until the train's
  // refresh reaches its gate. Then, with polls held, the first read of Today is the refresh
  // after the train's snooze, the second the hotel's.
  const hotelSnooze = gate();
  await page.route(`**/decisions/${hotel}/snooze`, hotelSnooze.hold);
  await pastUndoWithPollsHeld(
    page,
    async () => {
      await snoozeForAnHour(trainCard);
      await snoozeForAnHour(hotelCard);
    },
    () => {
      let reads = 0;
      return page.route("**/today", (route) =>
        // The page aborts the first read; the gate's fallback then has no request to continue.
        (reads++ === 0 ? first : second).hold(route).catch(() => {}),
      );
    },
  );
  await until(() => first.state.held);
  const superseded = todayFails(page);
  hotelSnooze.state.release();
  await superseded;
  await until(() => second.state.held);
  assert.ok(
    await trainCard.getByRole("button", { name: /^Answer/ }).isDisabled(),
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
  await openCard(card);
  await card.getByLabel("Answer").fill("The 9:15");
  // The clock is paused, so only the failed read can end the lock, not the poll-length timeout.
  const { failed } = await pastUndoWithPollsHeld(
    page,
    () => snoozeForAnHour(card),
    async () => {
      await page.route("**/today", (route) =>
        route.fulfill({
          status: 500,
          contentType: "application/json",
          body: "{}",
        }),
      );
      return {
        failed: page.waitForResponse(
          (r) =>
            new URL(r.url()).pathname.endsWith("/today") && r.status() === 500,
        ),
      };
    },
  );
  await failed;
  await until(
    async () =>
      !(await card
        .getByRole("button", { name: "Answer", exact: true })
        .isDisabled()),
  );
  assert.equal(await card.getByLabel("Answer").inputValue(), "The 9:15");
});

/** A decision with one recommended option and one other, for the one-key answer. */
const recommended = (id: string, label: string, recommend: string | null) => ({
  form: {
    version: 1,
    questions: [
      {
        id,
        kind: "single-choice",
        label,
        required: true,
        customAllowed: false,
        ...(recommend ? { recommended: [recommend] } : {}),
        options: [
          { id: "merge", label: "Merge it", description: "Merges to main." },
          { id: "hold", label: "Hold off", description: "Keeps the branch." },
        ],
      },
    ],
  },
});

/** Counts the answers sent for each decision, as the browser sends them. */
function answersSent(page: Page) {
  const sent: string[] = [];
  page.on("request", (r) => {
    const match = /\/decisions\/([^/]+)\/answer$/.exec(
      new URL(r.url()).pathname,
    );
    if (r.method() === "POST" && match) sent.push(match[1]!);
  });
  return sent;
}

const isUndoFocused = (page: Page) =>
  page.evaluate(() => document.activeElement?.textContent === "Undo");

const snoozedUntil = (f: Fixture, id: string) =>
  (
    f.db.prepare("SELECT snoozedUntil FROM questions WHERE id = ?").get(id) as {
      snoozedUntil: number | null;
    }
  ).snoozedUntil;

const recorded = (f: Fixture, id: string) =>
  f.db
    .prepare("SELECT status, answers FROM questions WHERE id = ?")
    .get(id) as { status: string; answers: string | null };

test("Enter answers a decision with its recommended option after an undo window, then moves on", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [first, second] = await askedThree(f, page, [
    recommended("first", "Merge the release branch?", "merge"),
    recommended("second", "Ship the release?", "merge"),
  ]);
  assert.ok(first && second);
  const sent = answersSent(page);
  await page.getByRole("link", { name: "Today" }).click();
  const one = page.locator(`#decision-${first}`),
    two = page.locator(`#decision-${second}`);
  // The primary button names the answer, and the caption and shortcuts say how to use the keys.
  await one.getByRole("button", { name: "Merge it" }).waitFor();
  await two.getByRole("button", { name: "Merge it" }).waitFor();
  await page.getByText("J and K move between decisions").waitFor();
  assert.equal(await one.getAttribute("aria-keyshortcuts"), "J K P Enter 1 2");

  // J and K move between the cards, and stop at the ends.
  await one.focus();
  // From a control inside a card, K goes to that card first.
  await one.getByLabel("Hold off").focus();
  await page.keyboard.press("k");
  assert.equal(await focusedId(page), `decision-${first}`);
  await page.keyboard.press("j");
  assert.equal(await focusedId(page), `decision-${second}`);
  await page.keyboard.press("j");
  assert.equal(await focusedId(page), `decision-${second}`);
  await page.keyboard.press("k");
  assert.equal(await focusedId(page), `decision-${first}`);

  // Enter starts the window: announced, nothing sent, and a repeat neither sends nor restarts it.
  await page.keyboard.press("Enter");
  const notice = one.getByRole("status");
  await notice.getByText("Answering Merge it…").waitFor();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  // The notice takes the place of the row's buttons.
  assert.equal(await one.getByRole("button", { name: "Dismiss" }).count(), 0);
  assert.deepEqual(sent, []);
  assert.equal(recorded(f, first).status, "open");
  assert.equal(await focusedId(page), `decision-${first}`);

  // The window ends: recorded once with the recommended option, focus on the next decision.
  await until(
    async () => (await focusedId(page)) === `decision-${second}`,
    8000,
  );
  assert.deepEqual(sent, [first]);
  assert.deepEqual(JSON.parse(recorded(f, first).answers ?? "null"), {
    first: { optionIds: ["merge"], text: "" },
  });

  // The last one by keyboard too: focus is already on its card.
  await page.keyboard.press("Enter");
  await two.getByText("Answering Merge it…").waitFor();
  assert.equal(await focusedId(page), `decision-${second}`);
  await until(async () => (await focusedId(page)) === "today-decisions", 8000);
  assert.deepEqual(sent, [first, second]);
  assert.equal(recorded(f, second).status, "answered");
});

test("Undo or Escape in the window sends nothing and leaves the decision open on its card", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [id] = await askedThree(f, page, [
    recommended("only", "Merge the release branch?", "merge"),
  ]);
  assert.ok(id);
  const sent = answersSent(page);
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${id}`);
  await card.focus();

  for (const cancel of ["Undo", "Escape"]) {
    await page.keyboard.press("Enter");
    await card.getByText("Answering Merge it…").waitFor();
    if (cancel === "Undo") {
      // Undo is on the tab order past the card's controls.
      for (let i = 0; i < 5 && !(await isUndoFocused(page)); i++)
        await page.keyboard.press("Tab");
      assert.equal(await isUndoFocused(page), true);
      await page.keyboard.press("Enter");
    } else await page.keyboard.press("Escape");
    await card.getByText("Answering Merge it…").waitFor({ state: "detached" });
    assert.equal(await focusedId(page), `decision-${id}`);
    assert.equal(await card.getByLabel("Hold off").isEnabled(), true);
  }
  // Past the window both times: still open, nothing sent.
  await page.waitForTimeout(5500);
  assert.deepEqual(sent, []);
  assert.equal(recorded(f, id).status, "open");
  assert.equal(await card.getAttribute("data-status"), "open");

  // Leaving the page during a window started from the button sends nothing either.
  await card.getByRole("button", { name: "Merge it" }).click();
  await card.getByText("Answering Merge it…").waitFor();
  await page.getByRole("link", { name: "Threads" }).click();
  await page.waitForTimeout(5500);
  assert.deepEqual(sent, []);
  assert.equal(recorded(f, id).status, "open");
});

test("Snooze and Dismiss show their Undo in place of the action row, and Undo, Escape or leaving the page sends nothing", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [hotel] = await askedThree(f, page);
  assert.ok(hotel);
  const sent: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && /\/(snooze|dismiss)$/.test(r.url()))
      sent.push(r.url());
  });
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${hotel}`);
  const row = card.locator(".decision-actions");
  await card.getByRole("button", { name: "Dismiss" }).waitFor();
  const height = (await row.boundingBox())?.height;
  assert.ok(height);

  const starts = {
    Dismissing: () => card.getByRole("button", { name: "Dismiss" }).click(),
    Snoozing: () => snoozeForAnHour(card),
  };
  for (const [doing, start] of Object.entries(starts))
    for (const cancel of ["Undo", "Escape"]) {
      await start();
      const notice = card.getByText(new RegExp(`^${doing}.*…`));
      await notice.waitFor();
      // The notice replaces the row's buttons at the same height, and focus stays on the card.
      assert.equal((await row.boundingBox())?.height, height);
      assert.equal(
        await card.getByRole("button", { name: "Dismiss" }).count(),
        0,
      );
      assert.equal(await focusedId(page), `decision-${hotel}`);
      if (cancel === "Undo")
        await card.getByRole("button", { name: "Undo" }).click();
      else await page.keyboard.press("Escape");
      await notice.waitFor({ state: "detached" });
      assert.equal(await focusedId(page), `decision-${hotel}`);
      await card.getByRole("button", { name: "Dismiss" }).waitFor();
    }

  // Leaving the page during a window sends nothing either.
  await card.getByRole("button", { name: "Dismiss" }).click();
  await card.getByText("Dismissing…").waitFor();
  await page.getByRole("link", { name: "Threads" }).click();
  await page.waitForTimeout(5500);
  assert.deepEqual(sent, []);
  assert.equal(recorded(f, hotel).status, "open");
  assert.equal(snoozedUntil(f, hotel), null);
});

test("a snooze is recorded only once its five-second Undo window ends, and the thread view's Dismiss waits the same", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [hotel, train] = await askedThree(f, page);
  assert.ok(hotel && train);
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${hotel}`);
  await snoozeForAnHour(card);
  const text = await card.getByText(/^Snoozing until .+…/).innerText();
  await page.waitForTimeout(4000);
  assert.equal(snoozedUntil(f, hotel), null);
  await until(() => snoozedUntil(f, hotel) !== null, 3000);
  // The notice names the chosen time as the card shows a snoozed one.
  const at = snoozedUntil(f, hotel);
  assert.ok(at);
  const shown = await page.evaluate((at) => new Date(at).toLocaleString(), at);
  assert.ok(text.startsWith(`Snoozing until ${shown}…`), text);

  await page.getByRole("link", { name: "Threads" }).click();
  await page.getByRole("link", { name: "Plan the trip" }).click();
  const inThread = page.locator(`#decision-${train}`);
  await inThread.getByRole("button", { name: "Dismiss" }).click();
  await inThread.getByText("Dismissing…").waitFor();
  await page.waitForTimeout(4000);
  assert.equal(dismissedAt(f, train), null);
  await until(() => dismissedAt(f, train) !== null, 3000);
});

test("Enter does not answer a decision without one recommended option, or one whose choice changed", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [plain, changed] = await askedThree(f, page, [
    recommended("plain", "Merge the release branch?", null),
    recommended("changed", "Ship the release?", "merge"),
  ]);
  assert.ok(plain && changed);
  const sent = answersSent(page);
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${plain}`);
  // Collapsed, a decision that needs a choice opens on Enter, keeping focus on its card.
  await card.getByRole("button", { name: "Answer…" }).waitFor();
  assert.equal(await card.getAttribute("aria-keyshortcuts"), "J K P Enter 1 2");
  await card.focus();
  await page.keyboard.press("Enter");
  await card.getByRole("button", { name: "Answer", exact: true }).waitFor();
  assert.equal(await focusedId(page), `decision-${plain}`);
  assert.equal(await card.getAttribute("aria-keyshortcuts"), "J K P 1 2");
  await page.keyboard.press("Enter");
  // Chromium submits a form from Enter on a radio; the card must not.
  await card.getByLabel("Merge it").check();
  await page.keyboard.press("Enter");
  // The recommended decision once its choice is changed: Enter on its radio does nothing too.
  const other = page.locator(`#decision-${changed}`);
  await openCard(other);
  await other.getByLabel("Hold off").check();
  await page.keyboard.press("Enter");
  await other.focus();
  await page.keyboard.press("Enter");
  await other.getByRole("button", { name: "Answer", exact: true }).waitFor();
  await page.waitForTimeout(5500);
  assert.deepEqual(sent, []);
  assert.equal(recorded(f, plain).status, "open");
  assert.equal(recorded(f, changed).status, "open");
  assert.equal(await page.getByText(/Answering/).count(), 0);
});

/** A decision with three options, the first recommended, custom text allowed and tall evidence. */
const tall = (id: string) => ({
  form: {
    version: 1,
    questions: [
      {
        id,
        kind: "single-choice",
        label: "Merge the release branch?",
        required: true,
        customAllowed: true,
        recommended: ["merge"],
        options: [
          { id: "merge", label: "Merge it", description: "Merges to main." },
          { id: "hold", label: "Hold off", description: "Keeps the branch." },
          { id: "drop", label: "Drop it", description: "Deletes the branch." },
        ],
      },
    ],
  },
  evidence: Array.from({ length: 8 }, (_, i) => ({
    kind: "fact",
    label: `Check ${i + 1}`,
    value: "Passed on every platform. ".repeat(19),
  })),
});

/** Scrolls a card's last option into view: its heading is above the viewport, its action bar in it. */
async function barInViewPastEvidence(page: Page, card: Locator) {
  await card.getByLabel("Drop it").scrollIntoViewIfNeeded();
  const viewport = page.viewportSize()!;
  const heading = await card.getByRole("heading").boundingBox(),
    bar = await card.locator(".decision-actions").boundingBox();
  assert.ok(heading && bar);
  assert.ok(heading.y + heading.height < 0, "the heading scrolled away");
  assert.ok(bar.y >= 0 && bar.y + bar.height <= viewport.height);
}

/**
 * Scrolls an open Today card to its last option: the card, at most 640px and never taller than
 * the viewport, scrolls within itself past its heading, and its action row stays at its end, in
 * view.
 */
async function rowInViewPastEvidence(page: Page, card: Locator) {
  await card.getByLabel("Drop it").scrollIntoViewIfNeeded();
  const viewport = page.viewportSize()!;
  const box = await card.boundingBox(),
    heading = await card.getByRole("heading").boundingBox(),
    last = await card.getByLabel("Drop it").boundingBox(),
    row = await card.locator(".decision-actions").boundingBox();
  assert.ok(box && heading && last && row);
  assert.ok(box.height <= Math.min(640, viewport.height) + 1, "card height");
  assert.ok(heading.y + heading.height <= box.y, "the heading scrolled away");
  assert.ok(row.y >= 0 && row.y + row.height <= viewport.height, "row in view");
  assert.ok(box.y + box.height - (row.y + row.height) <= 16, "row at the end");
  assert.ok(last.y + last.height <= row.y, "last option above the row");
}

test("an open decision's action bar stays in view past tall evidence, and each of its actions works there", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [snoozed, dismissed] = await askedThree(f, page, [
    tall("snoozed"),
    tall("dismissed"),
  ]);
  assert.ok(snoozed && dismissed);
  const sent = answersSent(page);
  await page.setViewportSize({ width: 1366, height: 480 });
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${snoozed}`);
  await card.getByRole("button", { name: "Merge it" }).waitFor();
  await openCard(card);

  await rowInViewPastEvidence(page, card);
  const toggle = card.getByRole("button", { name: "Answer in your own words" });
  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");

  await rowInViewPastEvidence(page, card);
  await card.getByRole("button", { name: "Merge it" }).click();
  await card.getByText("Answering Merge it…").waitFor();
  await page.keyboard.press("Escape");
  await card.getByText("Answering Merge it…").waitFor({ state: "detached" });

  await rowInViewPastEvidence(page, card);
  await snoozeForAnHour(card);
  await until(() => snoozedUntil(f, snoozed) !== null, 10_000);

  // On a phone too.
  await page.setViewportSize({ width: 390, height: 600 });
  const other = page.locator(`#decision-${dismissed}`);
  await openCard(other);
  await rowInViewPastEvidence(page, other);
  await other.getByRole("button", { name: "Dismiss" }).click();
  await other.waitFor({ state: "detached", timeout: 10_000 });
  assert.notEqual(
    (
      f.db
        .prepare("SELECT dismissedAt FROM questions WHERE id = ?")
        .get(dismissed) as { dismissedAt: number | null }
    ).dismissedAt,
    null,
  );
  assert.deepEqual(sent, []);

  // In the thread view the bar holds too: at the viewport's bottom on a phone, where the page
  // scrolls, and at the reading pane's top on a wide screen.
  await page.getByRole("link", { name: "Threads" }).click();
  await page.getByRole("link", { name: "Plan the trip" }).click();
  const inThread = page.locator(`#decision-${snoozed}`);
  await inThread.getByRole("button", { name: "End snooze" }).waitFor();
  await barInViewPastEvidence(page, inThread);
  await page.setViewportSize({ width: 1366, height: 480 });
  await barInViewPastEvidence(page, inThread);
  const wideBar = await inThread.locator(".decision-actions").boundingBox();
  assert.ok(wideBar && wideBar.y < 100, "wide bar stays at the top");
});

test("keys 1 to 9 answer a lone single-choice decision with that option after the undo window", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [keyed, cancelled, multiple, several] = await askedThree(f, page, [
    recommended("keyed", "Merge the release branch?", "merge"),
    recommended("cancelled", "Ship the release?", "merge"),
    {
      form: {
        version: 1,
        questions: [
          {
            id: "platforms",
            kind: "multiple-choice",
            label: "Which platforms?",
            required: true,
            customAllowed: false,
            options: [
              { id: "mac", label: "macOS", description: "Builds for macOS." },
              { id: "linux", label: "Linux", description: "Builds for Linux." },
            ],
          },
        ],
      },
    },
    {
      form: {
        version: 1,
        questions: ["first", "second"].map((id) => ({
          id,
          kind: "single-choice",
          label: `Pick ${id}`,
          required: true,
          customAllowed: false,
          options: [
            { id: "yes", label: "Yes", description: "Goes ahead." },
            { id: "no", label: "No", description: "Stops here." },
          ],
        })),
      },
    },
  ]);
  assert.ok(keyed && cancelled && multiple && several);
  const sent = answersSent(page);
  await page.getByRole("link", { name: "Today" }).click();
  const one = page.locator(`#decision-${keyed}`),
    two = page.locator(`#decision-${cancelled}`);
  await one.getByRole("button", { name: "Merge it" }).waitFor();
  // Each option shows its key while keys choose them.
  assert.equal(await one.locator("label[data-key]").count(), 2);
  // The key is never part of the option's name.
  await openCard(one);
  await one.getByRole("radio", { name: "Hold off", exact: true }).waitFor();

  // A digit past the last option does nothing; 2 answers with Hold off after the window.
  await one.focus();
  await page.keyboard.press("3");
  assert.equal(await page.getByText(/Answering/).count(), 0);
  await page.keyboard.press("2");
  await one.getByText("Answering Hold off…").waitFor();
  assert.equal(await one.getByLabel("Hold off").isChecked(), true);
  await page.keyboard.press("1");
  await one.getByText("Answering Hold off…").waitFor();
  assert.deepEqual(sent, []);
  await until(
    async () => (await focusedId(page)) === `decision-${cancelled}`,
    8000,
  );
  assert.deepEqual(sent, [keyed]);
  assert.deepEqual(JSON.parse(recorded(f, keyed).answers ?? "null"), {
    keyed: { optionIds: ["hold"], text: "" },
  });

  // From a focused option too. Escape cancels: nothing sent, focus on the card, the chosen
  // option still chosen.
  await openCard(two);
  await two.getByRole("radio", { name: "Merge it" }).focus();
  await page.keyboard.press("2");
  await two.getByText("Answering Hold off…").waitFor();
  await page.keyboard.press("Escape");
  await two.getByText("Answering Hold off…").waitFor({ state: "detached" });
  assert.equal(await focusedId(page), `decision-${cancelled}`);
  assert.equal(await two.getByLabel("Hold off").isChecked(), true);

  // Undo after a digit cancels the same way.
  await page.keyboard.press("1");
  await two.getByText("Answering Merge it…").waitFor();
  await two.getByRole("button", { name: "Undo" }).click();
  await two.getByText("Answering Merge it…").waitFor({ state: "detached" });
  assert.equal(await focusedId(page), `decision-${cancelled}`);

  // With Ctrl, Alt or Meta held, or inside the open Snooze menu, a digit does nothing.
  for (const chord of ["Control+2", "Alt+2", "Meta+2"])
    await page.keyboard.press(chord);
  const snoozeMenu = two.locator('summary[aria-label="Snooze decision"]');
  await snoozeMenu.click();
  await two.getByRole("button", { name: "For 1 hour" }).focus();
  await page.keyboard.press("2");
  assert.equal(await page.getByText(/Answering/).count(), 0);
  await snoozeMenu.click();

  // Multiple choice and several questions have no keys; Enter opens them.
  for (const id of [multiple, several]) {
    const card = page.locator(`#decision-${id}`);
    assert.equal(await card.getAttribute("aria-keyshortcuts"), "J K P Enter");
    assert.equal(await card.locator("label[data-key]").count(), 0);
    await card.focus();
    await page.keyboard.press("1");
  }
  await page.waitForTimeout(5500);
  assert.deepEqual(sent, [keyed]);
  assert.equal(recorded(f, cancelled).status, "open");
  assert.equal(recorded(f, multiple).status, "open");
  assert.equal(recorded(f, several).status, "open");
});

test("digits typed into a decision's field or pressed in its peek are never an answer", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [id] = await askedThree(f, page, [tall("typed")]);
  assert.ok(id);
  const sent = answersSent(page);
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${id}`);
  await openCard(card);
  await card.getByRole("button", { name: "Answer in your own words" }).click();
  const field = card.getByLabel("Your own words");
  await page.keyboard.type("Wait 2 days");
  assert.equal(await field.inputValue(), "Wait 2 days");
  // Nor are digits pressed inside the card's thread peek.
  await card.focus();
  await page.keyboard.press("p");
  const peek = card.getByRole("region", { name: "Plan the trip" });
  await peek.getByRole("link", { name: "Open full thread" }).focus();
  await page.keyboard.press("2");
  await page.waitForTimeout(5500);
  assert.equal(await page.getByText(/Answering/).count(), 0);
  assert.deepEqual(sent, []);
});

test("Answer in your own words opens from the keyboard, focuses its field and keeps the draft when closed", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [id] = await askedThree(f, page, [tall("draft")]);
  assert.ok(id);
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${id}`);
  await openCard(card);
  const toggle = card.getByRole("button", { name: "Answer in your own words" });
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await card.getByLabel("Your own words").count(), 0);

  await toggle.focus();
  await page.keyboard.press("Enter");
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  const field = card.getByLabel("Your own words");
  assert.equal(
    await toggle.getAttribute("aria-controls"),
    await field.getAttribute("id"),
  );
  assert.equal(
    await field.evaluate((element) => element === document.activeElement),
    true,
  );
  await page.keyboard.type("Merge after the freeze");
  // Text is an ordinary answer, never the one-key recommended one.
  await card.getByRole("button", { name: "Answer", exact: true }).waitFor();

  await toggle.press("Space");
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await field.count(), 0);
  await card.getByRole("button", { name: "Answer", exact: true }).waitFor();
  // A digit never replaces the hidden draft, which is still the answer sent.
  await card.focus();
  await page.keyboard.press("2");
  assert.equal(await page.getByText(/Answering/).count(), 0);
  await toggle.press("Enter");
  assert.equal(await field.inputValue(), "Merge after the freeze");
  await toggle.press("Enter");
  await card.getByRole("button", { name: "Answer", exact: true }).click();
  await until(() => recorded(f, id).status === "answered");
  assert.deepEqual(JSON.parse(recorded(f, id).answers ?? "null"), {
    draft: { optionIds: [], text: "Merge after the freeze" },
  });
});

test("a hidden own-words draft shows a cue, and choosing an option offers it back", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [id] = await askedThree(f, page, [tall("draft")]);
  assert.ok(id);
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${id}`);
  await openCard(card);
  const toggle = card.getByRole("button", { name: "Answer in your own words" });
  assert.equal(
    await card.getByRole("button", { name: "draft kept" }).count(),
    0,
  );
  await toggle.click();
  await toggle.click();
  assert.equal(
    await card.getByRole("button", { name: "draft kept" }).count(),
    0,
  );
  await toggle.click();
  await card.getByLabel("Your own words").fill("Merge after the freeze");
  await toggle.click();
  await card.getByRole("button", { name: "draft kept" }).waitFor();

  const option = card.getByRole("radio").first();
  await option.check();
  await card.getByText("Your own words were cleared.").waitFor();
  await card.getByRole("button", { name: "Restore" }).click();
  assert.equal(await card.getByText("Your own words were cleared.").count(), 0);
  assert.equal(await option.isChecked(), false);
  assert.equal(
    await toggle.evaluate((element) => element === document.activeElement),
    true,
  );
  await card.getByRole("button", { name: "draft kept" }).waitFor();
  await card.getByRole("button", { name: "Answer", exact: true }).click();
  await until(() => recorded(f, id).status === "answered");
  assert.deepEqual(JSON.parse(recorded(f, id).answers ?? "null"), {
    draft: { optionIds: [], text: "Merge after the freeze" },
  });
});

test("a decision shows what the agent checked above its options, as text, with links only for http and https", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const hotel = {
    form: {
      version: 1,
      questions: [
        {
          id: "hotel",
          kind: "single-choice",
          label: "Which hotel should I book?",
          required: true,
          customAllowed: false,
          options: [
            {
              id: "station",
              label: "Station Hotel",
              description: "Books 120 a night.",
            },
          ],
        },
      ],
    },
    evidence: [
      {
        kind: "fact",
        label: "Rooms <b>x</b>",
        value: "Free on the 14th",
        status: "ok",
        checkedAt: "2026-12-15T09:00:00+00:00",
      },
      { kind: "fact", label: "Price", value: "Up 10 percent", status: "warn" },
      { kind: "fact", label: "Refund", value: "Not offered", status: "fail" },
      {
        kind: "source",
        label: "Booking terms",
        url: "https://example.com/terms",
        quote: "Non-refundable.",
      },
      { kind: "source", label: "Plain source" },
    ],
  };
  const [decision] = await askedThree(f, page, [hotel]);
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${decision}`);
  // The facts lead as a table; the sources follow in the Evidence list.
  const table = card.getByRole("table", { name: "Facts" });
  await table.waitFor();
  const facts = table.getByRole("row");
  assert.equal(await facts.count(), 3);
  // The label's markup is text, never parsed.
  await table.getByText("Rooms <b>x</b>").waitFor();
  assert.equal(await card.locator("b").count(), 0);
  assert.match(await facts.nth(0).innerText(), /OK/);
  assert.match(await facts.nth(0).innerText(), /checked/);
  assert.match(await facts.nth(1).innerText(), /Warning/);
  assert.match(await facts.nth(2).innerText(), /Failed/);
  // The facts are the collapsed card's main element; the rest shows once it opens.
  const evidence = card.getByRole("list", { name: "Evidence" });
  assert.equal(await evidence.count(), 0);
  await openCard(card);
  assert.equal(await evidence.locator("li").count(), 2);
  await evidence.getByText("Non-refundable.").waitFor();
  const link = evidence.getByRole("link", { name: "Booking terms" });
  assert.equal(await link.getAttribute("href"), "https://example.com/terms");
  assert.equal(await link.getAttribute("target"), "_blank");
  assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
  assert.equal(await evidence.getByRole("link").count(), 1);
  // Evidence comes after the facts and before the options it informs.
  const top = await table.boundingBox();
  const before = await evidence.boundingBox();
  const option = await card.getByLabel("Station Hotel").boundingBox();
  assert.ok(top && before && option && top.y < before.y && before.y < option.y);
});

test("a stored link that is not http or https never becomes an anchor", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [decision] = await askedThree(f, page, [
    {
      question: "Which train should I take?",
      evidence: [
        {
          kind: "source",
          label: "Timetable",
          url: "https://example.com/trains",
        },
      ],
    },
  ]);
  // Bypasses the tool's check, as a damaged or hand-edited row would.
  f.db
    .prepare("UPDATE questions SET evidence = ? WHERE id = ?")
    .run(
      JSON.stringify([
        { kind: "source", label: "Timetable", url: "javascript:alert(1)" },
      ]),
      decision!,
    );
  await page.getByRole("link", { name: "Today" }).click();
  await page.locator(`#decision-${decision}`).waitFor();
  assert.equal(await page.locator('a[href^="javascript:" i]').count(), 0);
  assert.equal(await page.getByText("Timetable").count(), 0);
});

test("a decision's lineage line names the choice it replaces and the watch that raised it, or only that it replaces one", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [hotel, train] = await askedThree(f, page);
  assert.ok(hotel && train);
  const earlier = crypto.randomUUID(),
    watch = crypto.randomUUID();
  // What the service sends; the API tests cover how it is read and redacted.
  await page.route("**/today", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    for (const decision of body.decisions) {
      const follows = {
        decisionId: earlier,
        threadId: decision.threadId,
        status: "answered",
        disposedAt: Date.parse("2026-12-12T12:00:00Z"),
      };
      if (decision.id === hotel) {
        decision.follows = {
          ...follows,
          form: decision.form,
          answers: { hotel: { optionIds: ["harbour"], text: "" } },
        };
        decision.watch = { id: watch, instruction: "Hotel prices\nDaily" };
      } else if (decision.id === train) {
        decision.follows = { ...follows, form: null, answers: null };
        decision.watch = { id: watch, instruction: null };
      }
    }
    await route.fulfill({ response, json: body });
  });
  await page.getByRole("link", { name: "Today" }).click();
  await openCard(page.locator(`#decision-${hotel}`));
  const answered = page.locator(`#decision-${hotel} .decision-lineage`);
  const choice = answered.getByRole("link", { name: /^Follows your / });
  await choice.waitFor();
  const day = await page.evaluate(
    (at) =>
      new Date(at).toLocaleDateString(undefined, {
        day: "numeric",
        month: "short",
      }),
    Date.parse("2026-12-12T12:00:00Z"),
  );
  assert.equal(
    await choice.textContent(),
    `Follows your ${day} choice: Harbour Inn`,
  );
  assert.equal(
    await choice.getAttribute("href"),
    `/threads/${threadOf(f)}?decision=${earlier}`,
  );
  assert.equal(
    await answered
      .getByRole("link", { name: "From watch: Hotel prices" })
      .getAttribute("href"),
    `/automations/${watch}`,
  );
  // A withheld earlier answer never shows; the link only says what it is.
  await openCard(page.locator(`#decision-${train}`));
  const withheld = page.locator(`#decision-${train} .decision-lineage`);
  assert.equal(
    await withheld
      .getByRole("link", { name: "Replaces an earlier decision" })
      .getAttribute("href"),
    `/threads/${threadOf(f)}?decision=${earlier}`,
  );
  await withheld.getByRole("link", { name: "From a watch" }).waitFor();
  // A decision with neither has no lineage line.
  assert.equal(await page.locator(".decision-lineage").count(), 2);
});

/** Counts reads of one thread, as the browser sends them. */
function threadReads(page: Page, threadId: string) {
  const reads: string[] = [];
  page.on("request", (r) => {
    if (new URL(r.url()).pathname.endsWith(`/threads/${threadId}`))
      reads.push(r.url());
  });
  return reads;
}

for (const { name, width } of [
  { name: "a side drawer", width: 1366 },
  { name: "a bottom sheet on a narrow screen", width: 700 },
])
  test(`Peek thread shows the thread in ${name}, read only when opened, and closing it returns focus to its card with the draft and scroll kept`, async (t, browser) => {
    const { f, page } = await signedInPage(t, browser);
    const [hotel, train, day] = await askedThree(f, page);
    assert.ok(hotel && train && day);
    await page.setViewportSize({ width, height: 600 });
    await page.getByRole("link", { name: "Today" }).click();
    const card = page.locator(`#decision-${train}`);
    await card.waitFor();
    // Recorded once Today shows: the thread page just left may still read on a change event.
    const reads = threadReads(page, threadOf(f));
    await openCard(card);
    await card.getByLabel("Answer").fill("The 9:15");
    await card.scrollIntoViewIfNeeded();
    const scrolled = await page.evaluate(() => window.scrollY);
    assert.deepEqual(reads, []);

    // By pointer: the button opens it beside Today or under the card, without leaving Today.
    const button = card.getByRole("button", { name: "Peek thread" });
    await button.click();
    const peek = card.getByRole("region", { name: "Plan the trip" });
    await peek.getByText("Three choices before I book.").waitFor();
    await peek.getByText("Which day should I return?").waitFor();
    assert.equal(await button.getAttribute("aria-expanded"), "true");
    assert.equal(reads.length, 1);
    assert.match(page.url(), /\/today$/);
    assert.equal(
      await peek.evaluate((e) => getComputedStyle(e).position),
      "fixed",
    );
    if (width <= 720) {
      const sheet = await peek.boundingBox();
      assert.ok(sheet);
      assert.ok(
        Math.abs(sheet.y + sheet.height - 600) < 1,
        "sheet at the bottom",
      );
    }
    assert.equal(
      await page.locator(".thread-peek-backdrop").isVisible(),
      width <= 720,
    );
    assert.equal(
      await peek
        .getByRole("link", { name: "Open full thread" })
        .getAttribute("href"),
      `/threads/${threadOf(f)}?decision=${train}`,
    );
    // Escape from the button closes it and returns to the card that opened it.
    await page.keyboard.press("Escape");
    await peek.waitFor({ state: "detached" });
    assert.equal(await focusedId(page), `decision-${train}`);
    assert.equal(await button.getAttribute("aria-expanded"), "false");

    // By keyboard: P on the focused card opens it, P again closes it, as does Escape.
    await page.keyboard.press("p");
    await peek.getByText("Three choices before I book.").waitFor();
    await page.keyboard.press("p");
    await peek.waitFor({ state: "detached" });
    await page.keyboard.press("p");
    await peek.waitFor();
    await page.keyboard.press("Escape");
    await peek.waitFor({ state: "detached" });
    assert.equal(await focusedId(page), `decision-${train}`);

    // Typed into a field, P is text: the peek stays shut.
    await card.getByLabel("Answer").press("End");
    await card.getByLabel("Answer").press("p");
    assert.equal(await card.getByLabel("Answer").inputValue(), "The 9:15p");
    assert.equal(await peek.count(), 0);
    assert.equal(await page.evaluate(() => window.scrollY), scrolled);
    assert.equal(
      await page.locator(`#decision-${day}`).getByLabel("Answer").inputValue(),
      "",
    );

    // Escape from inside the peek, too, returns to the card that opened it.
    await card.focus();
    await page.keyboard.press("p");
    await peek.getByRole("link", { name: "Open full thread" }).focus();
    await page.keyboard.press("Escape");
    await peek.waitFor({ state: "detached" });
    assert.equal(await focusedId(page), `decision-${train}`);
  });

test("on a phone the peek is a bottom sheet that Close, a backdrop tap and Escape dismiss, and Discuss in thread hands over to the composer", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [, train] = await askedThree(f, page);
  assert.ok(train);
  await page.setViewportSize({ width: 390, height: 700 });
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${train}`);
  await openCard(card);
  const peek = card.getByRole("region", { name: "Plan the trip" });
  const open = async () => {
    await card.getByRole("button", { name: "Peek thread" }).click();
    await peek.getByText("Three choices before I book.").waitFor();
  };
  const closed = async () => {
    await peek.waitFor({ state: "detached" });
    assert.equal(await focusedId(page), `decision-${train}`);
  };

  await open();
  await peek.getByRole("button", { name: "Close" }).click();
  await closed();

  await open();
  await page.mouse.click(195, 5);
  await closed();

  await open();
  await page.keyboard.press("Escape");
  await closed();

  await open();
  await peek.getByRole("button", { name: "Discuss in thread" }).click();
  await peek.waitFor({ state: "detached" });
  await until(
    async () => (await focusedId(page)) === `decision-${train}-discuss-message`,
  );
});

test("Escape during an answer's undo window cancels the answer before it closes the peek", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [id] = await askedThree(f, page, [
    recommended("only", "Merge the release branch?", "merge"),
  ]);
  assert.ok(id);
  const sent = answersSent(page);
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${id}`);
  await card.focus();
  await page.keyboard.press("p");
  const peek = card.getByRole("region", { name: "Plan the trip" });
  await peek.getByText("Three choices before I book.").waitFor();

  await page.keyboard.press("Enter");
  await card.getByText("Answering Merge it…").waitFor();
  await page.keyboard.press("Escape");
  await card.getByText("Answering Merge it…").waitFor({ state: "detached" });
  assert.equal(await peek.isVisible(), true);
  await page.keyboard.press("Escape");
  await peek.waitFor({ state: "detached" });
  assert.equal(await focusedId(page), `decision-${id}`);
  await page.waitForTimeout(5500);
  assert.deepEqual(sent, []);
  assert.equal(recorded(f, id).status, "open");
});

/** Starts a thread titled `text` whose agent asks each of `asks` in one turn, then replies. */
async function askedIn(
  f: Fixture,
  text: string,
  asks: readonly Record<string, unknown>[],
) {
  const turn = f.runtime.turns + 1;
  const { response } = await f.service.assistant.start(
    { commandId: randomUUID(), text },
    f.service.access(),
  );
  await until(() => f.runtime.turns === turn);
  const ids = asks.map((args) => {
    const asked = f.runtime.ask(turn, args);
    assert.equal(asked.success, true, asked.text);
    return /decision ([0-9a-f-]{36})/.exec(asked.text)?.[1] ?? "";
  });
  f.runtime.reply(turn, `Done with ${text}.`);
  await untilTaskWorkSettles(f, response.thread.tasks[0]?.id ?? "");
  return { threadId: response.thread.id, ids };
}

const shownOrder = (page: Page) =>
  page
    .locator(".decision-list .decision")
    .evaluateAll((cards) => cards.map((card) => card.id.slice(9)));

test("a thread's decisions group under its title, at-risk threads first, each settled on its own, and J and K walk every card", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const trip = await askedIn(f, "Plan the trip", [
    { question: "Which train should I take?" },
    { question: "Which day should I return?" },
    { question: "Which seat should I book?" },
  ]);
  const [boiler] = (
    await askedIn(f, "Fix the boiler", [
      {
        question: "Which engineer should come?",
        deadline: new Date(Date.now() + 60_000).toISOString(),
      },
    ])
  ).ids;
  const [dinner] = (
    await askedIn(f, "Book dinner", [{ question: "Which restaurant?" }])
  ).ids;
  const [train, day, seat] = trip.ids;
  assert.ok(boiler && dinner && train && day && seat);
  await page.reload();
  const group = page.getByRole("group", { name: "Plan the trip" });
  await group.getByText("3 decisions").waitFor();
  assert.equal(
    await group.getByRole("link", { name: "Open thread" }).getAttribute("href"),
    `/threads/${trip.threadId}`,
  );
  // One decision in a thread shows no group chrome; the at-risk thread comes first.
  assert.equal(await page.locator(".decision-thread[role=group]").count(), 1);
  assert.deepEqual(await shownOrder(page), [boiler, train, day, seat, dinner]);
  await page
    .locator(`#decision-${boiler}`)
    .getByText(/^▲ At risk · /)
    .waitFor();

  // J and K move between cards inside and across groups, in the order shown.
  await page.locator(`#decision-${boiler}`).focus();
  for (const id of [train, day, seat, dinner]) {
    await page.keyboard.press("j");
    assert.equal(await focusedId(page), `decision-${id}`);
  }
  for (const id of [seat, day]) {
    await page.keyboard.press("k");
    assert.equal(await focusedId(page), `decision-${id}`);
  }

  // Each grouped decision is answered, snoozed or dismissed on its own; focus moves to the next.
  const trainCard = page.locator(`#decision-${train}`);
  await openCard(trainCard);
  await trainCard.getByLabel("Answer").fill("The 9:15");
  await trainCard.getByRole("button", { name: "Answer", exact: true }).click();
  await until(async () => (await focusedId(page)) === `decision-${day}`);
  await group.getByText("2 decisions").waitFor();
  // The card left alone keeps its element, and its draft, when its group unwraps.
  const seatCard = page.locator(`#decision-${seat}`);
  await openCard(seatCard);
  await seatCard.getByLabel("Answer").fill("Aisle");
  await seatCard.evaluate((card) => {
    (card as HTMLElement & { kept?: boolean }).kept = true;
  });
  await snoozeForAnHour(page.locator(`#decision-${day}`));
  await until(
    async () => (await focusedId(page)) === `decision-${seat}`,
    10_000,
  );
  await page
    .getByText("Decision snoozed. Moved to the next decision.")
    .waitFor();
  assert.equal(await page.locator(".decision-thread[role=group]").count(), 0);
  assert.equal(
    await seatCard.evaluate(
      (card) => (card as HTMLElement & { kept?: boolean }).kept,
    ),
    true,
  );
  assert.equal(await seatCard.getByLabel("Answer").inputValue(), "Aisle");
  assert.equal(await focusedId(page), `decision-${seat}`);
  await seatCard.getByRole("button", { name: "Dismiss" }).click();
  await until(
    async () => (await focusedId(page)) === `decision-${dinner}`,
    10_000,
  );
  assert.deepEqual(await shownOrder(page), [boiler, dinner]);
  const { thread } = await f.service.assistant.read(
    trip.threadId,
    f.service.access(),
  );
  assert.deepEqual(
    thread.decisions.map((d) => [d.id, d.status, d.snoozedUntil !== null]),
    [
      [train, "answered", false],
      [day, "open", true],
      [seat, "dismissed", false],
    ],
  );
});

test("Discuss in thread sends a follow-up from the decision's card or peek, leaves the decision open, and carries its draft to the full thread", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const {
    threadId,
    ids: [merge],
  } = await askedIn(f, "Plan the trip", [
    recommended("only", "Merge the release branch?", "merge"),
  ]);
  assert.ok(merge);
  const sent = answersSent(page);
  await page.reload();
  const card = page.locator(`#decision-${merge}`);
  const field = card.getByLabel("Message");
  const fieldId = `decision-${merge}-discuss-message`;
  const composer = card.getByRole("region", { name: "Discuss in thread" });

  // Opened from the card, its field takes focus; J, K, P, digits and Enter are only text there.
  await openCard(card);
  await card.getByRole("button", { name: "Discuss in thread" }).click();
  await until(async () => (await focusedId(page)) === fieldId);
  await page.keyboard.type("Why 1 not 2? jkp");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Thanks");
  assert.equal(await field.inputValue(), "Why 1 not 2? jkp\nThanks");
  assert.equal(await focusedId(page), fieldId);
  await card.getByRole("button", { name: "Send" }).click();
  await until(() => f.runtime.turns === 2);
  await card.getByRole("status").getByText("Sent to the thread.").waitFor();
  assert.equal(
    await card
      .getByRole("status")
      .getByRole("link", { name: "Open thread" })
      .getAttribute("href"),
    `/threads/${threadId}`,
  );
  await page.waitForTimeout(5500);
  assert.deepEqual(sent, []);
  assert.equal(recorded(f, merge).status, "open");
  assert.equal(await card.getAttribute("data-status"), "open");
  const { thread } = await f.service.assistant.read(
    threadId,
    f.service.access(),
  );
  assert.deepEqual(
    thread.messages.filter((m) => m.author === "operator").map((m) => m.text),
    ["Plan the trip", "Why 1 not 2? jkp\nThanks"],
  );

  // From the peek it opens the same composer; a draft survives closing it.
  await card.focus();
  await page.keyboard.press("p");
  await card
    .getByRole("region", { name: "Plan the trip" })
    .getByRole("button", { name: "Discuss in thread" })
    .click();
  await until(async () => (await focusedId(page)) === fieldId);
  await page.keyboard.type("And the hotel?");
  // Asked again from the peek while open, its field takes focus again.
  const peekDiscuss = card
    .getByRole("region", { name: "Plan the trip" })
    .getByRole("button", { name: "Discuss in thread" });
  await card.focus();
  await peekDiscuss.click();
  await until(async () => (await focusedId(page)) === fieldId);
  await composer.getByRole("button", { name: "Close" }).click();
  await field.waitFor({ state: "detached" });
  await card.getByRole("button", { name: "Discuss in thread" }).first().click();
  assert.equal(await field.inputValue(), "And the hotel?");

  // Open full thread keeps the draft and focuses the thread's composer, with a quiet cue.
  const full = composer.getByRole("link", { name: "Open full thread" });
  assert.equal(
    await full.getAttribute("href"),
    `/threads/${threadId}?discuss=${merge}`,
  );
  await full.click();
  const followUp = page.getByRole("region", { name: "Follow up" });
  await followUp
    .getByText(
      "Discussing: Merge the release branch? Sending starts a follow-up; the decision stays open.",
    )
    .waitFor();
  await until(async () => (await focusedId(page)) === "thread-message");
  assert.equal(
    await followUp.getByLabel("Message").inputValue(),
    "And the hotel?",
  );
  assert.equal(recorded(f, merge).status, "open");
  assert.equal(new URL(page.url()).search, `?discuss=${merge}`);
});

for (const width of [390, 1366])
  test(`at ${width}px each Today card shows cab's frame and its body collapsed, and opens in place one at a time`, async (t, browser) => {
    const { f, page } = await signedInPage(t, browser);
    const [hotel, train, day] = await askedThree(f, page);
    assert.ok(hotel && train && day);
    await page.setViewportSize({ width, height: 800 });
    await page.getByRole("link", { name: "Today" }).click();
    const hotelCard = page.locator(`#decision-${hotel}`),
      trainCard = page.locator(`#decision-${train}`);
    const title = (card: Locator) =>
      card.getByRole("heading").getByRole("button");
    await title(hotelCard).waitFor();

    // One column of cards, each at most 352px wide.
    const boxes = await page
      .locator(".decision-list .decision")
      .evaluateAll((cards) =>
        cards.map((card) => card.getBoundingClientRect().toJSON()),
      );
    assert.equal(boxes.length, 3);
    for (const box of boxes) {
      assert.ok(box.width <= 352, `card width ${box.width}`);
      assert.equal(box.x, boxes[0].x);
    }

    // Collapsed: cab's frame, the title, the context line and the action row; no Open badge.
    const frame = hotelCard.locator(".decision-frame");
    await frame.getByText("cab", { exact: true }).waitFor();
    assert.equal(await frame.getByRole("link").count(), 0);
    assert.equal(await frame.getByText("no link here").count(), 0);
    assert.equal(await frame.locator("time").count(), 1);
    assert.equal(await hotelCard.getByText("Open", { exact: true }).count(), 0);
    assert.equal(await title(hotelCard).getAttribute("aria-expanded"), "false");
    await hotelCard.getByText("Both have rooms on the 14th.").waitFor();
    assert.equal(await hotelCard.getByRole("radio").count(), 0);
    for (const hidden of [
      "Answer in your own words",
      "Peek thread",
      "Discuss in thread",
    ])
      assert.equal(
        await hotelCard.getByRole("button", { name: hidden }).count(),
        0,
      );
    assert.equal(
      await hotelCard.getByRole("link", { name: "Open in thread" }).count(),
      0,
    );
    const actions = hotelCard.locator(".decision-actions");
    const position = () =>
      actions.evaluate((row) => getComputedStyle(row).position);
    // Only an open card's row sticks; a collapsed one never covers its own title.
    assert.equal(await position(), "relative");
    assert.deepEqual((await actions.innerText()).split("\n").filter(Boolean), [
      "Answer…",
      "Snooze",
      "Dismiss",
    ]);

    // The title opens the card in place: the whole title, options and links show.
    await title(hotelCard).click();
    assert.equal(await title(hotelCard).getAttribute("aria-expanded"), "true");
    await hotelCard.getByRole("radio", { name: "Harbour Inn" }).waitFor();
    await hotelCard.getByRole("button", { name: "Peek thread" }).waitFor();
    await hotelCard.getByRole("link", { name: "Open in thread" }).waitFor();
    await hotelCard
      .getByRole("button", { name: "Answer in your own words" })
      .waitFor();
    assert.equal(await position(), "sticky");
    const open = await hotelCard.boundingBox();
    assert.ok(open && open.height <= 640);

    // Answer… opens another card, closing this one, and focuses its field.
    await trainCard.getByRole("button", { name: "Answer…" }).click();
    assert.equal(await title(hotelCard).getAttribute("aria-expanded"), "false");
    assert.equal(await title(trainCard).getAttribute("aria-expanded"), "true");
    assert.equal(await focusedId(page), `decision-${train}-q0`);
    assert.equal(await hotelCard.getByRole("radio").count(), 0);
    // Closing keeps a draft, and the title closes it again.
    await trainCard.getByLabel("Answer").fill("The 9:15");
    await title(trainCard).click();
    assert.equal(await title(trainCard).getAttribute("aria-expanded"), "false");
    await title(trainCard).click();
    assert.equal(await trainCard.getByLabel("Answer").inputValue(), "The 9:15");

    // Discuss from the peek of a collapsed card opens it, with the composer focused.
    const dayCard = page.locator(`#decision-${day}`);
    await dayCard.focus();
    await page.keyboard.press("p");
    await dayCard
      .getByRole("region", { name: "Plan the trip" })
      .getByRole("button", { name: "Discuss in thread" })
      .click();
    await until(
      async () => (await focusedId(page)) === `decision-${day}-discuss-message`,
    );
    assert.equal(await title(dayCard).getAttribute("aria-expanded"), "true");
    assert.equal(await title(trainCard).getAttribute("aria-expanded"), "false");
  });

test("an update to an open Today card keeps it open, focused and the same element", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [, train] = await askedThree(f, page);
  assert.ok(train);
  // Each read after the flag shows the train at a newer revision, as an update would.
  let bump = 0;
  let served!: () => void;
  const updated = new Promise<void>((resolve) => {
    served = resolve;
  });
  await page.route("**/today", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const shown = bump;
    for (const decision of body.decisions)
      if (decision.id === train) decision.revision += shown;
    await route.fulfill({ response, json: body });
    if (shown) served();
  });
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${train}`);
  const title = card.getByRole("heading").getByRole("button");
  await title.click();
  assert.equal(await title.getAttribute("aria-expanded"), "true");
  await card.evaluate((element) => {
    (element as HTMLElement & { kept?: boolean }).kept = true;
  });
  await card.focus();

  bump = 1;
  await updated;
  // Let the read render.
  await page.waitForTimeout(200);
  assert.equal(
    await card.evaluate(
      (element) => (element as HTMLElement & { kept?: boolean }).kept,
    ),
    true,
  );
  assert.equal(await title.getAttribute("aria-expanded"), "true");
  assert.equal(await focusedId(page), `decision-${train}`);
});

const dismissedAt = (f: Fixture, id: string) =>
  (
    f.db.prepare("SELECT dismissedAt FROM questions WHERE id = ?").get(id) as {
      dismissedAt: number | null;
    }
  ).dismissedAt;

test("an update during a dismissal's Undo window ends it and sends nothing", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [, train] = await askedThree(f, page);
  assert.ok(train);
  const posted: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith(`/${train}/dismiss`))
      posted.push(r.url());
  });
  await todayWithPollsHeld(page);
  // Each read after the flag shows the train at a newer revision, as an update would.
  let bump = 0;
  await page.route("**/today", (route) =>
    (async () => {
      const response = await route.fetch();
      const body = await response.json();
      for (const decision of body.decisions)
        if (decision.id === train) decision.revision += bump;
      await route.fulfill({ response, json: body });
      // A read the page abandons (a newer refresh aborts it) has nothing left to fulfil.
    })().catch(() => {}),
  );
  const card = page.locator(`#decision-${train}`);

  // Half a poll on, so the poll within the window brings the update.
  await page.clock.runFor(2500);
  await card.getByRole("button", { name: "Dismiss" }).click();
  const notice = card.getByText("Dismissing…");
  await notice.waitFor();
  bump = 1;
  const updated = page.waitForResponse((r) =>
    new URL(r.url()).pathname.endsWith("/today"),
  );
  await page.clock.runFor(2500);
  await updated;
  await notice.waitFor({ state: "detached" });
  await card.getByRole("button", { name: "Dismiss" }).waitFor();

  // Past where the window would have ended: nothing sent, still open.
  await page.clock.runFor(5000);
  assert.deepEqual(posted, []);
  assert.equal(recorded(f, train).status, "open");
  assert.equal(dismissedAt(f, train), null);
});

test("an outside agent's update changes its open card in place, and ends the Undo window running on it or clears its unsent answer, saying why", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const { credential } = f.service.credentials.issue({
    name: "Fantasy football league captain bot",
    scope: "read-write",
  });
  const { assistant } = f.service;
  const { response } = await assistant.askFromOutside(
    credential.id,
    { commandId: randomUUID(), question: "Ship 4.2?", context: "Tests pass." },
    f.service.access(),
    () => {},
  );
  const { id } = response.decision;
  const posted: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().includes(`/decisions/${id}/`))
      posted.push(r.url());
  });
  await todayWithPollsHeld(page);
  const card = page.locator(`#decision-${id}`);
  await openCard(card);

  // Half a poll on, so the poll within the window brings the update.
  await page.clock.runFor(2500);
  await card.getByRole("button", { name: "Dismiss" }).click();
  const undoing = card.getByText("Dismissing…");
  await undoing.waitFor();
  await assistant.updateFromOutside(
    id,
    credential.id,
    {
      commandId: randomUUID(),
      question: "Ship 4.3?",
      context: "4.3 replaces 4.2.",
      deadline: new Date(Date.now() + 60 * 60_000).toISOString(),
    },
    f.service.access(),
    () => {},
  );
  await page.clock.runFor(2500);
  await card
    .getByRole("alert")
    .getByText(
      "This decision was updated, so your choice was cancelled and nothing was sent.",
    )
    .waitFor();
  await undoing.waitFor({ state: "detached" });
  // The same one card, still open, with the new content and when it changed.
  assert.equal(await page.locator(".decision-list .decision").count(), 1);
  const title = card.getByRole("heading").getByRole("button");
  assert.equal(await title.innerText(), "Ship 4.3?");
  assert.equal(await title.getAttribute("aria-expanded"), "true");
  await card.getByText("4.3 replaces 4.2.").waitFor();
  const frame = card.locator(".decision-frame");
  await frame.getByText(/^Updated /).waitFor();
  // Even an update from another day fits a phone's card beside the At risk chip.
  const time = frame.locator("time");
  const today = await time.innerText();
  f.db
    .prepare("UPDATE questions SET updatedAt = ? WHERE id = ?")
    .run(Date.now() - 3 * 24 * 60 * 60_000, id);
  await page.clock.runFor(5000);
  await until(async () => (await time.innerText()) !== today);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    const [chip, edge] = await Promise.all([
      frame.locator(".decision-chip").boundingBox(),
      card.boundingBox(),
    ]);
    assert.ok(chip && edge && chip.x + chip.width <= edge.x + edge.width);
  }

  // Past where the window would have ended: nothing was sent.
  await page.clock.runFor(5000);
  assert.deepEqual(posted, []);
  assert.equal(recorded(f, id).status, "open");
  assert.equal(dismissedAt(f, id), null);
  // A new choice starts a new window, without the old reason.
  await card.getByRole("button", { name: "Dismiss" }).click();
  await undoing.waitFor();
  assert.equal(await card.getByRole("alert").count(), 0);
  await card.getByRole("button", { name: "Undo" }).click();

  // An answer typed but not sent goes with the content it answered, and the card says so.
  const field = card.locator(".decision-form textarea");
  await field.fill("After the freeze");
  await assistant.updateFromOutside(
    id,
    credential.id,
    { commandId: randomUUID(), question: "Ship 4.4?" },
    f.service.access(),
    () => {},
  );
  await page.clock.runFor(5000);
  await card
    .getByRole("alert")
    .getByText("This decision was updated, so what you entered was cleared")
    .waitFor();
  assert.equal(await field.inputValue(), "");
  assert.deepEqual(posted, []);
});

test("Retry dismiss after an unconfirmed dismissal resends the same command at once, with no new Undo window", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [, train] = await askedThree(f, page);
  assert.ok(train);
  await todayWithPollsHeld(page);
  const card = page.locator(`#decision-${train}`);
  // The first send fails before it reaches the service, so its outcome is unknown.
  const bodies: unknown[] = [];
  let lose = true;
  await page.route(`**/decisions/${train}/dismiss`, (route) => {
    bodies.push(route.request().postDataJSON());
    if (lose) {
      lose = false;
      return route.abort();
    }
    return route.continue();
  });
  await card.getByRole("button", { name: "Dismiss" }).click();
  await card.getByText("Dismissing…").waitFor();
  await page.clock.runFor(5000);
  const retry = card.getByRole("button", { name: "Retry dismiss" });
  await retry.waitFor();
  assert.equal(bodies.length, 1);
  assert.equal(dismissedAt(f, train), null);

  // The clock stays paused: only a send at once, not a new window, can record it.
  await retry.click();
  assert.equal(await card.getByText("Dismissing…").count(), 0);
  await until(() => dismissedAt(f, train) !== null);
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[1], bodies[0]);
});

test("a fact table stays inside its Today card at every width, with long labels cut and short ones whole", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [id] = await askedThree(f, page, [
    {
      question: "Turn on evidence isolation?",
      evidence: [
        {
          kind: "fact",
          label: "CAB_ASSISTANT_EVIDENCE_ISOLATION",
          value: "On for live evidence runs",
        },
        {
          kind: "fact",
          label: "Check 1",
          value: "Passed on every platform. ".repeat(19),
        },
      ],
    },
  ]);
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${id}`);
  await card.getByRole("table", { name: "Facts" }).waitFor();
  for (const width of [320, 390, 1366]) {
    await page.setViewportSize({ width, height: 800 });
    const fit = await card.evaluate((element) => {
      const table = element.querySelector(".decision-facts")!;
      const short = [...table.querySelectorAll("th")].find(
        (th) => th.textContent === "Check 1",
      )!;
      const range = document.createRange();
      range.selectNodeContents(short);
      return {
        tableEnd: table.getBoundingClientRect().right,
        cardEnd: element.getBoundingClientRect().right,
        shortLines: new Set(
          [...range.getClientRects()].map((rect) => Math.round(rect.top)),
        ).size,
        pageFits:
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      };
    });
    assert.ok(fit.tableEnd <= fit.cardEnd, `table past the card at ${width}`);
    assert.equal(fit.shortLines, 1, `"Check 1" broken at ${width}`);
    assert.equal(fit.pageFits, true, `page scrolls sideways at ${width}`);
  }
});

test("a failed answer's alert in a tall open Today card comes into view above its action row", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const ids = await askedThree(f, page, [tall("wide"), tall("narrow")]);
  await page.getByRole("link", { name: "Today" }).click();
  for (const [index, width] of [1366, 390].entries()) {
    await page.setViewportSize({ width, height: 800 });
    const card = page.locator(`#decision-${ids[index]}`);
    await openCard(card);
    // From the card's top, where the alert at its end is out of sight.
    await card.evaluate((element) => element.scrollTo(0, 0));
    await page.route(`**/decisions/${ids[index]}/answer`, (route) =>
      route.abort(),
    );
    await card.getByRole("button", { name: "Answer with Merge it" }).click();
    const alert = card.getByRole("alert");
    await alert.waitFor({ timeout: 10_000 });
    const shown = await alert.boundingBox(),
      row = await card.locator(".decision-actions").boundingBox(),
      box = await card.boundingBox();
    assert.ok(shown && row && box);
    assert.ok(
      shown.y + shown.height <= row.y + 1,
      `alert ends at ${shown.y + shown.height}, row starts at ${row.y} at ${width}`,
    );
    assert.ok(shown.y >= box.y, `alert above the card at ${width}`);
  }
});

test("a snoozed decision is a Today card with its wake time and End snooze, unless at risk, when it stays in the main list", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [train, boiler] = (
    await askedIn(f, "Plan the trip", [
      { question: "Which train should I take?" },
      {
        question: "Which engineer should come?",
        deadline: new Date(Date.now() + 60_000).toISOString(),
      },
    ])
  ).ids;
  assert.ok(train && boiler);
  for (const id of [train, boiler])
    await f.service.assistant.snoozeDecision(
      id,
      { commandId: randomUUID(), until: Date.now() + 3_600_000 },
      f.service.access(),
      () => {},
    );
  await page.reload();
  const snoozed = page.getByRole("region", { name: "Snoozed" });
  const card = snoozed.getByRole("article", {
    name: "Which train should I take?",
  });
  // cab's frame with the Snoozed chip, the title alone, and End snooze as the only action.
  const frame = card.locator(".decision-frame");
  await frame.getByText("cab", { exact: true }).waitFor();
  await frame.getByText(/^◷ Snoozed · until /).waitFor();
  assert.equal(await card.locator(".decision-context").count(), 0);
  assert.deepEqual(
    await card.locator(".decision-actions").getByRole("button").allInnerTexts(),
    ["End snooze"],
  );

  // At risk despite its snooze: in the main list with the At risk chip, not under Snoozed.
  await page
    .locator(`#decision-${boiler}`)
    .getByText(/^▲ At risk · /)
    .waitFor();
  assert.equal(await snoozed.getByText("Which engineer").count(), 0);

  await card.getByRole("button", { name: "End snooze" }).click();
  await page.locator(`#decision-${train}`).waitFor();
  await snoozed.waitFor({ state: "detached" });
});

test("a reply not delivered is a Today card with its recorded answer, the failure, Copy reply and Done, and Done moves to the next reply", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const { credential } = f.service.credentials.issue({
    name: "Fantasy bot",
    scope: "read-write",
    apps: ["web"],
  });
  const ids: string[] = [];
  for (const question of ["First?", "Second?"]) {
    const { response } = await f.service.assistant.askFromOutside(
      credential.id,
      {
        commandId: randomUUID(),
        question,
        source: {
          app: "web",
          url: "https://example.com/",
          replyWebhook: "https://example.com/hook",
        },
      },
      f.service.access(),
      () => {},
    );
    await f.service.assistant.dismiss(
      response.decision.id,
      {
        commandId: randomUUID(),
        expectedRevision: response.decision.revision,
      },
      f.service.access(),
      () => {},
    );
    ids.push(response.decision.id);
  }
  // A revoked credential's reply fails at once; the second fails with a long reason.
  f.service.credentials.revoke(credential.id);
  await f.service.replies.deliver();
  const reason =
    "the webhook refused the reply (403): the credential no longer allows replies to this web source";
  f.db
    .prepare("UPDATE replies SET failure = ? WHERE decisionId = ?")
    .run(reason, ids[1]!);
  await page.reload();
  const [first, second] = ids.map((id) => page.locator(`#undelivered-${id}`));

  const card = first!.getByRole("article", { name: "First?" });
  const frame = card.locator(".decision-frame");
  await frame.getByRole("link", { name: "Fantasy bot", exact: true }).waitFor();
  await frame.getByText("✕ Reply not delivered").waitFor();
  await card.locator(".decision-recorded").getByText("Dismissed").waitFor();
  await card
    .locator(".decision-context")
    .getByText("Reply not delivered to Web: credential revoked")
    .waitFor();
  assert.deepEqual(
    await card.locator(".decision-actions").getByRole("button").allInnerTexts(),
    ["Copy reply", "Done"],
  );

  // A long failure wraps whole inside its card, never cut.
  const failure = second!.locator(".decision-context");
  await failure.getByText(`Reply not delivered to Web: ${reason}`).waitFor();
  assert.ok(
    await failure.evaluate(
      (line) =>
        line.scrollWidth <= line.clientWidth &&
        line.scrollHeight <= line.clientHeight,
    ),
  );

  await card.getByRole("button", { name: "Done" }).click();
  await first!.waitFor({ state: "detached" });
  assert.equal(
    await second!
      .locator(".decision-title")
      .evaluate((title) => title === document.activeElement),
    true,
  );
  await page
    .getByRole("status")
    .filter({ hasText: "Reply marked done. Moved to the next reply." })
    .waitFor({ state: "attached" });
});
