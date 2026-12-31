import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Browser, Locator, Page, Request, Route } from "playwright";
import type { Evidence } from "../server/questions.js";
import {
  browserTest as test,
  createFixture,
  type Fixture,
  signIn,
  signedInPage,
  until,
  untilTaskWorkSettles,
} from "./fixtures.js";
import {
  arrivalsWaitingNote,
  draftClearedNote,
} from "../web/src/decision-presentation.js";

/** Opens a decision at its own address by its row in Today's list, as a person does. */
async function openCard(card: Locator) {
  const id = (await card.getAttribute("id"))!.replace(/^decision-/, "");
  const page = card.page();
  if (new URL(page.url()).pathname !== `/today/${id}`) {
    const row = page.locator(`#today-row-${id}`);
    // On a phone a question hides the list: Back to it first.
    if (!(await row.isVisible())) await page.locator(".today-back").click();
    await row.waitFor();
    await row.click();
  }
  await card.waitFor();
  await settled(page);
}

/** Waits out a view transition, which applies its change a frame after it starts. */
const settled = (page: Page) =>
  page.waitForFunction(
    () => !document.documentElement.matches(":active-view-transition"),
    undefined,
    { polling: 50 },
  );

/** Every open decision Today holds, the one in its question pane and those mounted hidden. */
const openDecisions = (page: Page) =>
  page.locator('.today-detail > article[id^="decision-"]');

/** The app's Undo bar, shown while an action's window runs. */
const undoBar = (page: Page) => page.locator(".undo-bar[data-shown]");

/** Waits until no Undo window runs: every action started has been sent. */
const pastUndo = (page: Page) =>
  undoBar(page).waitFor({ state: "detached", timeout: 10_000 });

/** A second action this soon after one starts is taken for a double tap; tests wait it out. */
const afterTap = (page: Page) => page.waitForTimeout(600);

/** Sends a card's answer: its message bar's words, or its selections with Answer. */
async function sendAnswer(card: Locator) {
  const send = card.getByRole("button", { name: "Send", exact: true });
  if (await send.count()) await send.click();
  else await card.getByRole("button", { name: "Answer", exact: true }).click();
}

/** Sends a card's answer and waits until its 5-second Undo window has ended. */
async function answerPastUndo(card: Locator) {
  await sendAnswer(card);
  await undoBar(card.page()).waitFor();
  await pastUndo(card.page());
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

  // A dismissed decision leaves the count at once, while its Undo window runs.
  await page
    .locator(`#decision-${ids[0]}`)
    .getByRole("button", { name: "Dismiss" })
    .click();
  await batch.getByText("2 decisions").waitFor();

  // Each next decision opens as the one before leaves.
  for (const id of ids.slice(1)) {
    const card = page.locator(`#decision-${id}`);
    await card.waitFor();
    await afterTap(page);
    await card.getByRole("button", { name: "Dismiss" }).click();
    await card.waitFor({ state: "detached" });
  }
  await page.getByText("Nothing needs you until 13:00.").waitFor();
  assert.equal(await batch.count(), 0);
  // Each dismissal is sent once its 5-second Undo window ends.
  await pastUndo(page);
  await until(() =>
    ids.every(
      (id) =>
        f.db.prepare("SELECT dismissedAt FROM questions WHERE id = ?").get(id)
          ?.dismissedAt != null,
    ),
  );

  // Without check-in times there is no next one to name; the next poll shows it.
  await f.configure({ agent: { runtime: "claude" } });
  await page.getByText("Nothing needs you.").waitFor({ timeout: 10_000 });
});

const focusedId = (page: Page) =>
  page.evaluate(() => document.activeElement?.id ?? "");

test("when a decision leaves Today, focus moves to the next, then the previous, then the Decisions heading", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [hotel, train, day] = await askedThree(f, page);
  await page.getByRole("link", { name: "Today" }).click();
  const decisions = openDecisions(page);
  await until(async () => (await decisions.count()) === 3);
  // The reply is reading, kept apart from the decisions.
  await page
    .getByRole("region", { name: "Reading" })
    .getByText("Three choices before I book.")
    .waitFor();

  // Answer the middle decision from its message bar: Enter sends, and focus moves to the next
  // at once while the Undo window runs.
  const trainCard = page.locator(`#decision-${train}`);
  await openCard(trainCard);
  await trainCard.getByLabel("Answer").fill("The 9:15");
  await trainCard.getByLabel("Answer").press("Enter");
  await until(async () => (await focusedId(page)) === `decision-${day}`);
  // A visible line says where focus went; the Undo bar says what was answered.
  await page
    .locator(".today-status")
    .getByText("Moved to the next decision.", { exact: true })
    .waitFor();
  await undoBar(page).getByText("Answering “The 9:15”").waitFor();
  assert.equal(await decisions.count(), 2);
  assert.equal(new URL(page.url()).pathname, `/today/${day}`);

  // Dismiss the last from the keyboard: no next, so focus moves to the previous.
  const dayCard = page.locator(`#decision-${day}`);
  await afterTap(page);
  await dayCard.getByRole("button", { name: "Dismiss" }).focus();
  await page.keyboard.press("Enter");
  await until(async () => (await focusedId(page)) === `decision-${hotel}`);

  // Options are buttons, and own words go in the message bar. Answer the only one left in your
  // own words: focus lands on the heading.
  const hotelCard = page.locator(`#decision-${hotel}`);
  await openCard(hotelCard);
  await hotelCard.getByText("Books 140 a night, free cancellation.").waitFor();
  await hotelCard.getByRole("button", { name: "Harbour Inn" }).waitFor();
  const other = hotelCard.getByLabel("Your own words");
  await other.fill("The Harbour, late checkout");
  await afterTap(page);
  await hotelCard.getByRole("button", { name: "Send", exact: true }).click();
  await until(async () => (await focusedId(page)) === "today-heading");
  await page.getByText("No decisions left.", { exact: true }).waitFor();
  // Nothing is left to open, so the address is plain Today again.
  assert.equal(new URL(page.url()).pathname, "/today");
  await page.getByText("Nothing needs you.").waitFor();
  await pastUndo(page);

  // The thread keeps each question with its disposition.
  await page.getByRole("link", { name: "Threads" }).click();
  // A thread with no open decisions shows no count.
  const trip = page.getByRole("link", { name: "Plan the trip" });
  const tripRow = page.locator(".thread-row", { has: trip });
  await trip.waitFor();
  await until(
    async () => (await tripRow.getByText(/\bdecisions?$/).count()) === 0,
  );
  await trip.click();
  const history = page.locator(".thread-decisions .decision");
  await until(async () => (await history.count()) === 3);
  assert.deepEqual(
    await history.evaluateAll((cards) =>
      cards.map((card) => card.getAttribute("data-status")),
    ),
    ["answered", "answered", "dismissed"],
  );
  // The settled card, opened, shows the recorded answer, not the form's preselection.
  const settled = page.locator(`#decision-${hotel}`);
  await settled.locator("summary").first().click();
  await page.getByText("Recorded answer: The Harbour, late checkout").waitFor();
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
  await answerWithPollsHeld(page, trainCard);
  await elsewhere.getByText("Already answered elsewhere: The 7:40.").waitFor();
  await until(async () => (await focusedId(page)) === `decision-${day}`);
  assert.equal(
    await elsewhere.locator(".decision").getAttribute("data-status"),
    "answered",
  );
  assert.equal(await elsewhere.getByLabel("Answer").inputValue(), "The 7:40");
  // Focus moves as soon as the reread lands; settle the next one only once the refresh has too.
  await refreshed;
  // Its Answered row says this tab's answer was not the one sent.
  await page.getByRole("button", { name: "Answered 1" }).click();
  await page
    .locator(`[data-section="sent"] #today-row-${train}`)
    .getByText("Already answered elsewhere: The 7:40. Yours was not sent.")
    .waitFor();

  // A second conflict shows that decision's own accepted answer, not the first one's.
  const dayCard = page.locator(`#decision-${day}`);
  await openCard(dayCard);
  await dayCard.getByLabel("Answer").fill("Monday");
  await answerElsewhere(f, day, "Sunday");
  await answerWithPollsHeld(page, dayCard);
  await elsewhere.getByText("Already answered elsewhere: Sunday.").waitFor();
  await until(async () => (await focusedId(page)) === `decision-${hotel}`);
  assert.equal(await elsewhere.getByLabel("Answer").inputValue(), "Sunday");
});

test("an answer leaves Waiting for Answered, opens read-only with its thread link, and never counts as waiting", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [hotel, train, day] = await askedThree(f, page);
  assert.ok(hotel && train && day);
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${train}`);
  await openCard(card);
  await card.getByLabel("Answer").fill("The 9:15");
  await answerPastUndo(card);
  // Answered starts folded, saying how many it holds.
  const answered = page.getByRole("button", { name: "Answered 1" });
  await answered.waitFor();
  assert.equal(await answered.getAttribute("aria-expanded"), "false");
  const row = page.locator(`[data-section="sent"] #today-row-${train}`);
  assert.equal(await row.isVisible(), false);
  await answered.click();
  await row.locator(".today-row-answer svg").waitFor();
  assert.match(
    (await row.locator(".today-row-answer").textContent())!,
    /^The 9:15 · .+$/,
  );
  assert.equal(
    await page.locator(`[data-section="waiting"] #today-row-${train}`).count(),
    0,
  );
  await page.locator(".today-batch").getByText("2 decisions").waitFor();

  await row.click();
  await page.waitForURL(`**/today/${train}`);
  const sent = page.locator(`#decision-${train}`);
  await sent.waitFor();
  assert.equal(await sent.getAttribute("data-status"), "answered");
  assert.equal(
    await page
      .locator(".decision-sent")
      .getByRole("link", { name: "Open in thread" })
      .first()
      .getAttribute("href"),
    `/threads/${threadOf(f)}?decision=${train}`,
  );
  for (const name of ["Send", "Answer", "Dismiss", "Snooze"])
    assert.equal(
      await sent.getByRole("button", { name, exact: true }).count(),
      0,
      name,
    );

  // With only Answered and Reading left, nothing needs the operator.
  for (const id of [hotel, day]) {
    const open = page.locator(`#decision-${id}`);
    await openCard(open);
    await afterTap(page);
    await open.getByRole("button", { name: "Dismiss" }).click();
    await open.waitFor({ state: "detached" });
  }
  await page.getByText("Nothing needs you.").waitFor();
  assert.equal(await page.locator(".today-batch").count(), 0);
  assert.equal(await row.count(), 1);
});

