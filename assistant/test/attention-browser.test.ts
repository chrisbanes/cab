import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import {
  browserTest as test,
  createFixture,
  type Fixture,
  recordingPush,
  signedInPage,
  signIn,
  until,
  untilTaskWorkSettles,
} from "./fixtures.js";

/** Lets the next POST to a path matching `pattern` reach the service, then loses its response. */
async function loseNextResponse(page: Page, pattern: RegExp) {
  const bodies: unknown[] = [];
  let lost = false;
  await page.route(pattern, async (route) => {
    bodies.push(route.request().postDataJSON());
    if (lost) return route.continue();
    lost = true;
    await route.fetch();
    await route.abort();
  });
  return bodies;
}

/** A thread whose agent asks one question, with a deadline when given, then replies. */
async function askedOnce(f: Fixture, deadline?: string) {
  const turn = f.runtime.turns + 1;
  const { response } = await f.service.assistant.start(
    { commandId: randomUUID(), text: "Plan the trip" },
    f.service.access(),
  );
  const threadId = response.thread.id;
  await until(() => f.runtime.turns === turn);
  const asked = f.runtime.ask(turn, {
    question: "Which train should I take?",
    ...(deadline ? { deadline } : {}),
  });
  assert.equal(asked.success, true);
  const decisionId = /decision ([0-9a-f-]{36})/.exec(asked.text)?.[1] ?? "";
  f.runtime.reply(turn, "One choice before I book.");
  await untilTaskWorkSettles(f, response.thread.tasks[0]?.id ?? "");
  return { threadId, decisionId };
}

const decisions = (page: Page) =>
  page.getByRole("region", { name: "Decisions" }).locator(".decision");
const snoozed = (page: Page) =>
  page.getByRole("region", { name: "Snoozed" }).locator(".snoozed-decision");

test("an alert's link opened signed out leads through sign-in to its decision, marked, with nothing answered", async (t, browser) => {
  const f = await createFixture(t);
  const { threadId, decisionId } = await askedOnce(
    f,
    new Date(Date.now() + 60_000).toISOString(),
  );
  const before = f.db
    .prepare(
      "SELECT status, answers, revision, dismissedAt, (SELECT COUNT(*) FROM runs) AS runs, (SELECT COUNT(*) FROM receipts) AS receipts FROM questions WHERE id = ?",
    )
    .get(decisionId);
  const web = await f.startWeb();
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const link = `/threads/${threadId}?decision=${decisionId}`;
  await signIn(page, web, link);
  assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, link);
  const card = page.locator(`#decision-${decisionId}`);
  await card.waitFor();
  assert.equal(await card.getAttribute("data-highlighted"), "true");
  await until(
    async () =>
      (await page.evaluate(() => document.activeElement?.id)) ===
      `decision-${decisionId}`,
  );
  await card.getByText("Open", { exact: true }).waitFor();
  await card.getByText(/^At risk: due /).waitFor();
  assert.deepEqual(
    f.db
      .prepare(
        "SELECT status, answers, revision, dismissedAt, (SELECT COUNT(*) FROM runs) AS runs, (SELECT COUNT(*) FROM receipts) AS receipts FROM questions WHERE id = ?",
      )
      .get(decisionId),
    before,
  );
});

test("a thread is archived and restored from its page, and the Archived list shows it meanwhile", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const { threadId } = await askedOnce(f);
  const row = page.locator(`a[href="/threads/${threadId}"]`);
  await page.getByRole("link", { name: "Threads" }).click();
  await row.waitFor();
  await row.click();
  const controls = page.getByRole("region", { name: "Thread attention" });
  await controls.getByRole("button", { name: "Archive" }).click();
  await controls.getByRole("status").getByText("Archived").waitFor();
  await page.getByRole("link", { name: "Threads" }).click();
  await page.getByText("No threads here.").waitFor();
  await page.getByRole("link", { name: "Archived threads" }).click();
  await page.getByRole("heading", { name: "Archived threads" }).waitFor();
  await row.click();
  await controls.getByRole("button", { name: "Restore" }).click();
  await controls.getByRole("button", { name: "Archive" }).waitFor();
  await page.getByRole("link", { name: "Threads" }).click();
  await row.waitFor();
  // Today kept its decision throughout.
  await page.getByRole("link", { name: "Today" }).click();
  await decisions(page).first().waitFor();
});

