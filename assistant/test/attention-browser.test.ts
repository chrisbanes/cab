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
  page.locator('.today-detail > article[id^="decision-"]');

/** Opens the first row under Today's Snoozed and returns its question. */
async function snoozed(page: Page) {
  await page
    .getByRole("region", { name: "Snoozed" })
    .locator(".today-row")
    .first()
    .click();
  return page.locator('.today-detail > article[id^="snoozed-"]');
}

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
  // At risk is its one state chip: no Open badge besides it.
  await card.getByText(/^At risk · /).waitFor();
  assert.equal(await card.getByText("Open", { exact: true }).count(), 0);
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
  await page.getByRole("link", { name: "Archived", exact: true }).click();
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
  await decisions(page)
    .first()
    .locator('summary[aria-label="Snooze decision"]')
    .click();
  await page.getByRole("menuitem", { name: "For 1 hour" }).click();
  // It leaves the list at once, and is sent once its 5-second Undo window ends.
  await until(async () => (await decisions(page).count()) === 0);
  await page
    .getByRole("region", { name: "Snoozed" })
    .waitFor({ timeout: 10_000 });
  const asleep = await snoozed(page);
  await asleep.getByText(/^Snoozed · until /).waitFor();
  await asleep.getByRole("button", { name: "End snooze" }).click();
  await decisions(page).first().waitFor();

  // Open in thread is in the open question.
  await decisions(page)
    .first()
    .getByRole("link", { name: "Open in thread" })
    .click();
  const controls = page.getByRole("region", { name: "Thread attention" });
  await controls.locator('summary[aria-label="Snooze thread"]').click();
  await controls.getByRole("menuitem", { name: "Until tomorrow" }).click();
  await controls
    .getByRole("status")
    .getByText(/^Snoozed until /)
    .waitFor();
  await page.getByRole("link", { name: "Today" }).click();
  const withThread = await snoozed(page);
  await withThread.getByText(/^Snoozed · until /).waitFor();
  await withThread.getByText("Snoozed with its thread").waitFor();
  assert.equal(await decisions(page).count(), 0);
  // Found again through Threads, which lists it under Snoozed meanwhile.
  await page.getByRole("link", { name: "Threads" }).click();
  await page.getByText("No threads here.").waitFor();
  await page.getByRole("link", { name: "Snoozed", exact: true }).click();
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
 * service, so the registration and its push manager are stubbed. As a real browser does, the
 * stub keeps its subscription across reloads and tabs, and each `subscribe()` mints a new
 * endpoint, bound to the key it was given (`stub-push-key`, a JSON byte array).
 * `stub-push-reject` makes the subscription lookup fail.
 */
async function alertsPage(t: TestContext, browser: Browser) {
  const push = recordingPush();
  const f = await createFixture(
    t,
    {
      agent: { runtime: "claude" },
      attention: { vapidSubject: "mailto:operator@example.com" },
    },
    undefined,
    push.transport,
  );
  const web = await f.startWeb();
  const minted = Array.from({ length: 4 }, () => push.subscription());
  const context = await browser.newContext();
  t.after(() => context.close());
  await context.grantPermissions(["notifications"], { origin: web.origin });
  await context.addInitScript((minted) => {
    const key = "stub-push-subscription";
    const current = () => {
      const subscription = minted[Number(localStorage.getItem(key) ?? -1)];
      const bound = localStorage.getItem("stub-push-key");
      return subscription
        ? {
            endpoint: subscription.endpoint,
            options: {
              applicationServerKey: bound
                ? new Uint8Array(JSON.parse(bound) as number[]).buffer
                : null,
            },
            toJSON: () => subscription,
            unsubscribe: async () => {
              localStorage.removeItem(key);
              return true;
            },
          }
        : null;
    };
    const registration = {
      pushManager: {
        getSubscription: async () => current(),
        subscribe: async (options: { applicationServerKey: Uint8Array }) => {
          localStorage.setItem(
            "stub-push-key",
            JSON.stringify(Array.from(options.applicationServerKey)),
          );
          const next = Number(localStorage.getItem("stub-push-minted") ?? 0);
          localStorage.setItem("stub-push-minted", String(next + 1));
          localStorage.setItem(key, String(next));
          return current();
        },
      },
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        register: async () => registration,
        ready: Promise.resolve(registration),
        getRegistration: async () => {
          if (localStorage.getItem("stub-push-reject"))
            throw new Error("Lookup failed");
          return registration;
        },
      },
    });
  }, minted);
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await signIn(page, web, "/today");
  return {
    f,
    web,
    push,
    context,
    page,
    minted,
    /** The endpoint the stub's nth `subscribe()` returns. */
    endpoint: (n: number) => minted[n]?.endpoint ?? "",
    /** cab's push rows, active or not, oldest first. */
    rows: () =>
      f.db
        .prepare(
          "SELECT endpoint, revokedAt FROM push_subscriptions ORDER BY createdAt, rowid",
        )
        .all()
        .map((row) => ({ ...row })) as {
        endpoint: string;
        revokedAt: number | null;
      }[],
    /** Which minted subscription the browser holds, or null. */
    subscribed: (on: Page = page) =>
      on.evaluate(() => localStorage.getItem("stub-push-subscription")),
  };
}