test("an open answered question shows no deadline chip, and its address clears when it leaves Answered", async (t, browser) => {
  let now = Date.now();
  const f = await createFixture(t, { agent: { runtime: "claude" } }, () => now);
  const web = await f.startWeb();
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  await signIn(page, web, "/today");
  const {
    ids: [id],
  } = await askedIn(f, "Fix the boiler", [
    {
      question: "Which engineer should come?",
      deadline: new Date(now + 2 * 3_600_000).toISOString(),
    },
  ]);
  assert.ok(id);
  await answerElsewhere(f, id, "The first one");
  await page.goto(`${web.origin}/today/${id}`);
  const pane = page.locator(".decision-sent");
  await pane.locator(`#decision-${id}`).waitFor();
  assert.equal(await pane.locator(".decision-chip").count(), 0);

  // Past 24 hours it leaves Answered: the next read says so and clears the address.
  now += 24 * 3_600_000;
  await page
    .getByText("That question is no longer in Today.")
    .waitFor({ timeout: 10_000 });
  assert.equal(new URL(page.url()).pathname, "/today");
  assert.equal(await pane.count(), 0);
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
  await answerPastUndo(card);
  // It comes back to the list as Not confirmed, without moving the operator off the next one.
  const row = page.locator(`#today-row-${train}`);
  await row.getByText("Not confirmed").waitFor();
  assert.notEqual(new URL(page.url()).pathname, `/today/${train}`);
  await openCard(card);
  await card.getByRole("button", { name: "Retry answer" }).waitFor();
  await card.getByText(/^Answering “The 9:15”: we couldn't confirm/).waitFor();
  // Retry or Discard; Dismiss and Snooze wait until the outcome is settled.
  assert.ok(await card.getByRole("button", { name: "Dismiss" }).isDisabled());
  await card.getByRole("button", { name: "Discard" }).waitFor();
  await page.unroute(`**/decisions/${train}/answer`);

  // The question becomes private: its form is withheld at the same revision.
  await f.secret("Which train should I take?");
  await card
    .getByText("Question withheld: cab can't show it safely.")
    .waitFor({ timeout: 10_000 });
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

test("a snoozed decision stays out of the list until Today refreshes after its snooze, and comes back if that refresh never lands", async (t, browser) => {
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
  const row = page.locator(`#today-row-${train}`);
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
  await snoozeForAnHour(card);
  await response;
  await until(() => held > 0);
  // Sent, it stays out of the list until the refresh shows where it went.
  assert.equal(await row.count(), 0);
  release();
  await page
    .getByRole("region", { name: "Snoozed" })
    .locator(".today-row")
    .filter({ hasText: "Which train" })
    .waitFor();
  await page.unroute("**/today");

  // A refresh that never settles must not hide the decision for good.
  const other = page.locator(`#decision-${hotel}`);
  await openCard(other);
  // Left pending on purpose: the page's read of Today never answers.
  await page.route("**/today", () => new Promise<void>(() => {}));
  const hung = snoozeResponse(hotel);
  await afterTap(page);
  await snoozeForAnHour(other);
  await hung;
  const hotelRow = page.locator(`#today-row-${hotel}`);
  assert.equal(await hotelRow.count(), 0);
  await hotelRow.waitFor({ timeout: 10_000 });
  // The service did record it.
  assert.ok(snoozedUntil(f, hotel));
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
  // The option named `other` and the custom text are separate controls.
  await card.getByRole("button", { name: "Garden room" }).waitFor();
  const other = card.getByLabel("Your own words");
  await other.fill("The attic");
  assert.equal(await other.inputValue(), "The attic");
  await card.getByRole("button", { name: "Dismiss" }).click();
  await page.getByText("Nothing needs you.").waitFor();
  await pastUndo(page);
  await page.getByRole("link", { name: "Threads" }).click();
  await page.getByRole("link", { name: "Plan the trip" }).click();
  const settled = page.locator(`#decision-${room}`);
  await settled.locator("summary").first().click();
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
  await page.locator(".today-row").first().waitFor();
}

/** Fails every read of Today from now on. */
const failToday = (page: Page) =>
  page.route("**/today", (route) => route.abort());

/** The next read of Today to fail; with polls held, the refresh a settlement asks for. */
const todayFails = (page: Page) =>
  page.waitForEvent("requestfailed", (r) =>
    new URL(r.url()).pathname.endsWith("/today"),
  );

/**
 * With polls held, sends the card's answer and runs its Undo window out. The poll due meanwhile fails
 * before the answer goes on, so Today is still as the test left it when the answer lands.
 */
async function answerWithPollsHeld(page: Page, card: Locator) {
  const answer = gate();
  const noPoll = (route: Route) => route.abort();
  await page.route("**/decisions/*/answer", answer.hold);
  await page.route("**/today", noPoll);
  const failed = todayFails(page);
  await sendAnswer(card);
  await page.clock.runFor(5000);
  await failed;
  await until(() => answer.state.held);
  await page.unroute("**/today", noPoll);
  answer.state.release();
}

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
  await answerWithPollsHeld(page, card);
  await refreshFailed;
  const elsewhere = page.locator(".decision-elsewhere");
  await elsewhere.getByText("Already answered elsewhere: The 7:40.").waitFor();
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
  await answerWithPollsHeld(page, card);
  await refreshFailed;
  const elsewhere = page.locator(".decision-elsewhere");
  await elsewhere.getByText("Already answered elsewhere: The 7:40.").waitFor();
  assert.equal(await card.count(), 1);
  assert.equal(await elsewhere.locator(`#decision-${train}`).count(), 1);
});

test("a late reread after a conflict keeps another decision's unconfirmed answer and shows the conflicted one once", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [, train, day] = await askedThree(f, page);
  assert.ok(train && day);
  await todayWithPollsHeld(page);

  // The day's answer cannot be confirmed, so it comes back for Retry.
  const dayCard = page.locator(`#decision-${day}`);
  await openCard(dayCard);
  await dayCard.getByLabel("Answer").fill("Monday");
  await page.route(`**/decisions/${day}/answer`, (route) => route.abort());
  await answerWithPollsHeld(page, dayCard);
  await page.locator(`#today-row-${day}`).getByText("Not confirmed").waitFor();

  // The train conflicts, and its reread of the thread waits at the gate.
  const reread = gate();
  await page.route(`**/threads/${threadOf(f)}`, reread.hold);
  const trainCard = page.locator(`#decision-${train}`);
  await openCard(trainCard);
  await trainCard.getByLabel("Answer").fill("The 9:15");
  await answerElsewhere(f, train, "The 7:40");
  await answerWithPollsHeld(page, trainCard);
  await until(() => reread.state.held);

  // A poll lands first: the refreshed listing no longer has the train.
  const polled = page.waitForResponse(
    (r) => new URL(r.url()).pathname.endsWith("/today") && r.ok(),
  );
  await page.clock.runFor(5000);
  await polled;
  await until(async () => (await trainCard.count()) === 0);
  await openCard(dayCard);
  await dayCard.getByRole("button", { name: "Retry answer" }).waitFor();

  const refreshed = page.waitForResponse(
    (r) => new URL(r.url()).pathname.endsWith("/today") && r.ok(),
  );
  reread.state.release();
  await refreshed;
  await page
    .locator(".decision-elsewhere")
    .getByText("Already answered elsewhere: The 7:40.")
    .waitFor();
  assert.equal(await trainCard.count(), 1);
  await dayCard.getByRole("button", { name: "Retry answer" }).waitFor();
});

test("a decision snoozed and answered elsewhere while its answer is sent shows once when that answer conflicts, even when Today's refresh fails", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [, train] = await askedThree(f, page);
  assert.ok(train);
  await todayWithPollsHeld(page);
  const card = page.locator(`#decision-${train}`);
  await openCard(card);
  await card.getByLabel("Answer").fill("The 9:15");
  const sent = gate();
  await page.route(`**/decisions/${train}/answer`, sent.hold);
  await answerWithPollsHeld(page, card);
  await until(() => sent.state.held);

  // Elsewhere, it is snoozed, a poll reads it under Snoozed, and then it is answered. While its
  // answer is sent it stays out of the list, wherever Today reads it.
  await f.service.assistant.snoozeDecision(
    train,
    { commandId: crypto.randomUUID(), until: Date.now() + 3_600_000 },
    f.service.access(),
    () => {},
  );
  const polled = page.waitForResponse(
    (r) => new URL(r.url()).pathname.endsWith("/today") && r.ok(),
  );
  await page.clock.runFor(5000);
  await polled;
  assert.equal(await page.locator(`#today-row-${train}`).count(), 0);
  await answerElsewhere(f, train, "The 7:40");

  await failToday(page);
  const refreshFailed = todayFails(page);
  sent.state.release();
  await refreshFailed;
  await page
    .locator(".decision-elsewhere")
    .getByText("Already answered elsewhere: The 7:40.")
    .waitFor();
  assert.equal(await page.locator(`#today-row-${train}`).count(), 0);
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
  // The refresh failed, so Today cannot say nothing needs you.
  assert.equal(await page.getByText("Nothing needs you.").count(), 0);
});

/** Starts the card's snooze for an hour; it is sent once its 5-second Undo window ends. */
const snoozeForAnHour = async (card: Locator) => {
  await card.locator('summary[aria-label="Snooze decision"]').click();
  await card.getByRole("menuitem", { name: "For 1 hour" }).click();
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

test("a snoozed decision stays out of the list when a newer refresh supersedes its read, until a read that includes it applies", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [hotel, train] = await askedThree(f, page);
  assert.ok(hotel && train);
  await todayWithPollsHeld(page);
  const first = gate();
  const second = gate();
  const trainCard = page.locator(`#decision-${train}`);
  const hotelCard = page.locator(`#decision-${hotel}`);

  // Both snoozes end their Undo windows close together; the hotel's is held until the train's
  // refresh reaches its gate. Then, with polls held, the first read of Today is the refresh
  // after the train's snooze, the second the hotel's.
  const hotelSnooze = gate();
  await page.route(`**/decisions/${hotel}/snooze`, hotelSnooze.hold);
  await pastUndoWithPollsHeld(
    page,
    async () => {
      await openCard(trainCard);
      await snoozeForAnHour(trainCard);
      // The train's Undo window runs on while the hotel is open, past the double-tap guard.
      await page.clock.runFor(600);
      await openCard(hotelCard);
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
  await page.clock.runFor(600);
  await until(() => first.state.held);
  const superseded = todayFails(page);
  hotelSnooze.state.release();
  await superseded;
  await until(() => second.state.held);
  assert.equal(await page.locator(`#today-row-${train}`).count(), 0);
  assert.equal(await page.locator(`#today-row-${hotel}`).count(), 0);

  second.state.release();
  const snoozed = page.getByRole("region", { name: "Snoozed" });
  await snoozed
    .locator(".today-row")
    .filter({ hasText: "Which train" })
    .waitFor();
  await snoozed
    .locator(".today-row")
    .filter({ hasText: "Which hotel" })
    .waitFor();
  first.state.release();
});

test("a snoozed decision comes back when the refresh after its snooze fails, its typed answer kept", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [, train] = await askedThree(f, page);
  assert.ok(train);
  await todayWithPollsHeld(page);
  const card = page.locator(`#decision-${train}`);
  await openCard(card);
  await card.getByLabel("Answer").fill("The 9:15");
  // The clock is paused, so only the failed read can end the wait, not the poll-length timeout.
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
  await page.locator(`#today-row-${train}`).waitFor();
  await openCard(card);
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
  // The first opens beside the list with its options as buttons, the recommended one marked; a
  // help button lists the keys.
  await one.getByRole("button", { name: "Merge it Recommended" }).waitFor();
  await page.locator("details.key-help").waitFor();
  assert.equal(await one.getAttribute("aria-keyshortcuts"), "J K Enter 1 2");

  // From page load, with nothing focused, J and K open the next and previous item, each at its
  // own address, and stop at the ends; the reply under Reading is the last item.
  assert.equal(await focusedId(page), "");
  await page.keyboard.press("j");
  await until(async () => (await focusedId(page)) === `decision-${second}`);
  assert.equal(new URL(page.url()).pathname, `/today/${second}`);
  await two.getByRole("button", { name: /^Merge it/ }).waitFor();
  assert.equal(await one.isVisible(), false);
  // From a control inside the open question too.
  await two.getByRole("button", { name: "Hold off" }).focus();
  await page.keyboard.press("j");
  await until(async () => (await focusedId(page)).startsWith("reading-"));
  await page.keyboard.press("j");
  assert.ok((await focusedId(page)).startsWith("reading-"));
  await page.keyboard.press("k");
  await until(async () => (await focusedId(page)) === `decision-${second}`);
  await page.keyboard.press("k");
  await until(async () => (await focusedId(page)) === `decision-${first}`);
  await page.keyboard.press("k");
  assert.equal(await focusedId(page), `decision-${first}`);

  // Enter starts the window: the Undo bar says so, the question leaves the list and focus moves
  // to the next at once. A repeat inside the double-tap guard answers nothing more.
  await page.keyboard.press("Enter");
  await undoBar(page).getByText("Answering “Merge it”").waitFor();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await until(async () => (await focusedId(page)) === `decision-${second}`);
  assert.equal(await page.locator(`#today-row-${first}`).count(), 0);
  assert.deepEqual(sent, []);
  assert.equal(recorded(f, first).status, "open");

  // The window ends: recorded once with the recommended option.
  await pastUndo(page);
  await until(() => sent.length === 1);
  assert.deepEqual(sent, [first]);
  assert.deepEqual(JSON.parse(recorded(f, first).answers ?? "null"), {
    first: { optionIds: ["merge"], text: "" },
  });

  // The last one by keyboard too: focus is already on its card.
  await page.keyboard.press("Enter");
  await undoBar(page).getByText("Answering “Merge it”").waitFor();
  await until(async () => (await focusedId(page)) === "today-heading");
  await pastUndo(page);
  await until(() => recorded(f, second).status === "answered");
  // The page's request event can reach the test after the service recorded the answer.
  await until(() => sent.length === 2);
  assert.deepEqual(sent, [first, second]);
});

test("Undo or Escape in the window sends nothing and reopens the decision on its card", async (t, browser) => {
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
    await undoBar(page).getByText("Answering “Merge it”").waitFor();
    await until(async () => (await focusedId(page)) === "today-heading");
    if (cancel === "Undo")
      await undoBar(page).getByRole("button", { name: "Undo" }).click();
    else await page.keyboard.press("Escape");
    await pastUndo(page);
    await until(async () => (await focusedId(page)) === `decision-${id}`);
    assert.equal(
      await card.getByRole("button", { name: "Hold off" }).isEnabled(),
      true,
    );
    await afterTap(page);
  }
  // Past the window both times: still open, nothing sent.
  await page.waitForTimeout(5500);
  assert.deepEqual(sent, []);
  assert.equal(recorded(f, id).status, "open");
  assert.equal(await card.getAttribute("data-status"), "open");

  // Leaving the page during a window started from the button no longer drops the answer: the
  // window runs on there and the answer is recorded.
  await card.getByRole("button", { name: /^Merge it/ }).click();
  await undoBar(page).waitFor();
  await page.getByRole("link", { name: "Threads" }).click();
  await until(() => recorded(f, id).status === "answered", 8000);
  // The page's request event can reach the test after the service recorded the answer.
  await until(() => sent.length > 0);
  assert.deepEqual(sent, [id]);
});

test("Snooze and Dismiss show their Undo in the app's Undo bar, Undo or Escape sends nothing, and leaving the page still records them", async (t, browser) => {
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
  await card.getByRole("button", { name: "Dismiss" }).waitFor();

  const starts = {
    Dismissing: () => card.getByRole("button", { name: "Dismiss" }).click(),
    Snoozing: () => snoozeForAnHour(card),
  };
  for (const [doing, start] of Object.entries(starts))
    for (const cancel of ["Undo", "Escape"]) {
      await start();
      await undoBar(page)
        .getByText(new RegExp(`^${doing} `))
        .waitFor();
      // The question leaves the list while its window runs.
      assert.equal(await page.locator(`#today-row-${hotel}`).count(), 0);
      if (cancel === "Undo")
        await undoBar(page).getByRole("button", { name: "Undo" }).click();
      else await page.keyboard.press("Escape");
      await pastUndo(page);
      await until(async () => (await focusedId(page)) === `decision-${hotel}`);
      await card.getByRole("button", { name: "Dismiss" }).waitFor();
      await afterTap(page);
    }
  await page.waitForTimeout(5500);
  assert.deepEqual(sent, []);

  // Leaving the page during a window: the window runs on, then the dismissal is recorded.
  await card.getByRole("button", { name: "Dismiss" }).click();
  await undoBar(page)
    .getByText(/^Dismissing /)
    .waitFor();
  await page.getByRole("link", { name: "Threads" }).click();
  await until(() => dismissedAt(f, hotel) !== null, 8000);
  assert.equal(snoozedUntil(f, hotel), null);
});

test("a snooze is recorded only once its five-second Undo window ends, and the thread view's Dismiss waits the same", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [hotel, train] = await askedThree(f, page);
  assert.ok(hotel && train);
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${hotel}`);
  await snoozeForAnHour(card);
  const text = await undoBar(page)
    .getByText(/^Snoozing until /)
    .innerText();
  await page.waitForTimeout(4000);
  assert.equal(snoozedUntil(f, hotel), null);
  await until(() => snoozedUntil(f, hotel) !== null, 3000);
  // The notice names the chosen time as the card shows a snoozed one.
  const at = snoozedUntil(f, hotel);
  assert.ok(at);
  const shown = await page.evaluate((at) => new Date(at).toLocaleString(), at);
  assert.ok(text.startsWith(`Snoozing until ${shown}`), text);

  await page.getByRole("link", { name: "Threads" }).click();
  await page.getByRole("link", { name: "Plan the trip" }).click();
  const inThread = page.locator(`#decision-${train}`);
  await inThread.getByRole("button", { name: "Dismiss" }).click();
  await undoBar(page)
    .getByText(/^Dismissing /)
    .waitFor();
  await page.waitForTimeout(4000);
  assert.equal(dismissedAt(f, train), null);
  await until(() => dismissedAt(f, train) !== null, 3000);
});