test("a decision is snoozed and woken in Today, and its thread's snooze hides it until ended on the thread page", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const { threadId } = await askedOnce(f);
  await page.reload();
  await decisions(page).first().waitFor();
  await page.locator('summary[aria-label="Snooze decision"]').click();
  await page.getByRole("button", { name: "For 1 hour" }).click();
  await snoozed(page)
    .first()
    .getByText(/^Snoozed until /)
    .waitFor();
  await until(async () => (await decisions(page).count()) === 0);
  await snoozed(page)
    .first()
    .getByRole("button", { name: "End snooze" })
    .click();
  await decisions(page).first().waitFor();

  await decisions(page)
    .first()
    .getByRole("link", { name: "Open in thread" })
    .click();
  const controls = page.getByRole("region", { name: "Thread attention" });
  await controls.locator('summary[aria-label="Snooze thread"]').click();
  await controls.getByRole("button", { name: "Until tomorrow" }).click();
  await controls
    .getByRole("status")
    .getByText(/^Snoozed until /)
    .waitFor();
  await page.getByRole("link", { name: "Today" }).click();
  await snoozed(page)
    .first()
    .getByText(/^Its thread is snoozed until /)
    .waitFor();
  assert.equal(await decisions(page).count(), 0);
  // Found again through Threads, which lists it under Snoozed meanwhile.
  await page.getByRole("link", { name: "Threads" }).click();
  await page.getByText("No threads here.").waitFor();
  await page.getByRole("link", { name: "Snoozed threads" }).click();
  await page
    .getByRole("list", { name: "Snoozed threads" })
    .locator(`a[href="/threads/${threadId}"]`)
    .click();
  await controls.getByRole("button", { name: "End snooze" }).click();
  await controls.locator('summary[aria-label="Snooze thread"]').waitFor();
  await page.getByRole("link", { name: "Today" }).click();
  await decisions(page).first().waitFor();
});

test("alerts are turned on and off for this browser, recording and revoking its subscription", async (t, browser) => {
  const push = recordingPush();
  const f = await createFixture(t, undefined, undefined, push.transport);
  const web = await f.startWeb();
  const worker = await fetch(`${web.origin}/service-worker.js`);
  assert.equal(worker.status, 200);
  assert.match(worker.headers.get("content-type") ?? "", /^text\/javascript/);
  const context = await browser.newContext();
  await context.grantPermissions(["notifications"], { origin: web.origin });
  // Headless Chromium has no push service: the registration and its push manager are stubbed.
  await context.addInitScript((subscription) => {
    // The browser keeps its subscription across reloads, as a real one does.
    const key = "stub-push-subscription";
    const current = () =>
      localStorage.getItem(key)
        ? {
            endpoint: subscription.endpoint,
            toJSON: () => subscription,
            unsubscribe: async () => {
              localStorage.removeItem(key);
              return true;
            },
          }
        : null;
    const registration = {
      pushManager: {
        getSubscription: async () => current(),
        subscribe: async () => {
          localStorage.setItem(key, "1");
          return current();
        },
      },
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        register: async () => registration,
        ready: Promise.resolve(registration),
        getRegistration: async () => registration,
      },
    });
  }, push.subscription());
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await signIn(page, web, "/today");
  // The first subscription is recorded but its answer is lost: the browser keeps its
  // subscription and the request, and the next load resends the same command.
  const bodies = await loseNextResponse(page, /\/push\/subscriptions$/);
  await page.getByRole("button", { name: "Turn on alerts" }).click();
  await page.getByText(/^Couldn't turn alerts on/).waitFor();
  await page.getByText("Alerts off").waitFor();
  await page.reload();
  await page.getByText("Alerts on").waitFor();
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[1], bodies[0]);
  const active = () =>
    f.db
      .prepare(
        "SELECT COUNT(*) AS n FROM push_subscriptions WHERE revokedAt IS NULL",
      )
      .get() as { n: number };
  assert.equal(active().n, 1);
  // Still on after a reload.
  await page.reload();
  await page.getByRole("button", { name: "Turn off alerts" }).click();
  await page.getByText("Alerts off").waitFor();
  assert.equal(active().n, 0);
  assert.equal(
    await page.evaluate(() => localStorage.getItem("stub-push-subscription")),
    null,
  );
});

test("Retry after an unconfirmed snooze resends the same command and wake time", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const { decisionId } = await askedOnce(f);
  await page.reload();
  const bodies = await loseNextResponse(page, /\/decisions\/[^/]+\/snooze$/);
  await page.locator('summary[aria-label="Snooze decision"]').click();
  await page.getByRole("button", { name: "For 1 hour" }).click();
  const card = page.locator(`#decision-${decisionId}`);
  await card.getByText(/couldn't confirm/).waitFor();
  await card.getByRole("button", { name: "Retry" }).click();
  await snoozed(page).first().waitFor();
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[1], bodies[0]);
  const { snoozedUntil } = f.db
    .prepare("SELECT snoozedUntil FROM questions WHERE id = ?")
    .get(decisionId) as { snoozedUntil: number };
  assert.equal(snoozedUntil, (bodies[0] as { until: number }).until);
});
