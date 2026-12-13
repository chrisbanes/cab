import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { Browser, Page } from "playwright";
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

/**
 * What happens to the next requests to a path matching `pattern`, in turn: `lose` lets one reach
 * the service and loses its response, `drop` fails it before it does, and a status refuses it.
 * Later ones go through. Returns every request body, in order.
 */
async function intercept(
  page: Page,
  pattern: RegExp,
  steps: ("lose" | "drop" | 403)[],
) {
  const bodies: unknown[] = [];
  await page.route(pattern, async (route) => {
    bodies.push(route.request().postDataJSON());
    const step = steps.shift();
    if (step === undefined) return route.continue();
    if (step === "drop") return route.abort();
    if (step === "lose") {
      await route.fetch();
      return route.abort();
    }
    return route.fulfill({
      status: step,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "forbidden", message: "Refused" },
      }),
    });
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

/**
 * A signed-in page on Today whose browser can subscribe to push. Headless Chromium has no push
 * service, so the registration and its push manager are stubbed; the stub keeps its
 * subscription across reloads, as a real browser does.
 */
async function alertsPage(t: TestContext, browser: Browser) {
  const push = recordingPush();
  const f = await createFixture(t, undefined, undefined, push.transport);
  const web = await f.startWeb();
  const subscription = push.subscription();
  const context = await browser.newContext();
  t.after(() => context.close());
  await context.grantPermissions(["notifications"], { origin: web.origin });
  await context.addInitScript((subscription) => {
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
  }, subscription);
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await signIn(page, web, "/today");
  return {
    f,
    web,
    push,
    page,
    endpoint: subscription.endpoint,
    /** cab's push rows, active or not. */
    rows: () =>
      f.db
        .prepare("SELECT endpoint, p256dh, revokedAt FROM push_subscriptions")
        .all()
        .map((row) => ({ ...row })) as {
        endpoint: string;
        p256dh: string;
        revokedAt: number | null;
      }[],
    subscribed: () =>
      page.evaluate(() => localStorage.getItem("stub-push-subscription")),
  };
}

test("alerts confirmed after a lost answer and a refused check, then turned off, leave nothing behind", async (t, browser) => {
  const a = await alertsPage(t, browser);
  const worker = await fetch(`${a.web.origin}/service-worker.js`);
  assert.equal(worker.status, 200);
  assert.match(worker.headers.get("content-type") ?? "", /^text\/javascript/);
  // cab records the subscription but its answer is lost, and the check that follows is refused.
  await intercept(a.page, /\/push\/subscriptions$/, ["lose"]);
  await intercept(a.page, /\/push\/subscriptions\/status$/, [403]);
  await a.page.getByRole("button", { name: "Turn on alerts" }).click();
  await a.page.getByText(/^Couldn't turn alerts on/).waitFor();
  await a.page.getByText("Alerts off").waitFor();
  // The browser kept its subscription, so the next load finds cab's and shows it.
  assert.equal(await a.subscribed(), "1");
  await a.page.reload();
  await a.page.getByText("Alerts on").waitFor();
  assert.deepEqual(
    a.rows().map((row) => row.revokedAt),
    [null],
  );
  await a.page.reload();
  await a.page.getByRole("button", { name: "Turn off alerts" }).click();
  await a.page.getByText("Alerts off").waitFor();
  assert.notEqual(a.rows()[0]?.revokedAt, null);
  assert.equal(await a.subscribed(), null);
});

test("a lost revocation is never replayed over a renewal made meanwhile", async (t, browser) => {
  const a = await alertsPage(t, browser);
  await a.page.getByRole("button", { name: "Turn on alerts" }).click();
  await a.page.getByText("Alerts on").waitFor();
  // The revocation lands but its answer is lost, and the retry that follows never arrives.
  const revokes = await intercept(a.page, /\/push\/subscriptions\/revoke$/, [
    "lose",
    "drop",
  ]);
  await a.page.getByRole("button", { name: "Turn off alerts" }).click();
  await a.page.getByText(/^Couldn't turn alerts off/).waitFor();
  assert.equal(revokes.length, 2);
  // Another tab of this browser turns alerts back on, renewing the endpoint with new keys.
  const renewal = a.push.subscription(a.endpoint);
  a.f.service.assistant.subscribe(renewal, () => {});
  await a.page.evaluate(() =>
    localStorage.setItem("cab-assistant.alerts", "on"),
  );
  await a.page.reload();
  await a.page.getByText("Alerts on").waitFor();
  assert.equal(revokes.length, 2);
  assert.deepEqual(a.rows(), [
    { endpoint: a.endpoint, p256dh: renewal.keys.p256dh, revokedAt: null },
  ]);
});

test("a subscription its push service refused shows Off after a reload, with why", async (t, browser) => {
  const a = await alertsPage(t, browser);
  await a.page.getByRole("button", { name: "Turn on alerts" }).click();
  await a.page.getByText("Alerts on").waitFor();
  a.push.status.set(a.endpoint, 410);
  await askedOnce(a.f, new Date(Date.now() + 60_000).toISOString());
  await until(() => a.rows()[0]?.revokedAt !== null);
  await a.page.reload();
  await a.page.getByText("Alerts off").waitFor();
  await a.page.getByText(/^Alerts stopped for this browser/).waitFor();
  assert.equal(await a.subscribed(), null);
});

test("an unconfirmed snooze keeps Retry when a poll moves its decision to Snoozed, and Retry resends the same command", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const { decisionId } = await askedOnce(f);
  await page.reload();
  const bodies = await intercept(page, /\/decisions\/[^/]+\/snooze$/, ["lose"]);
  await page.locator('summary[aria-label="Snooze decision"]').click();
  await page.getByRole("button", { name: "For 1 hour" }).click();
  await page
    .locator(`#decision-${decisionId}`)
    .getByText(/couldn't confirm/)
    .waitFor();
  // The snooze was recorded, so the next poll moves the decision, and why is announced.
  const row = snoozed(page).first();
  await row.getByText(/couldn't confirm/).waitFor({ timeout: 10_000 });
  await page
    .getByRole("status")
    .getByText("Decision snoozed. No decisions left.")
    .waitFor();
  await row.getByRole("button", { name: "Retry" }).click();
  await until(() => bodies.length === 2);
  assert.deepEqual(bodies[1], bodies[0]);
  await until(async () => (await row.getByRole("alert").count()) === 0);
  const { snoozedUntil } = f.db
    .prepare("SELECT snoozedUntil FROM questions WHERE id = ?")
    .get(decisionId) as { snoozedUntil: number };
  assert.equal(snoozedUntil, (bodies[0] as { until: number }).until);
});