test("Enter on a decision without one recommended option goes to its first option, answering nothing", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [plain] = await askedThree(f, page, [
    recommended("plain", "Merge the release branch?", null),
  ]);
  assert.ok(plain);
  const sent = answersSent(page);
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${plain}`);
  await card.getByRole("button", { name: "Merge it" }).waitFor();
  assert.equal(await card.getAttribute("aria-keyshortcuts"), "J K Enter 1 2");
  assert.equal(await card.locator("[data-recommended]").count(), 0);
  await card.focus();
  await page.keyboard.press("Enter");
  assert.equal(await focusedId(page), `decision-${plain}-q0-option0`);
  await page.waitForTimeout(5500);
  assert.deepEqual(sent, []);
  assert.equal(recorded(f, plain).status, "open");
  assert.equal(await undoBar(page).count(), 0);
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

/** Scrolls a card's last option into view: its heading is above the viewport, its message bar in it. */
async function barInViewPastEvidence(page: Page, card: Locator) {
  await card.getByLabel("Drop it").scrollIntoViewIfNeeded();
  const viewport = page.viewportSize()!;
  const heading = await card.getByRole("heading").boundingBox(),
    bar = await card.locator(".decision-bottom").boundingBox();
  assert.ok(heading && bar);
  assert.ok(heading.y + heading.height < 0, "the heading scrolled away");
  assert.ok(bar.y >= 0 && bar.y + bar.height <= viewport.height);
}

/**
 * Scrolls Today's open question to its last option: its heading scrolls away under the pane's
 * top, and its message bar stays at the bottom of the pane, in view, below that option.
 */
async function rowInViewPastEvidence(page: Page, card: Locator) {
  await card.getByLabel("Drop it").scrollIntoViewIfNeeded();
  const viewport = page.viewportSize()!;
  const pane = await page.locator(".today-detail").boundingBox(),
    heading = await card.getByRole("heading").boundingBox(),
    last = await card.getByLabel("Drop it").boundingBox(),
    row = await card.locator(".decision-bottom").boundingBox();
  assert.ok(pane && heading && last && row);
  assert.ok(
    heading.y + heading.height <= Math.max(0, pane.y),
    "the heading scrolled away",
  );
  assert.ok(row.y >= 0 && row.y + row.height <= viewport.height, "row in view");
  // On a wide window the pane, on its sheet, ends just above the window's bottom.
  const bottom = Math.min(viewport.height, pane.y + pane.height);
  assert.ok(viewport.height - bottom <= 8, "the pane reaches the bottom");
  assert.ok(
    bottom - (row.y + row.height) <= 1,
    `row at the bottom: ${row.y + row.height} of ${bottom}`,
  );
  assert.ok(last.y + last.height <= row.y, "last option above the row");
}

test("an open decision's message bar stays in view past tall evidence, and its question can be answered, snoozed and dismissed there", async (t, browser) => {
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
  await card.getByRole("button", { name: /^Merge it/ }).waitFor();
  await openCard(card);

  await rowInViewPastEvidence(page, card);
  await card.getByLabel("Your own words").fill("Later");
  await rowInViewPastEvidence(page, card);
  await card.getByLabel("Your own words").fill("");
  await card.getByRole("button", { name: /^Merge it/ }).click();
  await undoBar(page).getByText("Answering “Merge it”").waitFor();
  await page.keyboard.press("Escape");
  await pastUndo(page);
  await card.waitFor();

  await rowInViewPastEvidence(page, card);
  await afterTap(page);
  await snoozeForAnHour(card);
  await until(() => snoozedUntil(f, snoozed) !== null, 10_000);

  // On a phone too short to pin the options, where Dismiss is under More in the header.
  await page.setViewportSize({ width: 390, height: 560 });
  const other = page.locator(`#decision-${dismissed}`);
  await openCard(other);
  await rowInViewPastEvidence(page, other);
  await page.locator('#shell-question summary[aria-label="More"]').click();
  await page.getByRole("menuitem", { name: "Dismiss" }).click();
  await other.waitFor({ state: "detached" });
  await until(() => dismissedAt(f, dismissed) !== null, 10_000);
  assert.deepEqual(sent, []);

  // On the thread page the bar holds too, at the bottom of what scrolls: the page on a phone,
  // the reading pane on a wide screen.
  await page
    .getByRole("navigation", { name: "Tabs" })
    .getByRole("link", { name: "Threads" })
    .click();
  await page.getByRole("link", { name: "Plan the trip" }).click();
  const inThread = page.locator(`#decision-${snoozed}`);
  await inThread.getByRole("button", { name: "End snooze" }).waitFor();
  await barInViewPastEvidence(page, inThread);
  await page.setViewportSize({ width: 1366, height: 480 });
  await barInViewPastEvidence(page, inThread);
  const wideBar = await inThread.locator(".decision-bottom").boundingBox(),
    last = await inThread.getByLabel("Drop it").boundingBox();
  assert.ok(wideBar && last && last.y + last.height <= wideBar.y, "bar below");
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
  await one.getByRole("button", { name: /^Merge it/ }).waitFor();
  // Each option shows its key while keys choose them; the key is never part of the option's name.
  assert.equal(await one.locator(".decision-key").count(), 2);
  await one.getByRole("button", { name: "Hold off", exact: true }).waitFor();
  assert.equal(await one.locator(".decision-key").first().isVisible(), true);

  // From page load, with nothing focused: a digit past the last option does nothing; 2 answers
  // with Hold off after the window, and the next question opens at once.
  assert.equal(await focusedId(page), "");
  await page.keyboard.press("3");
  assert.equal(await undoBar(page).count(), 0);
  await page.keyboard.press("2");
  await undoBar(page).getByText("Answering “Hold off”").waitFor();
  await until(async () => (await focusedId(page)) === `decision-${cancelled}`);
  assert.deepEqual(sent, []);
  await pastUndo(page);
  await until(() => sent.length === 1);
  assert.deepEqual(sent, [keyed]);
  assert.deepEqual(JSON.parse(recorded(f, keyed).answers ?? "null"), {
    keyed: { optionIds: ["hold"], text: "" },
  });

  // From a focused option too. Escape cancels: nothing sent, the question back with focus.
  await two.getByRole("button", { name: /^Merge it/ }).focus();
  await page.keyboard.press("2");
  await undoBar(page).getByText("Answering “Hold off”").waitFor();
  await page.keyboard.press("Escape");
  await pastUndo(page);
  await until(async () => (await focusedId(page)) === `decision-${cancelled}`);

  // Undo after a digit cancels the same way.
  await afterTap(page);
  await page.keyboard.press("1");
  await undoBar(page).getByText("Answering “Merge it”").waitFor();
  await undoBar(page).getByRole("button", { name: "Undo" }).click();
  await pastUndo(page);
  await until(async () => (await focusedId(page)) === `decision-${cancelled}`);

  // With Ctrl, Alt or Meta held, or inside the open Snooze menu, a digit does nothing.
  await afterTap(page);
  for (const chord of ["Control+2", "Alt+2", "Meta+2"])
    await page.keyboard.press(chord);
  const snoozeMenu = two.locator('summary[aria-label="Snooze decision"]');
  await snoozeMenu.click();
  await two.getByRole("menuitem", { name: "For 1 hour" }).focus();
  await page.keyboard.press("2");
  assert.equal(await undoBar(page).count(), 0);
  await page.keyboard.press("Escape");

  // Multiple choice and several questions have no keys; Enter goes to their first field.
  for (const id of [multiple, several]) {
    const card = page.locator(`#decision-${id}`);
    await openCard(card);
    assert.equal(await card.getAttribute("aria-keyshortcuts"), "J K Enter");
    assert.equal(await card.locator(".decision-key").count(), 0);
    if (id === multiple) {
      // A chosen checkbox shows a Check, and keeps its role and state.
      const mac = card.getByRole("checkbox", { name: "macOS" });
      const check = card.locator(".decision-check").first();
      assert.equal(await check.isVisible(), false);
      await mac.check();
      assert.equal(await check.isVisible(), true);
      await mac.uncheck();
    }
    await card.focus();
    await page.keyboard.press("1");
  }
  await page.waitForTimeout(5500);
  assert.deepEqual(sent, [keyed]);
  assert.equal(recorded(f, cancelled).status, "open");
  assert.equal(recorded(f, multiple).status, "open");
  assert.equal(recorded(f, several).status, "open");

  // Between 720 and 1099px, with focus in the open header Menu, a digit does nothing.
  await page.setViewportSize({ width: 834, height: 1112 });
  await page.goto(new URL(`/today/${cancelled}`, page.url()).href);
  await two.getByRole("button", { name: "Hold off", exact: true }).waitFor();
  await page.getByRole("button", { name: "Menu" }).click();
  await page
    .locator(".shell-menu")
    .getByRole("link", { name: "Threads" })
    .focus();
  await page.keyboard.press("2");
  await page.waitForTimeout(300);
  assert.equal(await undoBar(page).count(), 0);
  await page.keyboard.press("Escape");

  // Phones have no keys: options are plain buttons.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(new URL(`/today/${cancelled}`, page.url()).href);
  await two.getByRole("heading").waitFor();
  assert.equal(await two.locator(".decision-key").first().isVisible(), false);
  assert.equal(
    await two
      .getByRole("button", { name: "Hold off", exact: true })
      .isVisible(),
    true,
  );
});

test("a question's options stay at the bottom of its pane, in view, however far its body scrolls", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [id] = await askedThree(f, page, [tall("pinned")]);
  await page.setViewportSize({ width: 1366, height: 640 });
  await page.goto(new URL(`/today/${id}`, page.url()).href);
  const option = page
    .locator(`#decision-${id}`)
    .getByRole("button", { name: "Hold off", exact: true });
  const pane = page.locator(".today-detail");
  await option.waitFor();
  const inView = async () => {
    const [box, around] = await Promise.all([
      option.boundingBox(),
      pane.boundingBox(),
    ]);
    return (
      box!.y >= around!.y && box!.y + box!.height <= around!.y + around!.height
    );
  };
  assert.ok(await pane.evaluate((e) => e.scrollHeight > e.clientHeight));
  assert.ok(await inView());
  await pane.evaluate((e) => e.scrollTo(0, e.scrollHeight));
  assert.ok(await inView());
  // So its key answers from anywhere in the question.
  await pane.evaluate((e) => e.scrollTo(0, 0));
  await page.keyboard.press("2");
  await undoBar(page).getByText("Answering “Hold off”").waitFor();
});

/** Opens a question answered by a tap on one of `count` long options, at a window's size. */
async function openRoutes(
  t: TestContext,
  browser: Browser,
  count: number,
  evidence: Evidence,
) {
  const { f, page } = await signedInPage(t, browser);
  const { credential } = f.service.credentials.issue({
    name: "Build bot",
    scope: "read-write",
  });
  // A task for the question to be about, so it has an "About" link.
  const repository = "octo/routes";
  f.service.repositories.add(
    { name: repository, leadThread: "lead" },
    () => {},
  );
  const { task } = (
    await f.service.repositories.addTask(
      credential.id,
      { commandId: randomUUID(), repository, title: "Pick a route" },
      f.service.access(),
      () => {},
    )
  ).response;
  const { decision } = (
    await f.service.assistant.askFromOutside(
      credential.id,
      {
        commandId: randomUUID(),
        repositoryTaskId: task.id,
        form: {
          version: 1,
          questions: [
            {
              id: "route",
              kind: "single-choice",
              label: "Which route?",
              required: true,
              customAllowed: true,
              options: Array.from({ length: count }, (_, n) => ({
                id: `r${n}`,
                label: `Route ${n}`,
                description:
                  "The long way round, past the harbour and the station. ".repeat(
                    3,
                  ),
              })),
            },
          ],
        },
        evidence,
      },
      f.service.access(),
      () => {},
    )
  ).response;
  return {
    page,
    card: page.locator(`#decision-${decision.id}`),
    openAt: async (width: number, height: number) => {
      await page.setViewportSize({ width, height });
      await page.goto(new URL(`/today/${decision.id}`, page.url()).href);
    },
  };
}

/** The gap between two boxes, the second below; negative where it overlaps the first. */
async function gap(above: Locator, below: Locator) {
  const [top, bottom] = await Promise.all([
    above.boundingBox(),
    below.boundingBox(),
  ]);
  return bottom!.y - (top!.y + top!.height);
}

test("a focused link in a question is never hidden behind its pinned answers", async (t, browser) => {
  const { page, card, openAt } = await openRoutes(t, browser, 3, [
    ...[1, 2, 3].map((n) => ({
      kind: "fact" as const,
      label: `Check ${n}`,
      value: "It passed after a long wait. ".repeat(8),
    })),
    ...[1, 2, 3, 4, 5].map((n) => ({
      kind: "source" as const,
      label: `Report ${n}`,
      url: `https://example.com/${n}`,
    })),
  ]);
  for (const [width, height] of [
    [1366, 900],
    [1366, 640],
    [800, 768],
    [390, 844],
  ]) {
    await openAt(width!, height!);
    const more = card.getByText("5 more checks");
    await more.press("Enter");
    // Open in full, so there is room to scroll to each link.
    await page.waitForFunction(
      () =>
        getComputedStyle(
          document.querySelector(".decision-more[open]") as Element,
          "::details-content",
        ).overflow === "visible",
    );
    for (const name of [
      ...[1, 2, 3, 4, 5].map((n) => `Report ${n}`),
      "About: Pick a route",
    ]) {
      await page.keyboard.press("Tab");
      const link = card.getByRole("link", { name });
      assert.ok(
        await link.evaluate((e) => e === document.activeElement),
        `${name} at ${width}x${height}`,
      );
      assert.ok(
        (await gap(link, card.locator(".decision-answers"))) >= 0,
        `${name} at ${width}x${height}`,
      );
    }
  }
});