/** The top bar's alerts bell, pressed while alerts are on. */
const bell = (page: Page, pressed?: boolean) =>
  page.getByRole(
    "button",
    pressed === undefined
      ? { name: "Alerts", exact: true }
      : { name: "Alerts", exact: true, pressed },
  );

const active = (rows: { revokedAt: number | null }[]) =>
  rows.filter((row) => row.revokedAt === null).length;

test("a subscribe whose answer is lost is retired, and alerts then turn on and off leaving nothing behind", async (t, browser) => {
  const a = await alertsPage(t, browser);
  const worker = await fetch(`${a.web.origin}/service-worker.js`);
  assert.equal(worker.status, 200);
  assert.match(worker.headers.get("content-type") ?? "", /^text\/javascript/);
  await intercept(a.page, /\/push\/subscriptions$/, ["lose"]);
  assert.equal(await bell(a.page, false).getAttribute("title"), "Alerts off");
  await bell(a.page, false).click();
  // The failure shows in a bubble under the bell, which Escape closes.
  const failure = a.page
    .getByRole("alert")
    .getByText(/^Couldn't turn alerts on/);
  await failure.waitFor();
  await bell(a.page, false).waitFor();
  await a.page.keyboard.press("Escape");
  await failure.waitFor({ state: "detached" });
  // cab recorded it, but unconfirmed it was revoked and the browser unsubscribed.
  assert.deepEqual(a.rows(), [
    { endpoint: a.endpoint(0), revokedAt: a.rows()[0]?.revokedAt ?? null },
  ]);
  assert.equal(active(a.rows()), 0);
  assert.equal(await a.subscribed(), null);
  await bell(a.page, false).click();
  await bell(a.page, true).waitFor();
  assert.equal(await bell(a.page, true).getAttribute("title"), "Alerts on");
  assert.equal(await a.subscribed(), "1");
  await a.page.reload();
  await bell(a.page, true).click();
  await bell(a.page, false).waitFor();
  assert.equal(active(a.rows()), 0);
  assert.equal(await a.subscribed(), null);
});

test("a lost revoke answer settles to Off with no second revoke", async (t, browser) => {
  const a = await alertsPage(t, browser);
  await bell(a.page, false).click();
  await bell(a.page, true).waitFor();
  const revokes = await intercept(a.page, /\/push\/subscriptions\/revoke$/, [
    "lose",
  ]);
  await bell(a.page, true).click();
  await a.page.getByText(/^Couldn't turn alerts off/).waitFor();
  await bell(a.page, false).waitFor();
  await a.page.reload();
  await bell(a.page, false).waitFor();
  assert.equal(revokes.length, 1);
  assert.equal(active(a.rows()), 0);
});

test("a revoke that lands late never removes a subscription another tab made meanwhile", async (t, browser) => {
  const a = await alertsPage(t, browser);
  await bell(a.page, false).click();
  await bell(a.page, true).waitFor();
  // This tab's revoke reaches cab, but its answer is held.
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  await a.page.route(/\/push\/subscriptions\/revoke$/, async (route) => {
    const response = await route.fetch();
    held = true;
    await released;
    await route.fulfill({ response });
  });
  await bell(a.page, true).click();
  await until(() => held);
  // Another tab finds the revoked endpoint and turns alerts on afresh.
  const other = await a.context.newPage();
  other.setDefaultTimeout(5000);
  await other.goto(`${a.web.origin}/today`);
  await other.getByText(/^Alerts stopped for this browser/).waitFor();
  await bell(other, false).click();
  await bell(other, true).waitFor();
  release();
  await bell(a.page, true).waitFor();
  assert.equal(await a.subscribed(), "1");
  assert.deepEqual(
    a.rows().map((row) => [row.endpoint, row.revokedAt === null]),
    [
      [a.endpoint(0), false],
      [a.endpoint(1), true],
    ],
  );
});

test("Turn on in a stale tab keeps the subscription another tab turned on", async (t, browser) => {
  const a = await alertsPage(t, browser);
  await bell(a.page, false).waitFor();
  const other = await a.context.newPage();
  other.setDefaultTimeout(5000);
  await other.goto(`${a.web.origin}/today`);
  await bell(other, false).click();
  await bell(other, true).waitFor();
  // This tab still shows Off; any replacement subscribe it sends is dropped.
  const subscribes = await intercept(a.page, /\/push\/subscriptions$/, [
    "drop",
  ]);
  await bell(a.page, false).click();
  await bell(a.page, true).waitFor();
  assert.equal(subscribes.length, 0);
  assert.deepEqual(a.rows(), [{ endpoint: a.endpoint(0), revokedAt: null }]);
  assert.equal(await a.subscribed(), "0");
});

test("Turn on replaces a subscription cab still sends to when it is bound to an old key", async (t, browser) => {
  const a = await alertsPage(t, browser);
  await bell(a.page, false).waitFor();
  // Meanwhile this browser holds endpoint 0, active at cab but bound to a key cab no longer uses.
  a.f.service.assistant.subscribe(a.minted[0], () => {});
  await a.page.evaluate(() => {
    localStorage.setItem("stub-push-minted", "1");
    localStorage.setItem("stub-push-subscription", "0");
    localStorage.setItem("stub-push-key", JSON.stringify(Array(65).fill(4)));
  });
  await bell(a.page, false).click();
  await bell(a.page, true).waitFor();
  assert.equal(await a.subscribed(), "1");
  assert.deepEqual(
    a.rows().map((row) => [row.endpoint, row.revokedAt === null]),
    [
      [a.endpoint(0), false],
      [a.endpoint(1), true],
    ],
  );
  const { publicKey } = (await (
    await a.page.request.get(`${a.web.origin}/api/assistant/v1/push/key`)
  ).json()) as { publicKey: string };
  assert.deepEqual(
    JSON.parse(
      (await a.page.evaluate(() => localStorage.getItem("stub-push-key"))) ??
        "[]",
    ),
    Array.from(Buffer.from(publicKey, "base64url")),
  );
});

test("loading with a stopped subscription shows Off with why and changes nothing", async (t, browser) => {
  const a = await alertsPage(t, browser);
  await bell(a.page, false).click();
  await bell(a.page, true).waitFor();
  a.push.status.set(a.endpoint(0), 410);
  await askedOnce(a.f, new Date(Date.now() + 60_000).toISOString());
  await until(() => a.rows()[0]?.revokedAt !== null);
  const before = a.rows();
  const requests = await intercept(
    a.page,
    /\/push\/subscriptions(\/revoke)?$/,
    [],
  );
  await a.page.reload();
  await bell(a.page, false).waitFor();
  await a.page.getByText(/^Alerts stopped for this browser/).waitFor();
  await a.page.getByRole("button", { name: "Close" }).click();
  assert.equal(
    await a.page.getByText(/^Alerts stopped for this browser/).count(),
    0,
  );
  assert.equal(await a.subscribed(), "0");
  assert.deepEqual(a.rows(), before);
  assert.equal(requests.length, 0);
});

test("on a phone the bell sits in the header beside Menu, and the menu holds no alerts control", async (t, browser) => {
  const a = await alertsPage(t, browser);
  await a.page.setViewportSize({ width: 390, height: 844 });
  const header = a.page.getByRole("navigation", { name: "Main" });
  const menu = header.getByRole("button", { name: "Menu" });
  await bell(a.page, false).waitFor();
  const [bellBox, menuBox] = await Promise.all([
    bell(a.page, false).boundingBox(),
    menu.boundingBox(),
  ]);
  assert.ok(bellBox && menuBox);
  assert.ok(bellBox.x + bellBox.width <= menuBox.x);
  assert.ok(
    Math.abs(
      bellBox.y + bellBox.height / 2 - (menuBox.y + menuBox.height / 2),
    ) <= 1,
  );
  assert.ok(bellBox.width >= 44 && bellBox.height >= 44);
  await menu.click();
  await header.getByRole("link", { name: "Settings" }).waitFor();
  assert.equal(
    await header.getByRole("button", { name: /alerts/i }).count(),
    1,
  );
  await menu.click();
  // At 390px and in the narrowest window the bubble stays inside the viewport.
  await intercept(a.page, /\/push\/subscriptions$/, ["lose", "lose"]);
  const bubble = a.page.locator(".alerts-bubble");
  for (const width of [390, 320]) {
    await a.page.setViewportSize({ width, height: 640 });
    await bell(a.page, false).click();
    await bubble.getByText(/^Couldn't turn alerts on/).waitFor();
    const box = await bubble.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= width);
  }
  await bell(a.page, false).click();
  await bell(a.page, true).waitFor();
});

test("a failed subscription lookup shows that alerts couldn't be checked", async (t, browser) => {
  const a = await alertsPage(t, browser);
  await a.page.evaluate(() => localStorage.setItem("stub-push-reject", "1"));
  await a.page.reload();
  // The bell is shown, and pressing it says why it can't do anything.
  await bell(a.page, false).click();
  await a.page
    .getByRole("alert")
    .getByText("Couldn't check alerts. Reload to try again.")
    .waitFor();
  assert.equal(active(a.rows()), 0);
});

test("Escape closes the alerts bubble before it undoes, and Close returns focus to the bell", async (t, browser) => {
  const a = await alertsPage(t, browser);
  const { decisionId } = await askedOnce(a.f);
  await a.page.evaluate(() => localStorage.setItem("stub-push-reject", "1"));
  await a.page.reload();
  const snoozes = await intercept(a.page, /\/decisions\/[^/]+\/snooze$/, []);
  await a.page
    .locator(`#decision-${decisionId}`)
    .locator('summary[aria-label="Snooze decision"]')
    .click();
  await a.page.getByRole("menuitem", { name: "For 1 hour" }).click();
  const undo = a.page.locator(".undo-bar[data-shown]");
  await undo.waitFor();
  const unchecked = a.page
    .getByRole("alert")
    .getByText("Couldn't check alerts. Reload to try again.");
  await bell(a.page, false).click();
  await unchecked.waitFor();
  await a.page.keyboard.press("Escape");
  await unchecked.waitFor({ state: "detached" });
  // The snooze is not undone: its window runs on and it is sent.
  assert.equal(await undo.count(), 1);
  await until(() => snoozes.length === 1, 10_000);
  await bell(a.page, false).click();
  await a.page.getByRole("button", { name: "Close" }).click();
  await unchecked.waitFor({ state: "detached" });
  await until(() =>
    bell(a.page, false).evaluate((el) => el === document.activeElement),
  );
});

test("Escape on a radio button or checkbox closes the alerts bubble and leaves a pending answer alone", async (t, browser) => {
  const a = await alertsPage(t, browser);
  const { credential } = a.f.service.credentials.issue({
    name: "Build bot",
    scope: "read-write",
  });
  const options = [
    { id: "yes", label: "Yes", description: "Goes ahead." },
    { id: "no", label: "No", description: "Stops here." },
  ];
  const ask = async (kinds: ("single-choice" | "multiple-choice")[]) => {
    const { response } = await a.f.service.assistant.askFromOutside(
      credential.id,
      {
        commandId: randomUUID(),
        form: {
          version: 1,
          questions: kinds.map((kind) => ({
            id: kind,
            kind,
            label: `Pick ${kind}`,
            required: true,
            customAllowed: false,
            options,
          })),
        },
      },
      a.f.service.access(),
      () => {},
    );
    return response.decision.id;
  };
  const answered = await ask(["single-choice"]);
  // Two questions, so the choices are radio buttons and checkboxes, not one-tap buttons.
  const open = await ask(["single-choice", "multiple-choice"]);
  await a.page.evaluate(() => localStorage.setItem("stub-push-reject", "1"));
  await a.page.goto(`${a.web.origin}/today/${answered}`);
  const unchecked = a.page.getByRole("alert").getByText(/^Couldn't check/);
  const undo = a.page.locator(".undo-bar[data-shown]");
  await a.page
    .locator(`#decision-${answered}`)
    .getByRole("button", { name: "Yes" })
    .click();
  await undo.waitFor();
  await a.page.locator(`#today-row-${open}`).click();
  for (const role of ["radio", "checkbox"] as const) {
    await bell(a.page, false).click();
    await unchecked.waitFor();
    await a.page
      .locator(`#decision-${open}`)
      .getByRole(role, { name: "Yes" })
      .focus();
    await a.page.keyboard.press("Escape");
    await unchecked.waitFor({ state: "detached" });
    assert.equal(await undo.count(), 1);
  }
  await until(
    () =>
      (
        a.f.db
          .prepare("SELECT status FROM questions WHERE id = ?")
          .get(answered) as { status: string }
      ).status === "answered",
    10_000,
  );
});

test("Escape undoes as usual when the alerts bubble isn't drawn", async (t, browser) => {
  const a = await alertsPage(t, browser);
  await bell(a.page, false).click();
  await bell(a.page, true).waitFor();
  // Alerts stop for this browser, then cab loses its contact address: no bell, no bubble.
  a.push.status.set(a.endpoint(0), 410);
  const { decisionId } = await askedOnce(
    a.f,
    new Date(Date.now() + 60_000).toISOString(),
  );
  await until(() => a.rows()[0]?.revokedAt !== null);
  await a.f.configure({ agent: { runtime: "claude" } });
  await a.page.reload();
  const snoozes = await intercept(a.page, /\/decisions\/[^/]+\/snooze$/, []);
  await a.page
    .locator(`#decision-${decisionId}`)
    .locator('summary[aria-label="Snooze decision"]')
    .click();
  await a.page.getByRole("menuitem", { name: "For 1 hour" }).click();
  const undo = a.page.locator(".undo-bar[data-shown]");
  await undo.waitFor();
  assert.equal(await bell(a.page).count(), 0);
  await a.page.keyboard.press("Escape");
  await undo.waitFor({ state: "detached" });
  await a.page.waitForTimeout(5500);
  assert.deepEqual(snoozes, []);
});

test("a next step waiting out its Undo window survives the Escape that closes the alerts bubble", async (t, browser) => {
  const a = await alertsPage(t, browser);
  const turn = a.f.runtime.turns + 1;
  const { response } = await a.f.service.assistant.start(
    { commandId: randomUUID(), text: "Add the export" },
    a.f.service.access(),
  );
  await until(() => a.f.runtime.turns === turn);
  assert.equal(
    a.f.runtime.offerNextSteps(turn, {
      steps: [
        {
          label: "Write the tests",
          prompt: "Write tests for what you changed.",
        },
      ],
    }).success,
    true,
  );
  a.f.runtime.reply(turn, "Done.");
  await untilTaskWorkSettles(a.f, response.thread.tasks[0]?.id ?? "");
  await a.page.evaluate(() => localStorage.setItem("stub-push-reject", "1"));
  await a.page.goto(`${a.web.origin}/threads/${response.thread.id}`);
  const steps = a.page.getByRole("group", { name: "Next steps" });
  await bell(a.page, false).click();
  const unchecked = a.page.getByRole("alert").getByText(/^Couldn't check/);
  await unchecked.waitFor();
  await steps.getByRole("button", { name: "Write the tests" }).click();
  const sending = steps.getByText("Sending “Write the tests”…");
  await sending.waitFor();
  await a.page.keyboard.press("Escape");
  await unchecked.waitFor({ state: "detached" });
  assert.equal(await sending.count(), 1);
  await a.page.getByText("You chose a next step").waitFor({ timeout: 10_000 });
});

test("an unconfirmed snooze keeps Retry when a poll moves its decision to Snoozed, and Retry resends the same command", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const { decisionId } = await askedOnce(f);
  await page.reload();
  const bodies = await intercept(page, /\/decisions\/[^/]+\/snooze$/, ["lose"]);
  await page
    .locator(`#decision-${decisionId}`)
    .locator('summary[aria-label="Snooze decision"]')
    .click();
  await page.getByRole("menuitem", { name: "For 1 hour" }).click();
  // Sent once its Undo window ends. The snooze was recorded, so the next poll moves the
  // decision to Snoozed.
  await until(() => bodies.length === 1, 10_000);
  const row = await snoozed(page);
  await row.getByText(/couldn't confirm/).waitFor();
  await row.getByRole("button", { name: "Retry" }).click();
  await until(() => bodies.length === 2);
  assert.deepEqual(bodies[1], bodies[0]);
  await until(async () => (await row.getByRole("alert").count()) === 0);
  const { snoozedUntil } = f.db
    .prepare("SELECT snoozedUntil FROM questions WHERE id = ?")
    .get(decisionId) as { snoozedUntil: number };
  assert.equal(snoozedUntil, (bodies[0] as { until: number }).until);
});

test("End snooze leaves a completed thread's open page once its snooze expires", async (t, browser) => {
  let now = Date.now();
  const f = await createFixture(t, undefined, () => now);
  const turn = f.runtime.turns + 1;
  const { response } = await f.service.assistant.start(
    { commandId: randomUUID(), text: "Plan the trip" },
    f.service.access(),
  );
  await until(() => f.runtime.turns === turn);
  f.runtime.reply(turn, "Booked the 9:15.");
  await untilTaskWorkSettles(f, response.thread.tasks[0]?.id ?? "");
  const web = await f.startWeb();
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  await signIn(page, web, `/threads/${response.thread.id}`);
  const controls = page.getByRole("region", { name: "Thread attention" });
  await controls.locator('summary[aria-label="Snooze thread"]').click();
  await controls.getByRole("menuitem", { name: "For 1 hour" }).click();
  const end = controls.getByRole("button", { name: "End snooze" });
  await end.waitFor();
  now += 2 * 60 * 60 * 1000;
  await end.waitFor({ state: "detached", timeout: 10_000 });
  await controls.locator('summary[aria-label="Snooze thread"]').waitFor();
});

test("while a decision's snooze is sent it is out of Today's list, so it can't be answered or dismissed", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const { decisionId } = await askedOnce(f);
  await page.reload();
  const card = page.locator(`#decision-${decisionId}`);
  await card.getByRole("textbox").fill("The 9:15");
  const answers: unknown[] = [];
  await page.route(/\/decisions\/[^/]+\/(answer|dismiss)$/, (route) => {
    answers.push(route.request().url());
    return route.continue();
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  await page.route(/\/decisions\/[^/]+\/snooze$/, async (route) => {
    held = true;
    await released;
    await route.continue();
  });
  await card.locator('summary[aria-label="Snooze decision"]').click();
  await card.getByRole("menuitem", { name: "For 1 hour" }).click();
  await until(() => held, 10_000);
  assert.equal(await page.locator(`#today-row-${decisionId}`).count(), 0);
  assert.equal(await card.count(), 0);
  release();
  await snoozed(page);
  assert.deepEqual(answers, []);
});

const unconfiguredNotice =
  "Alerts need a contact address: set attention.vapidSubject in config.json to a mailto: or https: URI.";

test("a browser with alerts on keeps Turn off, and only that, once attention.vapidSubject is removed", async (t, browser) => {
  const a = await alertsPage(t, browser);
  await bell(a.page, false).click();
  await bell(a.page, true).waitFor();
  await a.f.configure({ agent: { runtime: "claude" } });
  await a.page.reload();
  // A turn-off that fails and can't be checked keeps the bell and its notice.
  await bell(a.page, true).waitFor();
  await a.page.evaluate(() => localStorage.setItem("stub-push-reject", "1"));
  await bell(a.page, true).click();
  await a.page
    .getByRole("alert")
    .getByText(/^Couldn't turn alerts off/)
    .waitFor();
  await bell(a.page, false).waitFor();
  await a.page.evaluate(() => localStorage.removeItem("stub-push-reject"));
  await a.page.reload();
  // The bell stays pressed and turns alerts off, then goes; the setup help is Settings' alone.
  assert.equal(await a.page.getByText(unconfiguredNotice).count(), 0);
  await bell(a.page, true).click();
  await until(() => active(a.rows()) === 0);
  await until(async () => (await bell(a.page).count()) === 0);
  assert.equal(await a.subscribed(), null);
  await a.page.getByRole("link", { name: "Settings" }).click();
  const settings = a.page.getByRole("region", { name: "Notifications" });
  await settings.getByText(unconfiguredNotice).waitFor();
  assert.equal(await a.page.getByText(unconfiguredNotice).count(), 1);
  assert.equal(await a.page.getByRole("button", { name: /alerts/ }).count(), 0);
});

test("Turn on pressed after attention.vapidSubject is removed stops offering it, not a failure, and Settings shows why", async (t, browser) => {
  const a = await alertsPage(t, browser);
  await bell(a.page, false).waitFor();
  await a.f.configure({ agent: { runtime: "claude" } });
  await bell(a.page, false).click();
  await until(async () => (await bell(a.page).count()) === 0);
  assert.equal(await a.page.getByText(/^Couldn't turn alerts on/).count(), 0);
  assert.deepEqual(a.rows(), []);
  await a.page.getByRole("link", { name: "Settings" }).click();
  await a.page
    .getByRole("region", { name: "Notifications" })
    .getByText(unconfiguredNotice)
    .waitFor();
});