test("a focused option is clear of a tall draft's message bar, and focusing one in view leaves the question where it was", async (t, browser) => {
  const { page, card, openAt } = await openRoutes(
    t,
    browser,
    9,
    [1, 2, 3].map((n) => ({
      kind: "fact" as const,
      label: `Check ${n}`,
      value: "It passed after a long wait. ".repeat(8),
    })),
  );
  const field = card.getByLabel("Your own words"),
    title = card.getByRole("heading", { name: "Which route?" });
  for (const [width, height] of [
    [1366, 640],
    [390, 844],
  ]) {
    await openAt(width!, height!);
    await card.focus();
    const top = (await title.boundingBox())!.y;
    // Enter goes to the first option, as none is recommended.
    await page.keyboard.press("Enter");
    const first = card.getByRole("button", { name: /^Route 0/ });
    assert.ok(await first.evaluate((e) => e === document.activeElement));
    assert.equal((await title.boundingBox())!.y, top, `title at ${width}`);

    await field.fill("one\ntwo\nthree\nfour\nfive");
    // The grown bar is measured in the next frame.
    await until(() =>
      card
        .locator(".decision-bottom")
        .evaluate(
          (bar: HTMLElement) =>
            document.documentElement.style.getPropertyValue(
              "--message-bar-height",
            ) === `${bar.offsetHeight}px`,
        ),
    );
    await first.focus();
    for (let n = 0; n < 9; n++) {
      const option = card.getByRole("button", {
        name: new RegExp(`^Route ${n}`),
      });
      assert.ok(await option.evaluate((e) => e === document.activeElement));
      assert.ok(
        (await gap(option, card.locator(".decision-bottom"))) >= 0,
        `Route ${n} at ${width}x${height}`,
      );
      await page.keyboard.press("Tab");
    }
    assert.equal((await title.boundingBox())!.y, top, `title at ${width}`);
    await field.fill("");
  }
});

test("a text field reached by Tab in a form of several questions stays clear of its Answer bar while typed in", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const choice = {
    kind: "single-choice",
    required: true,
    customAllowed: false,
    options: ["North", "South", "East", "West"].map((label) => ({
      id: label.toLowerCase(),
      label,
      description: "Goes there.",
    })),
  };
  const [id] = await askedThree(f, page, [
    {
      form: {
        version: 1,
        questions: [
          { ...choice, id: "way", label: "Which area?" },
          {
            id: "why",
            kind: "free-text",
            label: "Why?",
            required: true,
          },
          {
            ...choice,
            id: "back",
            label: "Which one?",
            customAllowed: true,
          },
        ],
      },
      evidence: Array.from({ length: 5 }, (_, n) => ({
        kind: "fact",
        label: `Check ${n + 1}`,
        value: "Passed on every platform. ".repeat(12),
      })),
    },
  ]);
  const card = page.locator(`#decision-${id}`);
  for (const [width, height] of [
    [390, 844],
    [800, 768],
    [1366, 900],
  ]) {
    await page.setViewportSize({ width: width!, height: height! });
    await page.goto(new URL(`/today/${id}`, page.url()).href);
    const fields = card.locator("textarea, input[type=text]");
    await fields.first().waitFor();
    assert.equal(await fields.count(), 2);
    await card.focus();
    for (const field of await fields.all()) {
      const focused = () => field.evaluate((e) => e === document.activeElement);
      for (let n = 0; n < 12 && !(await focused()); n++)
        await page.keyboard.press("Tab");
      assert.ok(await focused());
      const clear = async (when: string) =>
        assert.ok(
          (await gap(field, card.locator(".decision-bottom"))) >= 0,
          `${when} at ${width}x${height}`,
        );
      await clear("focused");
      await page.keyboard.type("because");
      await clear("typed in");
      await field.fill("");
    }
  }
});

test("the Undo bar never covers the next question's pinned options", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const two = (id: string, customAllowed: boolean) => ({
    form: {
      version: 1,
      questions: [
        {
          id,
          kind: "single-choice",
          label: `Merge ${id}?`,
          required: true,
          customAllowed,
          options: ["Merge it", "Hold off"].map((label, n) => ({
            id: `o${n}`,
            label,
            description: `${label} and carry on.`,
          })),
        },
      ],
    },
  });
  const ids = await askedThree(f, page, [
    two("one", true),
    two("two", true),
    two("three", false),
    two("four", false),
  ]);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(new URL(`/today/${ids[0]}`, page.url()).href);
  const answer = (id: string) =>
    page
      .locator(`#decision-${id}`)
      .getByRole("button", { name: "Merge it" })
      .click();
  const clear = async (id: string, beside = false) => {
    const answers = page.locator(`#decision-${id} .decision-answers`);
    await answers.waitFor();
    await until(async () => {
      const [bar, box] = await Promise.all([
        undoBar(page).boundingBox(),
        answers.boundingBox(),
      ]);
      if (!bar || !box) return false;
      return beside
        ? bar.x + bar.width <= box.x
        : bar.y >= 60 && bar.y + bar.height <= box.y;
    });
  };
  await answer(ids[0]!);
  await clear(ids[1]!);
  await afterTap(page);
  await answer(ids[1]!);
  await clear(ids[2]!);
  // Beside them on a tablet.
  await page.setViewportSize({ width: 800, height: 768 });
  await clear(ids[2]!, true);
});

test("a question with room to spare shows every option before any scroll", async (t, browser) => {
  const { card, openAt } = await openRoutes(t, browser, 5, []);
  await openAt(800, 1000);
  const answers = card.locator(".decision-answers");
  await answers.waitFor();
  const { height, scrolls, blank } = await answers.evaluate((e) => ({
    height: e.clientHeight,
    scrolls: e.scrollHeight > e.clientHeight,
    blank:
      e.getBoundingClientRect().top -
      e.previousElementSibling!.getBoundingClientRect().bottom,
  }));
  assert.ok(height > 600, `${height}px`);
  assert.ok(!scrolls || blank < 40, `${blank}px blank above`);
});

test("a digit never answers with an option that is not on screen", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [id] = await askedThree(f, page, [tall("hidden")]);
  assert.ok(id);
  const sent = answersSent(page);
  // Short enough that the options start below the tall facts, out of view.
  await page.setViewportSize({ width: 1366, height: 480 });
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${id}`);
  await card.getByRole("button", { name: /^Merge it/ }).waitFor();
  await page.keyboard.press("2");
  assert.equal(await undoBar(page).count(), 0);
  // In view, the same key answers with it.
  await card.getByLabel("Hold off").scrollIntoViewIfNeeded();
  await page.keyboard.press("2");
  await undoBar(page).getByText("Answering “Hold off”").waitFor();
  await page.keyboard.press("Escape");
  await pastUndo(page);

  // Behind the phone's pinned header is out of view too.
  await page.setViewportSize({ width: 700, height: 320 });
  await page.goto(new URL(`/today/${id}`, page.url()).href);
  await card.getByLabel("Merge it").waitFor();
  // Room below, so the option can scroll up under the header.
  await page
    .locator(".today-detail")
    .evaluate((pane) => (pane.style.paddingBottom = "100vh"));
  const middle = await card
    .locator(".decision-option", { hasText: "Merge it" })
    .evaluate((option) => {
      const { top, height } = option.getBoundingClientRect();
      window.scrollBy(0, top + height / 2 - 25);
      const moved = option.getBoundingClientRect();
      return moved.top + moved.height / 2;
    });
  // Its middle is in the window, under the 60px header.
  assert.ok(middle > 0 && middle < 60, `${middle}`);
  await page.keyboard.press("1");
  assert.equal(await undoBar(page).count(), 0);

  // A phone's list shows no question: no digit or Enter reaches one.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(new URL("/today", page.url()).href);
  await page.locator(`#today-row-${id}`).waitFor();
  assert.equal(await card.isVisible(), false);
  for (const key of ["1", "2", "Enter"]) await page.keyboard.press(key);
  assert.equal(await undoBar(page).count(), 0);
  await page.waitForTimeout(5500);
  assert.deepEqual(sent, []);
});

test("digits typed into a decision's message bar are never an answer", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [id] = await askedThree(f, page, [tall("typed")]);
  assert.ok(id);
  const sent = answersSent(page);
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${id}`);
  await openCard(card);
  const field = card.getByLabel("Your own words");
  await field.focus();
  await page.keyboard.type("Wait 2 days");
  assert.equal(await field.inputValue(), "Wait 2 days");
  await page.waitForTimeout(5500);
  assert.equal(await undoBar(page).count(), 0);
  assert.deepEqual(sent, []);
});

test("own words in the message bar are never replaced by a key, and Enter in the bar sends them", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [id] = await askedThree(f, page, [tall("draft")]);
  assert.ok(id);
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${id}`);
  await openCard(card);
  const field = card.getByLabel("Your own words");
  // Nothing to send until something is written.
  assert.equal(
    await card.getByRole("button", { name: "Send", exact: true }).isDisabled(),
    true,
  );
  await field.fill("Merge after the freeze");
  // Escape leaves the bar for the card; neither a digit nor Enter replaces the words there.
  await field.press("Escape");
  assert.equal(await focusedId(page), `decision-${id}`);
  for (const key of ["2", "Enter"]) await page.keyboard.press(key);
  assert.equal(await undoBar(page).count(), 0);
  assert.equal(await field.inputValue(), "Merge after the freeze");
  await field.press("Enter");
  await undoBar(page).getByText("Answering “Merge after the freeze”").waitFor();
  await pastUndo(page);
  await until(() => recorded(f, id).status === "answered");
  assert.deepEqual(JSON.parse(recorded(f, id).answers ?? "null"), {
    draft: { optionIds: [], text: "Merge after the freeze" },
  });
});

test("Enter in an empty message bar does nothing, and Send answers an optional question blank", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [id] = await askedThree(f, page, [
    {
      form: {
        version: 1,
        questions: [
          {
            id: "note",
            kind: "free-text",
            label: "Anything else I should know?",
            required: false,
          },
        ],
      },
    },
  ]);
  assert.ok(id);
  const sent = answersSent(page);
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${id}`);
  await openCard(card);
  const field = card.getByRole("textbox", {
    name: "Anything else I should know?",
  });
  await card.focus();
  await page.keyboard.press("Enter");
  await field.waitFor();
  assert.equal(await focusedId(page), await field.getAttribute("id"));
  for (const text of ["", "   "]) {
    await field.fill(text);
    await field.press("Enter");
    assert.equal(await undoBar(page).count(), 0);
    assert.equal(await focusedId(page), await field.getAttribute("id"));
  }
  await page.waitForTimeout(5500);
  assert.deepEqual(sent, []);
  await field.fill("");
  await card.getByRole("button", { name: "Send", exact: true }).click();
  await undoBar(page).getByText("Answering with no answer").waitFor();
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
  // The facts lead; the rest waits behind a disclosure that counts it.
  const evidence = card.getByRole("list", { name: "Evidence" });
  assert.equal(await evidence.count(), 0);
  await card.getByText("2 more checks").click();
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

test("a Today question links what was last answered in its thread", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [hotel] = await askedThree(f, page);
  assert.ok(hotel);
  const earlier = crypto.randomUUID();
  // What the service sends; the API tests cover when it does.
  await page.route("**/today", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    for (const decision of body.decisions)
      if (decision.id === hotel)
        decision.earlier = {
          decisionId: earlier,
          disposedAt: Date.parse("2026-12-12T12:00:00Z"),
          form: decision.form,
          answers: { hotel: { optionIds: ["harbour"], text: "" } },
        };
    await route.fulfill({ response, json: body });
  });
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${hotel}`);
  const line = card.getByRole("link", {
    name: /^Earlier: you chose “Harbour Inn”, .*12/,
  });
  await line.waitFor({ state: "attached" });
  assert.equal(
    await line.getAttribute("href"),
    `/threads/${threadOf(f)}?decision=${earlier}`,
  );
  await openCard(card);
  assert.equal(await line.isVisible(), true);
  // The row's buttons line up.
  const top = (at: Locator) =>
    at.evaluate((e) => e.getBoundingClientRect().top);
  assert.equal(
    await top(card.locator('summary[aria-label="Snooze decision"]')),
    await top(card.getByRole("button", { name: "Dismiss" })),
  );
  assert.equal(await page.locator(".decision-earlier").count(), 1);
});

test("an answer typed but not sent survives following the card's links, and an update says it was cleared", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [hotel, train] = await askedThree(f, page);
  assert.ok(hotel && train);
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${train}`);
  const field = card.getByLabel("Answer");
  await openCard(card);
  await field.fill("The 9:15");
  await card.getByRole("link", { name: "Open in thread" }).click();
  // The thread's card for the same decision holds it too.
  await page.waitForURL(/\/threads\//);
  assert.equal(await field.inputValue(), "The 9:15");
  await page.goBack();
  // The card is open again, with its text.
  await field.waitFor();
  assert.equal(await field.inputValue(), "The 9:15");

  // Updated while Today is closed: the draft was for another version of the question.
  await page.getByRole("link", { name: "Threads" }).click();
  await page.waitForURL(/\/threads$/);
  f.db
    .prepare("UPDATE questions SET revision = revision + 1 WHERE id = ?")
    .run(train);
  await page.getByRole("link", { name: "Today" }).click();
  await openCard(card);
  await card.getByRole("alert").getByText(draftClearedNote).waitFor();
  assert.equal(await field.inputValue(), "");

  // An answered decision's draft goes with it.
  await field.fill("The 7:40");
  await answerPastUndo(card);
  await until(async () => (await card.count()) === 0);
  assert.deepEqual(
    await page.evaluate(() =>
      Object.keys(sessionStorage).filter((key) => key.includes("draft")),
    ),
    [],
  );
});

test("any answer waits out an Undo window, which Escape ends with nothing sent and the text kept", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [hotel, train] = await askedThree(f, page);
  assert.ok(hotel && train);
  const sent = answersSent(page);
  await page.getByRole("link", { name: "Today" }).click();
  const typed = page.locator(`#decision-${train}`);
  await openCard(typed);
  await typed.getByLabel("Answer").fill("The 9:15");
  await sendAnswer(typed);
  await undoBar(page).getByText("Answering “The 9:15”").waitFor();
  await page.keyboard.press("Escape");
  await pastUndo(page);
  await typed.waitFor();
  assert.equal(await typed.getByLabel("Answer").inputValue(), "The 9:15");

  const chosen = page.locator(`#decision-${hotel}`);
  await openCard(chosen);
  await afterTap(page);
  await chosen.getByRole("button", { name: "Harbour Inn" }).click();
  await undoBar(page).getByText("Answering “Harbour Inn”").waitFor();
  assert.deepEqual(sent, []);
  await until(() => recorded(f, hotel).status === "answered", 10_000);
  // The page's request event can reach the test after the server has recorded the answer.
  await until(() => sent.length === 1);
  assert.deepEqual(sent, [hotel]);
});

test("when a refresh fails, Today keeps its cards and says they may be old until one succeeds", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  await askedThree(f, page);
  await page.getByRole("link", { name: "Today" }).click();
  await openDecisions(page).first().waitFor();
  await failToday(page);
  const stale = page.getByText(
    "Refresh failed. Showing the last fetched data.",
  );
  await stale.waitFor({ timeout: 10_000 });
  assert.equal(await openDecisions(page).count(), 3);
  await page.unroute("**/today");
  await page.getByRole("button", { name: "Try again" }).click();
  await stale.waitFor({ state: "detached" });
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
  const answered = page.locator(`#decision-${hotel} .decision-details`);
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
  const withheld = page.locator(`#decision-${train} .decision-details`);
  assert.equal(
    await withheld
      .getByRole("link", { name: "Replaces an earlier decision" })
      .getAttribute("href"),
    `/threads/${threadOf(f)}?decision=${earlier}`,
  );
  await withheld.getByRole("link", { name: "From a watch" }).waitFor();
  // A decision with neither has no lineage line.
  assert.equal(await page.locator(".decision-details").count(), 2);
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

test("on its thread page a decision has Today's question view: its text once, At risk without Open, and settled as one line a link opens", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const {
    threadId,
    ids: [risky, settled],
  } = await askedIn(f, "Plan the trip", [
    {
      question: "Which engineer should come?",
      deadline: new Date(Date.now() + 60_000).toISOString(),
    },
    {
      form: {
        version: 1,
        questions: [
          {
            id: "key",
            kind: "single-choice",
            label: "Retry the webhook?",
            required: true,
            customAllowed: false,
            options: [
              {
                id: "same",
                label: "Retry same key",
                description: "Replays it.",
              },
              { id: "new", label: "New key", description: "Starts over." },
            ],
          },
        ],
      },
    },
  ]);
  assert.ok(risky && settled);
  const { decisions } = await f.service.assistant.today(f.service.access());
  await f.service.assistant.answer(
    settled,
    {
      commandId: randomUUID(),
      expectedRevision: decisions.find((d) => d.id === settled)!.revision,
      answers: { key: { optionIds: ["same"], text: "" } },
    },
    f.service.access(),
    () => {},
  );

  await page.goto(`${web.origin}/threads/${threadId}`);
  const open = page.locator(`#decision-${risky}`);
  await open.getByText(/^At risk · /).waitFor();
  assert.equal(
    await open
      .getByText("Which engineer should come?", { exact: true })
      .count(),
    1,
  );
  assert.equal(await open.getByText("Open", { exact: true }).count(), 0);
  await open.getByRole("button", { name: "Dismiss" }).waitFor();

  // Settled: one line until opened, with no "Q1 ·" for a lone question.
  const done = page.locator(`#decision-${settled}`);
  const line = done.locator("summary").first();
  assert.match(await line.innerText(), /^You chose “Retry same key”, /);
  assert.equal(await done.getByLabel("Retry same key").isVisible(), false);
  await line.click();
  assert.equal(await done.getByLabel("Retry same key").isChecked(), true);
  // Its lone question's label repeats the title: shown once, and still the options' group name.
  const legend = await done.locator("legend").boundingBox();
  assert.ok(legend && legend.width <= 1 && legend.height <= 1, "legend hidden");
  await done.getByRole("group", { name: "Retry the webhook?" }).waitFor();
  assert.equal(await page.getByText(/Q1 ·/).count(), 0);

  // A link to it opens it.
  await page.goto(`${web.origin}/threads/${threadId}?decision=${settled}`);
  await done.getByLabel("Retry same key").waitFor();
});

test("the waiting count lights while a question waits and goes out with the last, never for a Notice, and keeps its state when a read fails", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const {
    ids: [train],
  } = await askedIn(f, "Plan the trip", [{ question: "Which train?" }]);
  await page.reload();
  const sign = page.locator(".shell-sign");
  const lit = sign.locator(".shell-sign-lit");
  const litOpacity = () =>
    lit.evaluate((image) => getComputedStyle(image).opacity);
  await sign.filter({ hasText: "1 waiting" }).waitFor();
  assert.notEqual(await sign.getAttribute("data-lit"), null);
  // The sign is the one image named "cab"; lit, the amber sign covers the grey one.
  await sign.getByRole("img", { name: "cab" }).waitFor();
  assert.equal(await litOpacity(), "1");

  // A question leaves the count while its Undo window runs, and comes back on Undo.
  const card = page.locator(`#decision-${train}`);
  await card.getByRole("button", { name: "Dismiss" }).click();
  await sign.filter({ hasText: "0 waiting" }).waitFor();
  await undoBar(page).getByRole("button", { name: "Undo" }).click();
  await sign.filter({ hasText: "1 waiting" }).waitFor();
  await afterTap(page);
  await card.getByRole("button", { name: "Dismiss" }).click();
  await sign.filter({ hasText: "0 waiting" }).waitFor();
  await until(() => dismissedAt(f, train!) !== null, 10_000);
  assert.equal(await sign.getAttribute("data-lit"), null);
  // It fades out, and stays out.
  assert.equal(
    await lit.evaluate((image) => getComputedStyle(image).transitionDuration),
    "0.9s",
  );
  await until(async () => (await litOpacity()) === "0");
  await page.getByText("Nothing needs you.").waitFor();
  await page.getByText("The light comes on when an agent asks.").waitFor();

  // A Notice is listed but never lights it.
  const { credential } = f.service.credentials.issue({
    name: "Backup bot",
    scope: "read-write",
  });
  await f.service.assistant.askFromOutside(
    credential.id,
    { commandId: randomUUID(), notice: "Nightly backup finished" },
    f.service.access(),
    () => {},
  );
  await page.getByRole("region", { name: "Notices" }).waitFor();
  assert.equal(await sign.innerText(), "0 waiting");

  // With reads failing the count is unknown: the sign keeps its state, and Today no longer
  // says nothing needs you.
  await page.route(/\/api\/assistant\/v1\/today$/, (route) => route.abort());
  await askedIn(f, "Book the hotel", [{ question: "Which hotel?" }]);
  await page.getByText(/^Refresh failed/).waitFor({ timeout: 10_000 });
  assert.equal(await page.getByText("Nothing needs you.").count(), 0);
  assert.equal(await sign.innerText(), "0 waiting");
  await page.unroute(/\/api\/assistant\/v1\/today$/);
  await sign.filter({ hasText: "1 waiting" }).waitFor({ timeout: 10_000 });

  // Under reduced motion it goes out without a fade.
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(
    await lit.evaluate((image) => getComputedStyle(image).transitionDuration),
    "0s",
  );
});

/** The ids of the decisions Today lists under At risk and Waiting on you, in order. */
const shownOrder = (page: Page) =>
  page
    .locator(
      '.today-section:is([data-section="risk"], [data-section="waiting"]) .today-row',
    )
    .evaluateAll((rows) => rows.map((row) => row.id.slice(10)));

test("Today lists At risk first and no thread groups, settles each decision on its own, and J and K walk every row", async (t, browser) => {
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
  const risk = page.getByRole("region", { name: "At risk" });
  await risk
    .locator(`#today-row-${boiler}`)
    .getByText(/^At risk · /)
    .waitFor();
  assert.equal(
    await risk
      .locator(`#today-row-${boiler} .decision-chip svg[aria-hidden="true"]`)
      .count(),
    1,
  );
  const waiting = page.getByRole("region", { name: "Waiting on you" });
  await waiting.getByRole("heading", { name: "Waiting on you 4" }).waitFor();
  assert.deepEqual(await shownOrder(page), [boiler, train, day, seat, dinner]);
  // Plain Today opens the first, the one at risk, which says so in a solid amber line.
  const why = page.locator(`#decision-${boiler} .decision-why`);
  await why.getByText(/^At risk · /).waitFor();
  assert.equal(await why.locator('svg[aria-hidden="true"]').count(), 1);

  // J and K open each row in the order shown, from page load.
  for (const id of [train, day, seat, dinner]) {
    await page.keyboard.press("j");
    await until(async () => (await focusedId(page)) === `decision-${id}`);
  }
  for (const id of [seat, day]) {
    await page.keyboard.press("k");
    await until(async () => (await focusedId(page)) === `decision-${id}`);
  }
  assert.equal(
    await page.locator(`#today-row-${day}`).getAttribute("aria-current"),
    "true",
  );

  // Each decision is answered, snoozed or dismissed on its own; the next opens.
  const trainCard = page.locator(`#decision-${train}`);
  await openCard(trainCard);
  await trainCard.getByLabel("Answer").fill("The 9:15");
  await answerPastUndo(trainCard);
  await until(async () => (await focusedId(page)) === `decision-${day}`);
  await waiting.getByRole("heading", { name: "Waiting on you 3" }).waitFor();
  // A decision not open keeps its element, and its draft, while others leave.
  const seatCard = page.locator(`#decision-${seat}`);
  await openCard(seatCard);
  await seatCard.getByLabel("Answer").fill("Aisle");
  await seatCard.evaluate((card) => {
    (card as HTMLElement & { kept?: boolean }).kept = true;
  });
  const dayCard = page.locator(`#decision-${day}`);
  await openCard(dayCard);
  await snoozeForAnHour(dayCard);
  await until(
    async () => (await focusedId(page)) === `decision-${seat}`,
    10_000,
  );
  await page
    .locator(".today-status")
    .getByText("Moved to the next decision.", { exact: true })
    .waitFor();
  await page
    .getByRole("region", { name: "Snoozed" })
    .locator(`#today-row-${day}`)
    .waitFor({ timeout: 10_000 });
  assert.equal(
    await seatCard.evaluate(
      (card) => (card as HTMLElement & { kept?: boolean }).kept,
    ),
    true,
  );
  assert.equal(await seatCard.getByLabel("Answer").inputValue(), "Aisle");
  await seatCard.getByRole("button", { name: "Dismiss" }).click();
  await until(async () => (await focusedId(page)) === `decision-${dinner}`);
  assert.deepEqual(await shownOrder(page), [boiler, dinner]);
  await until(() => dismissedAt(f, seat) !== null, 10_000);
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

for (const width of [834, 1440])
  test(`at ${width}px the list sits beside one open question, each at its own address`, async (t, browser) => {
    const { f, page } = await signedInPage(t, browser);
    const [hotel, train] = await askedThree(f, page);
    assert.ok(hotel && train);
    await page.getByRole("link", { name: "Today" }).click();
    await page.setViewportSize({ width, height: 800 });
    const hotelCard = page.locator(`#decision-${hotel}`),
      trainCard = page.locator(`#decision-${train}`);
    // Plain Today opens the first question beside the list, its row marked.
    await hotelCard.getByRole("button", { name: "Harbour Inn" }).waitFor();
    const list = await page.locator(".today-list").boundingBox(),
      pane = await page.locator(".today-detail").boundingBox();
    assert.ok(list && pane && list.x + list.width <= pane.x);
    assert.equal(
      await page.locator(`#today-row-${hotel}`).getAttribute("aria-current"),
      "true",
    );
    assert.equal(await trainCard.isVisible(), false);
    // Navigation is a sidebar from 1100px, and in the header's menu below it.
    const nav = page.getByRole("navigation", { name: "Main" });
    const threads = nav.getByRole("link", { name: "Threads" });
    if (width >= 1100) assert.equal(await threads.isVisible(), true);
    else {
      assert.equal(await threads.isVisible(), false);
      await nav.getByRole("button", { name: "Menu" }).click();
      await threads.waitFor();
      await page.keyboard.press("Escape");
      await threads.waitFor({ state: "hidden" });
    }

    // The question: cab's frame, the title, the context in full, the options and its links.
    const frame = hotelCard.locator(".decision-frame");
    await frame.getByText("cab", { exact: true }).waitFor();
    assert.equal(await frame.getByRole("link").count(), 0);
    assert.equal(await frame.getByText("no link here").count(), 0);
    await hotelCard
      .getByRole("heading", { name: "Which hotel should I book?" })
      .waitFor();
    await hotelCard.getByText("Both have rooms on the 14th.").waitFor();
    await hotelCard.getByRole("link", { name: "Open in thread" }).waitFor();
    await hotelCard.getByLabel("Your own words").waitFor();
    // Snooze and Dismiss sit in the toolbar above the question.
    const tools = hotelCard.locator(".decision-tools");
    await tools.locator('summary[aria-label="Snooze decision"]').waitFor();
    await tools.getByRole("button", { name: "Dismiss" }).waitFor();

    // A row opens its question at its own address and focuses it; a draft waits on the other.
    await hotelCard.getByLabel("Your own words").fill("Late checkout");
    await page.locator(`#today-row-${train}`).click();
    await until(async () => (await focusedId(page)) === `decision-${train}`);
    assert.equal(new URL(page.url()).pathname, `/today/${train}`);
    assert.equal(await hotelCard.isVisible(), false);
    await trainCard.getByLabel("Answer").fill("The 9:15");
    await page.goBack();
    await hotelCard.getByLabel("Your own words").waitFor();
    assert.equal(
      await hotelCard.getByLabel("Your own words").inputValue(),
      "Late checkout",
    );
    await page.goForward();
    await trainCard.getByLabel("Answer").waitFor();
    assert.equal(await trainCard.getByLabel("Answer").inputValue(), "The 9:15");

    // The address opens it directly, as a reload does.
    await page.reload();
    await trainCard.getByLabel("Answer").waitFor();
    assert.equal(await trainCard.getByLabel("Answer").inputValue(), "The 9:15");
    assert.equal(await hotelCard.isVisible(), false);
  });

test("on a phone Today shows the list or one question, and Back returns to the list where it was left", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const ids = await askedThree(
    f,
    page,
    Array.from({ length: 14 }, (_, i) => ({
      question: `Which stop is number ${i + 1}?`,
    })),
  );
  await page.setViewportSize({ width: 390, height: 844 });
  // The header's menu holds the navigation and Sign out.
  const nav = page.getByRole("navigation", { name: "Main" });
  const menu = nav.getByRole("button", { name: "Menu" });
  await menu.click();
  await nav.getByRole("button", { name: "Sign out" }).waitFor();
  await nav.getByRole("link", { name: "Today" }).click();
  // Following a link closes it.
  await nav.getByRole("link", { name: "Threads" }).waitFor({ state: "hidden" });

  // The list alone: no question shows, and none is marked open.
  const last = ids.at(-1)!;
  const row = page.locator(`#today-row-${last}`);
  await row.waitFor();
  assert.equal(await page.locator(".today-detail").isVisible(), false);
  assert.equal(await page.locator(`#decision-${ids[0]}`).isVisible(), false);
  await row.scrollIntoViewIfNeeded();
  const scrolled = await page.evaluate(() => window.scrollY);
  assert.ok(scrolled > 0);

  // A row opens its question alone, at its own address.
  await row.click();
  const card = page.locator(`#decision-${last}`);
  await card.getByLabel("Answer").waitFor();
  assert.equal(new URL(page.url()).pathname, `/today/${last}`);
  assert.equal(await page.locator(".today-list").isVisible(), false);
  await card.getByLabel("Answer").fill("The last stop");
  // The message bar is at the window's bottom, in thumb reach.
  const actions = await card.locator(".decision-bottom").boundingBox();
  assert.ok(actions && 844 - (actions.y + actions.height) <= 1);

  // The browser's Back returns to the list where it was left.
  await page.goBack();
  await row.waitFor();
  assert.equal(new URL(page.url()).pathname, "/today");
  await until(
    async () => (await page.evaluate(() => window.scrollY)) === scrolled,
  );
  // So does the page's own Back, and the draft waits.
  await row.click();
  await card.getByLabel("Answer").waitFor();
  assert.equal(await card.getByLabel("Answer").inputValue(), "The last stop");
  await page.getByRole("link", { name: "Today", exact: true }).click();
  await row.waitFor();
  await until(
    async () => (await page.evaluate(() => window.scrollY)) === scrolled,
  );
  assert.equal(new URL(page.url()).pathname, "/today");
});

test("on a phone a question's options stay above its message bar at the window's bottom while it scrolls", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [id] = await askedThree(f, page, [tall("phone")]);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(new URL(`/today/${id}`, page.url()).href);
  const card = page.locator(`#decision-${id}`);
  const option = card.getByRole("button", { name: "Hold off", exact: true });
  await option.waitFor();
  const bar = card.locator(".decision-bottom");
  const atBottom = async () => {
    assert.ok((await gap(option, bar)) >= 0);
    const box = (await bar.boundingBox())!;
    assert.equal(Math.round(box.y + box.height), 844);
  };
  await atBottom();
  // The tabs leave an open question the window's bottom.
  assert.equal(
    await page.getByRole("navigation", { name: "Tabs" }).isVisible(),
    false,
  );
  await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
  assert.ok((await page.evaluate(() => scrollY)) > 0);
  await atBottom();

  // An on-screen keyboard lifts the bar, and the options with it: the last can still be reached.
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--keyboard-inset", "336px");
    document.querySelector(".decision-answers[data-tap]")!.scrollTo(0, 1e5);
  });
  const lifted = (await bar.boundingBox())!;
  assert.equal(Math.round(lifted.y + lifted.height), 844 - 336);
  const last = card.getByRole("button", { name: "Drop it", exact: true });
  assert.ok((await gap(last, bar)) >= 0);
  const answers = (await card.locator(".decision-answers").boundingBox())!;
  assert.ok(answers.y > 60, "the question shows above them");
  assert.ok(
    answers.y <= (await last.boundingBox())!.y,
    "the option shows whole",
  );
});

test("on a phone the tabs lead to Today, Tasks, Threads and Settings from the window's bottom, with the Undo bar above them", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [first] = await askedThree(
    f,
    page,
    Array.from({ length: 14 }, (_, i) => ({
      question: `Which stop is number ${i + 1}?`,
    })),
  );
  const tabs = page.getByRole("navigation", { name: "Tabs" });
  await page.goto(new URL("/tasks", page.url()).href);
  await page.getByRole("heading", { level: 1, name: "Tasks" }).waitFor();
  await page.setViewportSize({ width: 720, height: 844 });
  assert.equal(await tabs.isVisible(), false);
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [name, path] of [
    ["Tasks", "/tasks"],
    ["Threads", "/threads"],
    ["Settings", "/settings"],
    ["Today", "/today"],
  ] as const) {
    await tabs.getByRole("link", { name }).click();
    await page.getByRole("heading", { level: 1, name }).waitFor();
    assert.equal(new URL(page.url()).pathname, path);
    assert.deepEqual(
      await tabs.locator("[aria-current=page]").allInnerTexts(),
      name === "Today" ? ["Today\n14"] : [name],
    );
    const box = (await tabs.boundingBox())!;
    assert.equal(Math.round(box.y + box.height), 844, name);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth),
      390,
      name,
    );
  }
  // The menu keeps every destination.
  const nav = page.getByRole("navigation", { name: "Main" });
  await nav.getByRole("button", { name: "Menu" }).click();
  for (const name of ["Today", "Tasks", "Threads", "Settings", "Automations"])
    assert.ok(await nav.getByRole("link", { name }).isVisible(), name);
  await page.keyboard.press("Escape");

  // Followed by keyboard to the list's last row, focus stays clear of the tabs.
  await page.locator(".today-row").last().focus();
  assert.ok((await gap(page.locator(".today-row").last(), tabs)) >= 0);

  await page.goto(new URL(`/today/${first}`, page.url()).href);
  const card = page.locator(`#decision-${first}`);
  await card.getByLabel("Answer").fill("This one");
  await card.getByRole("button", { name: "Send", exact: true }).click();
  await undoBar(page).getByText("Answering “This one”").waitFor();
  await page.getByRole("link", { name: "Today", exact: true }).first().click();
  await tabs.waitFor();
  await undoBar(page).getByText("Answering “This one”").waitFor();
  await until(async () => (await gap(undoBar(page), tabs)) >= 0);
});

test("an open thread keeps the tabs while its list shows beside it, and has the window's bottom alone", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  await askedThree(f, page);
  await page.goto(new URL("/threads", page.url()).href);
  await page.getByRole("link", { name: "Plan the trip" }).click();
  const tabs = page.getByRole("navigation", { name: "Tabs" });
  for (const [width, shown] of [
    [719, true],
    [677, true],
    [676, false],
    [390, false],
  ] as const) {
    await page.setViewportSize({ width, height: 800 });
    for (const part of [tabs, page.locator(".thread-workspace-list")])
      assert.equal(await part.isVisible(), shown, `${width}`);
    if (!shown) continue;
    // Threads is still where the operator is, and the thread ends above the tabs.
    assert.deepEqual(await tabs.locator("[aria-current]").allInnerTexts(), [
      "Threads",
    ]);
    assert.ok(
      (await gap(page.locator(".thread-workspace-reading"), tabs)) >= 0,
    );
  }
  // Pages with no tab of their own mark none, as in the menu.
  for (const path of [
    "/threads/new",
    "/threads/archived",
    "/threads/snoozed",
  ]) {
    await page.goto(new URL(path, page.url()).href);
    await tabs.waitFor();
    assert.equal(await tabs.locator("[aria-current]").count(), 0, path);
  }
});

test("on a phone the header stays pinned at the top, and is as high on New thread as on Today", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  await askedThree(
    f,
    page,
    Array.from({ length: 14 }, (_, i) => ({
      question: `Which stop is number ${i + 1}?`,
    })),
  );
  await page.setViewportSize({ width: 390, height: 844 });
  const nav = page.getByRole("navigation", { name: "Main" });
  const menu = nav.getByRole("button", { name: "Menu" });

  await menu.click();
  await nav.getByRole("link", { name: "Today" }).click();
  await page.locator(".today-row").last().scrollIntoViewIfNeeded();
  assert.ok((await page.evaluate(() => window.scrollY)) > 0);
  const today = (await nav.boundingBox())!;
  assert.equal(today.y, 0);

  await menu.click();
  await nav.getByRole("link", { name: "New thread" }).click();
  await page.getByLabel("Message").waitFor();
  assert.equal((await nav.boundingBox())!.height, today.height);
  // What an in-page link or focused field scrolls to lands below the header.
  assert.equal(
    await page.evaluate(
      () => getComputedStyle(document.documentElement).scrollPaddingTop,
    ),
    `${today.height}px`,
  );
});

test("on touch every control in Today is at least 44px high, and the asker's name shows whole", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const { credential } = f.service.credentials.issue({
    name: "Claude Code",
    scope: "read-write",
  });
  const { response } = await f.service.assistant.askFromOutside(
    credential.id,
    {
      commandId: randomUUID(),
      // Due within the minute, so its frame carries an At risk chip too.
      deadline: new Date(Date.now() + 60_000).toISOString(),
      form: {
        version: 1,
        questions: [
          {
            id: "captain",
            kind: "single-choice",
            label: "Captain Salah or Haaland?",
            required: true,
            customAllowed: true,
            options: [
              { id: "salah", label: "Salah", description: "Home fixture." },
              { id: "haaland", label: "Haaland", description: "Away." },
            ],
          },
        ],
      },
      evidence: [
        { kind: "fact", label: "Salah xG", value: "0.82" },
        { kind: "fact", label: "Haaland xG", value: "0.91" },
        { kind: "fact", label: "Fixtures", value: "Home, away" },
        { kind: "fact", label: "Form", value: "Good" },
        { kind: "source", label: "Team news" },
      ],
    },
    f.service.access(),
    () => {},
  );
  // A phone, and a tablet, where the list sits beside the question.
  for (const width of [390, 834]) {
    const context = await browser.newContext({
      viewport: { width, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await signIn(page, web, "/today");
    const row = page.locator(`#today-row-${response.decision.id}`);
    await row.tap();
    const card = page.locator(`#decision-${response.decision.id}`);
    await card.getByRole("heading").waitFor();
    const short = await page
      .locator(
        ".today-row, .today-fold, #shell-question :is(button, summary, a), .today-detail :is(button, summary, a, .decision-option)",
      )
      .evaluateAll((controls) =>
        controls
          // Shown ones only: a closed menu's items are laid out, mid-animation, but not shown.
          .filter((c) => c.checkVisibility())
          .map((c) => {
            const box = c.getBoundingClientRect();
            // An icon tool draws small, but its tap target is 44px square.
            const width = c.matches(".tool") ? box.width : 44;
            return [c.textContent, box.height, width] as const;
          })
          .filter(([, height, width]) => height < 44 || width < 44),
      );
    assert.deepEqual(short, [], `at ${width}px`);
    const name = card.locator(".decision-asker");
    // Measured in fractions of a pixel: any cut at all shows an ellipsis.
    assert.ok(
      await name.evaluate((e) => {
        const text = document.createRange();
        text.selectNodeContents(e);
        return (
          text.getBoundingClientRect().width <= e.getBoundingClientRect().width
        );
      }),
      "the name is whole",
    );
  }
});

test("an update to Today's open question keeps it open, focused and the same element", async (t, browser) => {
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
  await openCard(card);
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
  assert.equal(await card.isVisible(), true);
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
  await openCard(card);

  // Half a poll on, so the poll within the window brings the update.
  await page.clock.runFor(2500);
  await card.getByRole("button", { name: "Dismiss" }).click();
  await undoBar(page)
    .getByText(/^Dismissing /)
    .waitFor();
  bump = 1;
  const updated = page.waitForResponse((r) =>
    new URL(r.url()).pathname.endsWith("/today"),
  );
  await page.clock.runFor(2500);
  await updated;
  await pastUndo(page);
  // It is back in the list, and says why when opened.
  await openCard(card);
  await card
    .getByText(
      "This decision was updated, so your choice was cancelled and nothing was sent.",
    )
    .waitFor();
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
  const undoing = undoBar(page).getByText(/^Dismissing /);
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
  await undoing.waitFor({ state: "detached" });
  // Back in the list; opened, the same one card, with the new content, when it changed and why
  // the choice was cancelled.
  await openCard(card);
  await card
    .getByRole("alert")
    .getByText(
      "This decision was updated, so your choice was cancelled and nothing was sent.",
    )
    .waitFor();
  assert.equal(await openDecisions(page).count(), 1);
  const title = card.getByRole("heading");
  assert.equal(await title.innerText(), "Ship 4.3?");
  assert.equal(await card.isVisible(), true);
  await card.getByText("4.3 replaces 4.2.").waitFor();
  const frame = card.locator(".decision-frame");
  await frame.getByText(/^Updated /).waitFor();
  // Even an update from another day fits a phone's card, with At risk on its own line.
  const time = frame.locator("time");
  const today = await time.innerText();
  f.db
    .prepare("UPDATE questions SET updatedAt = ? WHERE id = ?")
    .run(Date.now() - 3 * 24 * 60 * 60_000, id);
  await page.clock.runFor(5000);
  await until(async () => (await time.innerText()) !== today);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    const [end, edge] = await Promise.all([
      time.boundingBox(),
      card.boundingBox(),
    ]);
    assert.ok(end && edge && end.x + end.width <= edge.x + edge.width);
    await card
      .locator(".decision-why")
      .getByText(/^At risk · /)
      .waitFor();
  }

  // Past where the window would have ended: nothing was sent.
  await page.clock.runFor(5000);
  assert.deepEqual(posted, []);
  assert.equal(recorded(f, id).status, "open");
  assert.equal(dismissedAt(f, id), null);
  // A new choice starts a new window, without the old reason.
  await page.setViewportSize({ width: 1366, height: 800 });
  await card.getByRole("button", { name: "Dismiss" }).click();
  await undoing.waitFor();
  await undoBar(page).getByRole("button", { name: "Undo" }).click();
  await card.waitFor();
  assert.equal(await card.getByRole("alert").count(), 0);

  // An answer typed but not sent goes with the content it answered, and the card says so.
  const field = card.locator(".message-bar textarea");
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
  await openCard(card);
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
  await undoBar(page)
    .getByText(/^Dismissing /)
    .waitFor();
  await page.clock.runFor(5000);
  // Back in the list as Not confirmed; opened, it offers Retry.
  await page
    .locator(`#today-row-${train}`)
    .getByText("Not confirmed")
    .waitFor();
  await openCard(card);
  const retry = card.getByRole("button", { name: "Retry dismiss" });
  await retry.waitFor();
  assert.equal(bodies.length, 1);
  assert.equal(dismissedAt(f, train), null);

  // The clock stays paused: only a send at once, not a new window, can record it.
  await retry.click();
  assert.equal(await undoBar(page).count(), 0);
  await until(() => dismissedAt(f, train) !== null);
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[1], bodies[0]);
});

test("Today's Snooze menu opens without moving the other buttons, and closes on Escape or a click outside", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [, train] = await askedThree(f, page);
  assert.ok(train);
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${train}`);
  await openCard(card);
  const summary = card.locator('summary[aria-label="Snooze decision"]');
  const menu = card.locator(
    'details:has(> summary[aria-label="Snooze decision"])',
  );
  const boxes = () =>
    card
      .locator(".decision-tools > *")
      .evaluateAll((tools) =>
        tools.map((b) => JSON.stringify(b.getBoundingClientRect())),
      );
  const before = await boxes();
  await summary.click();
  await card.getByRole("menuitem", { name: "For 1 hour" }).waitFor();
  assert.deepEqual(await boxes(), before);
  await page.keyboard.press("Escape");
  assert.equal(await menu.getAttribute("open"), null);
  assert.equal(
    await page.evaluate(() =>
      document.activeElement?.getAttribute("aria-label"),
    ),
    "Snooze decision",
  );
  // Escape closed the menu only: no Undo window was running, and the card stays.
  await card.waitFor();

  await summary.click();
  await card.getByRole("menuitem", { name: "For 1 hour" }).waitFor();
  // A click outside lands on the menu's scrim, which closes it.
  await page.locator(".menu-scrim").click({ position: { x: 5, y: 5 } });
  await card
    .getByRole("menuitem", { name: "For 1 hour" })
    .waitFor({ state: "hidden" });
  assert.equal(snoozedUntil(f, train), null);
});

test("Discard lets an unconfirmed answer go, with nothing resent and the answer kept to send again", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const [, train] = await askedThree(f, page);
  assert.ok(train);
  await page.getByRole("link", { name: "Today" }).click();
  const card = page.locator(`#decision-${train}`);
  await openCard(card);
  await card.getByLabel("Answer").fill("The 9:15");
  const sent = answersSent(page);
  await page.route(`**/decisions/${train}/answer`, (route) => route.abort());
  await answerPastUndo(card);
  // Not confirmed, on its row and in the question, each with its icon hidden from assistive technology.
  const row = page.locator(`#today-row-${train}`);
  await row.getByText("Not confirmed").waitFor();
  await openCard(card);
  for (const chip of [
    card.locator(".decision-why"),
    row.locator(".decision-chip"),
  ]) {
    await chip.getByText("Not confirmed").waitFor();
    assert.equal(await chip.locator('svg[aria-hidden="true"]').count(), 1);
  }
  await card.getByRole("button", { name: "Discard" }).click();
  await card.locator('summary[aria-label="Snooze decision"]').waitFor();
  await row.getByText("Not confirmed").waitFor({ state: "detached" });
  assert.equal(
    await card.getByRole("button", { name: "Retry answer" }).count(),
    0,
  );
  assert.equal(await card.getByRole("alert").count(), 0);
  assert.equal(await card.getByLabel("Answer").inputValue(), "The 9:15");
  assert.equal(sent.length, 1);
  assert.equal(recorded(f, train).status, "open");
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
  // At its own address, so a phone shows it too.
  await page.locator(`#today-row-${id}`).click();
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

test("an unconfirmed answer's alert in a tall Today card is in view when the card opens", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const ids = await askedThree(f, page, [tall("wide"), tall("narrow")]);
  await page.getByRole("link", { name: "Today" }).click();
  for (const [index, width] of [1366, 390].entries()) {
    await page.setViewportSize({ width, height: 800 });
    const card = page.locator(`#decision-${ids[index]}`);
    await openCard(card);
    await page.route(`**/decisions/${ids[index]}/answer`, (route) =>
      route.abort(),
    );
    await afterTap(page);
    await card.getByRole("button", { name: /^Merge it/ }).click();
    // A phone shows the next question in place of the list, so the row may be hidden.
    await page
      .locator(`#today-row-${ids[index]}`)
      .getByText("Not confirmed")
      .waitFor({ state: "attached", timeout: 10_000 });
    await openCard(card);
    const alert = card.getByRole("alert");
    await alert.waitFor();
    const shown = await alert.boundingBox(),
      box = await card.boundingBox();
    assert.ok(shown && box);
    assert.ok(
      shown.y >= 0 && shown.y + shown.height <= 800,
      `alert at ${shown.y} at ${width}`,
    );
    assert.ok(shown.y >= box.y, `alert above the card at ${width}`);
  }
});

test("a snoozed decision is a row under Snoozed that opens with its wake time and End snooze, unless at risk, when it stays under At risk", async (t, browser) => {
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
  const row = snoozed.locator(`#today-row-${train}`);
  await row.getByText(/^Snoozed · until /).waitFor();
  assert.equal(
    await row.locator('.decision-chip svg[aria-hidden="true"]').count(),
    1,
  );
  await row.click();
  assert.equal(new URL(page.url()).pathname, `/today/${train}`);
  const card = page.getByRole("article", {
    name: "Which train should I take?",
  });
  // cab's frame with the Snoozed chip, the title, and End snooze as the only action.
  const frame = card.locator(".decision-frame");
  await frame.getByText("cab", { exact: true }).waitFor();
  await frame.getByText(/^Snoozed · until /).waitFor();
  assert.equal(await card.locator(".decision-context").count(), 0);
  assert.deepEqual(
    await card.locator(".decision-actions").getByRole("button").allInnerTexts(),
    ["End snooze"],
  );

  // At risk despite its snooze: under At risk with its chip, not under Snoozed.
  await page
    .getByRole("region", { name: "At risk" })
    .locator(`#today-row-${boiler}`)
    .getByText(/^At risk · /)
    .waitFor();
  assert.equal(await snoozed.getByText("Which engineer").count(), 0);

  // Ended, it stays open, now as a decision to answer.
  await card.getByRole("button", { name: "End snooze" }).click();
  await page.locator(`#decision-${train}`).getByLabel("Answer").waitFor();
  await snoozed.waitFor({ state: "detached" });
});

test("a reply not delivered is a row that opens with its recorded answer, the failure, Copy reply and Done, and Done moves to the next reply", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const { credential } = f.service.credentials.issue({
    name: "Fantasy bot",
    scope: "read-write",
    apps: ["web"],
  });
  const asked: { id: string; revision: number }[] = [];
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
    asked.push(response.decision);
  }
  // A revoked credential's reply fails at once; the second fails with a long reason.
  f.service.credentials.revoke(credential.id);
  for (const { id, revision } of asked)
    await f.service.assistant.dismiss(
      id,
      { commandId: randomUUID(), expectedRevision: revision },
      f.service.access(),
      () => {},
    );
  const ids = asked.map(({ id }) => id);
  await f.service.replies.deliver();
  const reason =
    "the webhook refused the reply (403): the credential no longer allows replies to this web source";
  f.db
    .prepare("UPDATE replies SET failure = ? WHERE decisionId = ?")
    .run(reason, ids[1]!);
  await page.reload();
  const [first, second] = ids.map((id) => page.locator(`#undelivered-${id}`));
  const notDelivered = page.getByRole("region", { name: "Not delivered" });
  await notDelivered.locator(`#today-row-${ids[1]}`).waitFor();
  await notDelivered.locator(`#today-row-${ids[0]}`).click();

  const card = page.getByRole("article", { name: "First?" });
  const frame = card.locator(".decision-frame");
  await frame.getByText("Fantasy bot", { exact: true }).waitFor();
  await frame.getByText("Reply not delivered").waitFor();
  assert.equal(
    await frame.locator('.decision-chip svg[aria-hidden="true"]').count(),
    1,
  );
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
  await notDelivered.locator(`#today-row-${ids[1]}`).click();
  const failure = second!.locator(".decision-context");
  await failure.getByText(`Reply not delivered to Web: ${reason}`).waitFor();
  assert.ok(
    await failure.evaluate(
      (line) =>
        line.scrollWidth <= line.clientWidth &&
        line.scrollHeight <= line.clientHeight,
    ),
  );

  await notDelivered.locator(`#today-row-${ids[0]}`).click();
  await card.getByRole("button", { name: "Done" }).click();
  await first!.waitFor({ state: "detached" });
  await until(async () => (await focusedId(page)) === `undelivered-${ids[1]}`);
  await page
    .locator(".today-status")
    .getByText("Reply marked done. Moved to the next reply.")
    .waitFor();
});

test("away from Today the waiting count is never read on a timer", async (t, browser) => {
  const { web, page } = await signedInPage(t, browser);
  // Without the change stream, whose opening and whose report of the look at Today each cause a read.
  // A 204 tells the browser not to reconnect.
  await page.route("**/api/assistant/v1/events", (route) =>
    route.fulfill({ status: 204 }),
  );
  await page.goto(`${web.origin}/today`);
  await page.locator(".shell-sign").filter({ hasText: "0 waiting" }).waitFor();
  // Left by a link, so Today's own poll must stop. Its reads so far were asked before it closed.
  await page.getByRole("link", { name: "Settings" }).click();
  await page.getByRole("heading", { name: "Settings", level: 1 }).waitFor();
  const reads: string[] = [];
  page.on("request", (request) => {
    if (/\/api\/assistant\/v1\/today$/.test(new URL(request.url()).pathname))
      reads.push(request.url());
  });
  // Longer than Today's poll, with nothing changing.
  await page.waitForTimeout(6000);
  assert.equal(reads.length, 0);
  // An open Today rereads, then polls.
  await page.getByRole("link", { name: "Today" }).click();
  await until(() => reads.length >= 2, 8000);
});

test("a section folds by pointer and keyboard, J and K skip it, and this browser remembers it until an address opens an item inside", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const { credential } = f.service.credentials.issue({
    name: "Build bot",
    scope: "read-write",
  });
  const ask = async (question: string, blocks: Record<string, unknown> = {}) =>
    (
      await f.service.assistant.askFromOutside(
        credential.id,
        { commandId: randomUUID(), question, ...blocks },
        f.service.access(),
        () => {},
      )
    ).response.decision.id;
  const stopped = await ask("Which key?", { stopped: "No key." });
  const held = await ask("Merge the parser?", { holdsUp: ["Docs"] });
  const waiting = await ask("Rename the branch?");
  await page.reload();
  const expanded = async (name: string, value: boolean) =>
    page
      .locator(`.today-fold[aria-expanded="${value}"]`, { hasText: name })
      .waitFor();
  const holding = page.getByRole("button", { name: "Holding up work 1" });
  const row = (id: string) => page.locator(`#today-row-${id}`);
  await row(held).waitFor();
  await expanded("Holding up work", true);

  await holding.click();
  await expanded("Holding up work", false);
  await row(held).waitFor({ state: "hidden" });
  await holding.press("Enter");
  await expanded("Holding up work", true);
  await row(held).waitFor();
  await holding.press("Space");
  await expanded("Holding up work", false);

  const opened = (id: string) =>
    page.locator(`#decision-${id}`).getByRole("heading").first().waitFor();
  await page.keyboard.press("j");
  await page.waitForURL(`**/today/${waiting}`);
  await opened(waiting);
  await page.keyboard.press("k");
  await page.waitForURL(`**/today/${stopped}`);
  await opened(stopped);

  // Plain Today opens the first question that shows.
  const stoppedFold = page.getByRole("button", { name: "Stopped on you 1" });
  await stoppedFold.click();
  await page.goto(`${web.origin}/today`);
  await opened(waiting);
  await expanded("Stopped on you", false);
  await expanded("Holding up work", false);

  await page.goto(`${web.origin}/today/${held}`);
  await opened(held);
  await expanded("Holding up work", true);
  await expanded("Stopped on you", false);
  // The item's section can fold again around it, and J goes on from where it was.
  await holding.click();
  await expanded("Holding up work", false);
  await opened(held);
  await page.keyboard.press("j");
  await page.waitForURL(`**/today/${waiting}`);

  // With only folded questions left, none opens and the status says where they are.
  const last = page.locator(`#decision-${waiting}`);
  await last.getByRole("button", { name: "Dismiss" }).click();
  await page.getByText("The other decisions are in folded sections.").waitFor();
  assert.equal(new URL(page.url()).pathname, "/today");
  assert.equal(await openDecisions(page).filter({ visible: true }).count(), 0);
});

test("folds move open and shut, hold no focus while shut, and change at once under reduced motion", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const { credential } = f.service.credentials.issue({
    name: "Build bot",
    scope: "read-write",
  });
  const { response } = await f.service.assistant.askFromOutside(
    credential.id,
    {
      commandId: randomUUID(),
      question: "Rename the branch?",
      evidence: [
        ...[1, 2, 3, 4].map((n) => ({
          kind: "fact" as const,
          label: `Check ${n}`,
          value: "Passed",
        })),
        { kind: "source", label: "Report", url: "https://example.com/report" },
      ],
    },
    f.service.access(),
    () => {},
  );
  await page.goto(`${web.origin}/today`);
  const row = page.locator(`#today-row-${response.decision.id}`);
  const link = page.getByRole("link", { name: "Report", includeHidden: true });
  await row.waitFor();
  await link.waitFor({ state: "attached" });

  /** How much of the fold shows on each frame after its toggle is clicked, until it settles. */
  const heights = (toggle: string, fold: string) =>
    page.evaluate(
      async ([toggle, fold]) => {
        const box = document.querySelector<HTMLElement>(fold!)!;
        const content = box.querySelector<HTMLElement>(":scope > div")!;
        const summary = box.querySelector<HTMLElement>(":scope > summary");
        const full = content.offsetHeight;
        const shown = () => {
          // The fold clips its content, which never shrinks ahead of it.
          if (content.offsetHeight !== full) throw Error("content resized");
          return box.offsetHeight - (summary?.offsetHeight ?? 0);
        };
        const seen = [shown()];
        document.querySelector<HTMLElement>(toggle!)!.click();
        // Longer than the motion, or than a few frames where there should be none.
        const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
        const end = performance.now() + (still ? 100 : 500);
        while (performance.now() < end) {
          await new Promise(requestAnimationFrame);
          seen.push(shown());
        }
        return seen;
      },
      [toggle, fold],
    );
  const focusable = (target: typeof link) =>
    target.evaluate((e: HTMLElement) => {
      e.focus();
      return e === document.activeElement;
    });
  const folds = [
    {
      toggle: '[data-section="waiting"] .today-fold',
      fold: '[data-section="waiting"] .fold',
      inside: row,
      startsOpen: true,
    },
    {
      toggle: ".decision-more > summary",
      fold: ".decision-more",
      inside: link,
      startsOpen: false,
    },
  ];
  for (const reducedMotion of ["no-preference", "reduce"] as const) {
    await page.emulateMedia({ reducedMotion });
    for (const { toggle, fold, inside, startsOpen } of folds) {
      let open = startsOpen;
      for (let turn = 0; turn < 2; turn++) {
        const seen = await heights(toggle, fold);
        open = !open;
        const from = seen[0]!;
        const to = seen.at(-1)!;
        const which = `${toggle}, ${open ? "opening" : "closing"}, ${reducedMotion}`;
        assert.ok(open ? from === 0 && to > 0 : from > 0 && to === 0, which);
        assert.equal(
          seen.some((h) => h > 0 && h < Math.max(from, to)),
          reducedMotion === "no-preference",
          `${which}: ${seen}`,
        );
        assert.equal(await focusable(inside), open, which);
      }
    }
  }
});

test("a page loaded at an item in a folded section shows the section open, with nothing moving", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const { ids } = await askedIn(f, "Plan the trip", [
    { question: "Which train?" },
  ]);
  const fold = page.locator('[data-section="waiting"] .today-fold');
  await fold.click();
  await page.locator('.today-fold[aria-expanded="false"]').waitFor();
  await page.addInitScript(() => {
    const moved: string[] = [];
    Object.assign(window, { moved });
    document.addEventListener("transitionrun", (event) => {
      if ((event.target as Element).closest(".fold, .today-fold"))
        moved.push(event.propertyName);
    });
  });
  await page.goto(`${web.origin}/today/${ids[0]}`);
  await page.locator(`#today-row-${ids[0]}`).waitFor();
  await page.waitForTimeout(300);
  const moved = () =>
    page.evaluate(() => (window as unknown as { moved: string[] }).moved);
  assert.deepEqual(await moved(), []);
  // The same listener hears a fold the operator moves.
  await fold.click();
  await page.waitForTimeout(100);
  assert.ok((await moved()).includes("grid-template-rows"));
});

test("plain Today never goes back to a question whose section was folded while another was open", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const { credential } = f.service.credentials.issue({
    name: "Build bot",
    scope: "read-write",
  });
  const ask = async (question: string, blocks: Record<string, unknown> = {}) =>
    (
      await f.service.assistant.askFromOutside(
        credential.id,
        { commandId: randomUUID(), question, ...blocks },
        f.service.access(),
        () => {},
      )
    ).response.decision.id;
  const stopped = await ask("Which key?", { stopped: "No key." });
  const waiting = await ask("Rename the branch?");
  const card = (id: string) => page.locator(`#decision-${id}`);
  const fold = page.getByRole("button", { name: "Stopped on you 1" });
  const foldedBehindAnother = async () => {
    await page.goto(`${web.origin}/today`);
    await card(stopped).waitFor();
    await page.locator(`#today-row-${waiting}`).click();
    await card(waiting).waitFor();
    await fold.click();
  };

  await foldedBehindAnother();
  await page.goBack();
  await page.waitForURL("**/today");
  await card(waiting).waitFor();
  assert.equal(await card(stopped).isVisible(), false);

  await fold.click();
  await foldedBehindAnother();
  await card(waiting).getByRole("button", { name: "Dismiss" }).click();
  await page.getByText("The other decisions are in folded sections.").waitFor();
  assert.equal(new URL(page.url()).pathname, "/today");
  assert.equal(await openDecisions(page).filter({ visible: true }).count(), 0);
});

test("the button for new questions unfolds the section they are in", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  await askedIn(f, "Plan the trip", [{ question: "Which train?" }]);
  await page.reload();
  await page.getByRole("button", { name: "Waiting on you 1" }).click();
  const {
    ids: [late],
  } = await askedIn(f, "Book dinner", [{ question: "Which restaurant?" }]);
  await page.getByRole("button", { name: "1 new" }).click({ timeout: 10_000 });
  await page.locator(`#today-row-${late}`).waitFor();
  assert.equal(await focusedId(page), `today-row-${late}`);
});

test("an address whose question is no longer open shows no other question under it, and says so", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const {
    ids: [gone, left],
  } = await askedIn(f, "Plan the trip", [
    { question: "Which train?" },
    { question: "Which hotel?" },
  ]);
  assert.ok(gone && left);
  // Dismissed, it is not in Answered either; an answered one's address opens its Answered row.
  const { decisions } = await f.service.assistant.today(f.service.access());
  await f.service.assistant.dismiss(
    gone,
    {
      commandId: randomUUID(),
      expectedRevision: decisions.find((d) => d.id === gone)!.revision,
    },
    f.service.access(),
    () => {},
  );
  await page.goto(`${web.origin}/today/${gone}`);
  await page.getByText("That question is no longer in Today.").waitFor();
  assert.equal(new URL(page.url()).pathname, "/today");
  assert.equal(await page.locator(`#decision-${gone}`).count(), 0);
  // Nothing opens in its place until the operator picks one.
  await page.locator(`#today-row-${left}`).waitFor();
  await page.waitForTimeout(300);
  assert.equal(await page.locator(`#decision-${left}`).isVisible(), false);
  await page.locator(`#today-row-${left}`).click();
  await page.locator(`#decision-${left}`).getByRole("heading").waitFor();
});

test("plain Today keeps the question it opened across refreshes, even when another moves above it", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const {
    ids: [first],
  } = await askedIn(f, "Plan the trip", [{ question: "Which train?" }]);
  assert.ok(first);
  await page.reload();
  const card = page.locator(`#decision-${first}`);
  await card.getByLabel("Answer").fill("The 9:15");
  // A question at risk now waits behind the button; shown, it sorts first.
  await askedIn(f, "Fix the boiler", [
    {
      question: "Which engineer should come?",
      deadline: new Date(Date.now() + 60_000).toISOString(),
    },
  ]);
  await page
    .getByRole("button", { name: "1 new, at risk", exact: true })
    .click({ timeout: 10_000 });
  await page.getByRole("region", { name: "At risk" }).waitFor();
  await page.waitForTimeout(500);
  assert.equal(new URL(page.url()).pathname, "/today");
  assert.equal(await card.isVisible(), true);
  assert.equal(await card.getByLabel("Answer").inputValue(), "The 9:15");
  assert.equal(
    await page.locator(`#today-row-${first}`).getAttribute("aria-current"),
    "true",
  );

  // On a phone, where the list stands alone, no row is marked as open.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.locator(`#today-row-${first}`).waitFor();
  assert.equal(await page.locator(".today-row[aria-current]").count(), 0);
});

/** Today's rows, top to bottom, with where each sits. */
const rowPlaces = (page: Page) =>
  page
    .locator(".today-row")
    .evaluateAll((rows) =>
      rows.map((row) => [row.id.slice(10), row.getBoundingClientRect().top]),
    );

test("new questions wait behind a button without moving a row, are announced once, and show from it", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  // The list is empty, so the first questions show at once.
  const { ids } = await askedIn(f, "Plan the trip", [
    { question: "Which train?" },
    { question: "Which hotel?" },
  ]);
  const [train, hotel] = ids;
  assert.ok(train && hotel);
  await page.locator(`#today-row-${hotel}`).waitFor({ timeout: 10_000 });
  await page.locator(`#today-row-${train}`).click();
  const trainCard = page.locator(`#decision-${train}`);
  const answer = trainCard.getByLabel("Answer");
  await answer.fill("The 9:15");
  await page.getByRole("region", { name: "Reading" }).waitFor();
  await page.waitForTimeout(300);
  // Every text a live region reads out from here on.
  await page.evaluate(() => {
    const said: string[] = [];
    (window as unknown as { said: string[] }).said = said;
    for (const region of document.querySelectorAll(".today > [role=status]"))
      new MutationObserver(() => {
        if (region.textContent) said.push(region.textContent);
      }).observe(region, {
        childList: true,
        characterData: true,
        subtree: true,
      });
  });
  const said = () =>
    page.evaluate(() => (window as unknown as { said: string[] }).said);

  const { credential } = f.service.credentials.issue({
    name: "Claude Code",
    scope: "read-write",
  });
  const ask = async (question: string, deadline?: string) =>
    (
      await f.service.assistant.askFromOutside(
        credential.id,
        {
          commandId: randomUUID(),
          question,
          ...(deadline ? { deadline } : {}),
        },
        f.service.access(),
        () => {},
      )
    ).response.decision.id;
  const before = await rowPlaces(page);
  const first = await ask("Ship 4.2?");
  await page
    .getByRole("button", { name: "1 new", exact: true })
    .waitFor({ timeout: 10_000 });
  const risky = await ask(
    "Renew the certificate?",
    new Date(Date.now() + 60_000).toISOString(),
  );
  const button = page.getByRole("button", {
    name: "2 new, 1 at risk",
    exact: true,
  });
  await button.waitFor({ timeout: 10_000 });
  // Nothing moved: not a row, the open question, its draft or the focus in it.
  assert.deepEqual(await rowPlaces(page), before);
  assert.equal(await page.locator(`#decision-${first}`).count(), 0);
  assert.equal(await answer.inputValue(), "The 9:15");
  assert.equal(
    await answer.evaluate((field) => field === document.activeElement),
    true,
  );
  await page.locator(".today-batch").getByText("2 decisions").waitFor();
  // The sign still counts them all.
  await page.locator(".shell-sign").getByText("4 waiting").waitFor();
  assert.deepEqual(await said(), [arrivalsWaitingNote]);

  // The button shows them, and focus goes to the first new row; the open question stays.
  await button.click();
  assert.equal(await focusedId(page), `today-row-${risky}`);
  await page.locator(`#today-row-${first}`).waitFor();
  assert.equal(await page.locator(".today-new").count(), 0);
  assert.equal(new URL(page.url()).pathname, `/today/${train}`);
  assert.equal(await answer.inputValue(), "The 9:15");
  // The asker's glyph is hidden from assistive technology, and its name is written beside it.
  const frame = page.locator(`#today-row-${first} .today-row-frame`);
  assert.equal(
    await frame
      .locator('.agent-glyph[data-glyph="claude"][aria-hidden="true"]')
      .count(),
    1,
  );
  await frame.getByText("Claude Code", { exact: true }).waitFor();

  // A new batch is announced again, and an address opens the question it held.
  const last = await ask("Merge the branch?");
  await page
    .getByRole("button", { name: "1 new", exact: true })
    .waitFor({ timeout: 10_000 });
  assert.deepEqual(await said(), [arrivalsWaitingNote, arrivalsWaitingNote]);
  await page.evaluate((path) => {
    history.pushState(null, "", path);
    dispatchEvent(new PopStateEvent("popstate"));
  }, `/today/${last}`);
  await page.locator(`#decision-${last}`).getByRole("heading").waitFor();
  assert.equal(await page.locator(".today-new").count(), 0);
});

test("when the last question shown leaves, those held show at once and the first opens with focus", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const {
    ids: [train],
  } = await askedIn(f, "Plan the trip", [{ question: "Which train?" }]);
  assert.ok(train);
  const card = page.locator(`#decision-${train}`);
  await card.waitFor({ timeout: 10_000 });
  const {
    ids: [boiler],
  } = await askedIn(f, "Fix the boiler", [{ question: "Which engineer?" }]);
  assert.ok(boiler);
  await page.locator(".today-new").waitFor({ timeout: 10_000 });
  await card.getByRole("button", { name: "Dismiss" }).click();
  await until(async () => (await focusedId(page)) === `decision-${boiler}`);
  assert.equal(await page.locator(".today-new").count(), 0);
  await page
    .locator(".today-status")
    .getByText("Moved to the next decision.", { exact: true })
    .waitFor();
});

test("a question settled elsewhere leaves while others are held, and the open one keeps its place, focus and draft", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const { ids } = await askedIn(f, "Plan the trip", [
    { question: "Which train?" },
    { question: "Which hotel?" },
  ]);
  const [train, hotel] = ids;
  assert.ok(train && hotel);
  await page.locator(`#today-row-${hotel}`).click({ timeout: 10_000 });
  const answer = page.locator(`#decision-${hotel}`).getByLabel("Answer");
  await answer.fill("The Harbour");
  await askedIn(f, "Fix the boiler", [{ question: "Which engineer?" }]);
  const button = page.getByRole("button", { name: "1 new", exact: true });
  await button.waitFor({ timeout: 10_000 });
  await answerElsewhere(f, train, "The 7:40");
  await page
    .locator(`[data-section="sent"] #today-row-${train}`)
    .waitFor({ state: "attached", timeout: 10_000 });
  assert.equal(new URL(page.url()).pathname, `/today/${hotel}`);
  assert.equal(await answer.inputValue(), "The Harbour");
  assert.equal(
    await answer.evaluate((field) => field === document.activeElement),
    true,
  );
  // Those held still wait.
  assert.equal(await button.count(), 1);
});

test("an open Today and the Mac popover warn about a broken config.json until it is mended", async (t, browser) => {
  t.mock.method(console, "warn", () => {});
  const f = await createFixture(t);
  const web = await f.startWeb();
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await signIn(page, web, "/today");
  // The popover as the Mac app opens it, in the same signed-in browser.
  const popover = await context.newPage();
  popover.setDefaultTimeout(5000);
  await popover.goto(`${web.origin}/today?app=mac&view=popover`);
  await popover.locator("main.popover-page").waitFor();
  const warning =
    "config.json is not valid JSON. cab is using the previous settings.";
  await writeFile(join(f.dataDir, "config.json"), "{ not json");
  await page.getByText(warning).waitFor();
  await popover.getByText(warning).waitFor();
  await f.configure({ agent: { runtime: "claude" } });
  await page.getByText(warning).waitFor({ state: "detached" });
  await popover.getByText(warning).waitFor({ state: "detached" });
});
